'use strict';

// Zero-dependency local HTTP + Server-Sent Events (SSE) integration server for Cadence Member C.
// Bridges Member A/B's inference context_update packets to Member C's recommender & browser player.

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { exec, spawn } = require('child_process');
const Core = require('./core.js');
const { CadenceRecommender } = require('./recommender.js');

const ROOT_DIR = path.resolve(__dirname, '..', '..');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.md': 'text/markdown; charset=utf-8'
};

function loadJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8'));
}

function attachLocalAudioFiles(shortlistCatalog) {
  const localDir = path.join(ROOT_DIR, 'samples', 'local_audio');
  const manifest = {};
  if (!fs.existsSync(localDir)) return manifest;
  const exts = ['.mp3', '.wav', '.m4a'];
  for (const track of shortlistCatalog) {
    for (const ext of exts) {
      const candidate = path.join(localDir, `${track.id}${ext}`);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const relUrl = `samples/local_audio/${track.id}${ext}`;
        track.playable = true;
        track.file = relUrl;
        manifest[track.id] = relUrl;
        break;
      }
    }
  }
  return manifest;
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body exceeds 1 MB limit'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error('Malformed JSON body: ' + err.message));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(body);
}

function createCadenceServer(options = {}) {
  const catalog = options.catalog || loadJson('backend/music/catalog.json');
  const shortlistCatalog = options.shortlistCatalog || loadJson('backend/music/catalog_30_shortlist.json');
  const fullCatalogPath = path.join(ROOT_DIR, 'backend/music/catalog_180_full.json');
  const fullCatalog = options.fullCatalog || (fs.existsSync(fullCatalogPath) ? loadJson('backend/music/catalog_180_full.json') : shortlistCatalog);
  const shortlistAudioManifest = attachLocalAudioFiles(shortlistCatalog);
  const fullAudioManifest = fullCatalog === shortlistCatalog ? shortlistAudioManifest : attachLocalAudioFiles(fullCatalog);
  const localAudioManifest = { ...shortlistAudioManifest, ...fullAudioManifest };
  const initialCatalogMode = options.catalogMode || process.env.CATALOG_MODE || 'playable_10';
  const ramAudioCache = new Map();
  let ramAudioCacheBytes = 0;
  const ramAudioCacheEnabled = Boolean(options.cacheAudioInRam || process.env.CACHE_AUDIO_RAM === '1');
  const ramAudioCacheMaxBytes = Math.max(8, Number(options.ramAudioCacheMaxMb || process.env.RAM_AUDIO_CACHE_MAX_MB || 64)) * 1024 * 1024;
  let ramAudioCacheMode = 'lru'; // 'lru' (64 MB on-demand) | 'all' (preload all bound MP3s)

  function putRamAudioCache(key, buffer, mime) {
    if (!ramAudioCacheEnabled || !buffer) return;
    if (ramAudioCacheMode === 'lru' && buffer.length > ramAudioCacheMaxBytes) return;
    if (ramAudioCache.has(key)) {
      ramAudioCacheBytes -= ramAudioCache.get(key).buffer.length;
      ramAudioCache.delete(key);
    }
    if (ramAudioCacheMode === 'lru') {
      while (ramAudioCache.size > 0 && ramAudioCacheBytes + buffer.length > ramAudioCacheMaxBytes) {
        const oldestKey = ramAudioCache.keys().next().value;
        ramAudioCacheBytes -= ramAudioCache.get(oldestKey).buffer.length;
        ramAudioCache.delete(oldestKey);
      }
    }
    ramAudioCache.set(key, { buffer, mime });
    ramAudioCacheBytes += buffer.length;
  }

  function setRamAudioCacheMode(mode) {
    if (mode !== 'lru' && mode !== 'all') {
      throw new Error('Invalid audio cache mode. Use "lru" or "all".');
    }
    ramAudioCacheMode = mode;
    if (mode === 'all') {
      for (const relUrl of Object.values(localAudioManifest)) {
        const key = '/' + relUrl.replace(/\\/g, '/');
        if (ramAudioCache.has(key)) continue;
        const fullPath = path.join(ROOT_DIR, relUrl);
        try {
          const buf = fs.readFileSync(fullPath);
          const mime = MIME_TYPES[path.extname(fullPath).toLowerCase()] || 'application/octet-stream';
          ramAudioCache.set(key, { buffer: buf, mime });
          ramAudioCacheBytes += buf.length;
        } catch {}
      }
    } else {
      // Trim back to <= 64 MB LRU cap immediately
      while (ramAudioCache.size > 0 && ramAudioCacheBytes > ramAudioCacheMaxBytes) {
        const oldestKey = ramAudioCache.keys().next().value;
        ramAudioCacheBytes -= ramAudioCache.get(oldestKey).buffer.length;
        ramAudioCache.delete(oldestKey);
      }
    }
    return getSystemMetrics();
  }

  let trackWaveformsCache = { bars: 64, tracks: 0, waveforms: {} };
  try {
    const wfPath = path.join(ROOT_DIR, 'evidence', 'track_waveforms.json');
    if (fs.existsSync(wfPath)) {
      trackWaveformsCache = JSON.parse(fs.readFileSync(wfPath, 'utf8'));
    }
  } catch {}

  function readCpuTempC() {
    try {
      const raw = fs.readFileSync('/sys/class/thermal/thermal_zone0/temp', 'utf8').trim();
      const val = Number(raw);
      if (Number.isFinite(val)) return Number((val / 1000).toFixed(1));
    } catch {}
    return null;
  }

  function getSystemMetrics() {
    const totalMb = Math.round(os.totalmem() / (1024 * 1024));
    const freeMb = Math.round(os.freemem() / (1024 * 1024));
    const usedMb = totalMb - freeMb;
    const load1m = os.loadavg ? Number((os.loadavg()[0] || 0).toFixed(2)) : 0;
    return {
      hostname: os.hostname(),
      platform: os.platform(),
      arch: os.arch(),
      cpu_cores: os.cpus().length,
      load_avg_1m: load1m,
      uptime_s: Math.round(os.uptime()),
      memory_total_mb: totalMb,
      memory_used_mb: usedMb,
      memory_free_mb: freeMb,
      memory_used_pct: totalMb > 0 ? Number(((usedMb / totalMb) * 100).toFixed(1)) : 0,
      cpu_temp_c: readCpuTempC(),
      ram_audio_cache_mode: ramAudioCacheMode,
      ram_audio_cache_files: ramAudioCache.size,
      ram_audio_cache_mb: Number((ramAudioCacheBytes / (1024 * 1024)).toFixed(1)),
      hold_auto_switch: holdAutoSwitch,
      connected_players: sseClients.size,
      catalog_mode: recommender.catalogMode,
      local_audio_bound: Object.keys(localAudioManifest).length
    };
  }

  const profiles = options.profiles || loadJson('backend/music/profiles.json');
  const configuredMap = options.contextMap || loadJson('backend/music/context_map.json');
  const contextMap = process.env.CADENCE_SCENE_MODEL === 'siglip2'
    ? { ...configuredMap, min_scene_score: 0 }
    : configuredMap;
  let compatibilityMatrix = null;
  try {
    const compatPath = path.join(ROOT_DIR, 'evidence', 'music_compatibility_matrix.json');
    if (fs.existsSync(compatPath)) {
      const parsed = JSON.parse(fs.readFileSync(compatPath, 'utf8'));
      compatibilityMatrix = parsed.matrix || null;
    }
  } catch {}

  const recommender = new CadenceRecommender({
    catalog,
    shortlistCatalog,
    fullCatalog,
    profiles,
    contextMap,
    initialProfile: options.initialProfile || process.env.INITIAL_PROFILE || 'atmospheric',
    fadeMode: options.fadeMode || process.env.FADE_MODE || 'auto',
    catalogMode: initialCatalogMode,
    compatibilityMatrix
  });
  recommender.selectInitialTrack();

  const sseClients = new Set();
  const playbackLogs = [];
  const serverLogs = [];

  function chooseAutoTrackFadeMs(fromTrackId, toTrackId, explicitFadeMs) {
    if (Number.isInteger(explicitFadeMs) && explicitFadeMs >= 1 && explicitFadeMs <= 30000) {
      return explicitFadeMs;
    }
    if (recommender.fadeMode !== 'auto' && recommender.fadeMode !== 'adaptive') {
      return Number(recommender.fadeMode) || 3000;
    }
    const fromTrack = recommender.catalog.find(t => t.id === fromTrackId);
    const toTrack = recommender.catalog.find(t => t.id === toTrackId);
    const energyDelta = (fromTrack && toTrack)
      ? Math.abs((toTrack.energy || 0.5) - (fromTrack.energy || 0.5))
      : 0.30;
    const compat = (compatibilityMatrix && fromTrackId && compatibilityMatrix[fromTrackId] && compatibilityMatrix[fromTrackId][toTrackId]);
    if (recommender.fadeMode === 'adaptive') {
      // Vocal-safe sweet spot: 3.2s..5.8s blend combining energy contrast (60%) and CLAP incompatibility (40%)
      const energyNorm = Math.min(1, Math.max(0, energyDelta / 0.60));
      const compatNorm = typeof compat === 'number' ? Math.min(1, Math.max(0, (0.90 - compat) / 0.40)) : energyNorm;
      const urgency = 0.60 * energyNorm + 0.40 * compatNorm;
      return Math.round((5800 - urgency * 2600) / 100) * 100;
    }
    if (energyDelta >= 0.30 || (typeof compat === 'number' && compat < 0.65)) {
      return 3000;
    }
    return 10000;
  }

  function broadcast(eventName, payload) {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function recordServerLog(entry) {
    serverLogs.push({
      timestamp_utc: new Date().toISOString(),
      component: 'server',
      ...entry
    });
  }

  let recording = null;
  let recordingStatus = { state: 'idle' };
  let holdAutoSwitch = false;

  function stopRecording() {
    if (recording && recordingStatus.state !== 'stopping') {
      recordingStatus = { ...recordingStatus, state: 'stopping' };
      if (recordingStatus.mode === 'live' && recording.pid) {
        try {
          process.kill(-recording.pid, 'SIGINT');
        } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        }
      } else {
        recording.kill('SIGINT');
      }
    }
  }

  function startRecording(mode) {
    const venv = path.join(ROOT_DIR, '.venv', 'bin', 'python');
    const python = fs.existsSync(venv) ? venv : 'python3';
    const parent = path.join(ROOT_DIR, 'samples', 'live_capture');
    fs.mkdirSync(parent, { recursive: true });
    const isLive = mode === 'live';
    const address = server.address();
    const directory = fs.mkdtempSync(path.join(parent, isLive ? 'pi_live_ui_' : 'pi_ui_'));
    const session = path.relative(ROOT_DIR, directory).split(path.sep).join('/');
    const logName = isLive ? 'pipeline.log' : 'capture.log';
    const log = fs.openSync(path.join(directory, logName), 'a');
    let child;
    try {
      const captureArgs = [
        'scripts/capture_esp32.py',
        '--esp-url', process.env.ESP_URL || 'http://192.168.4.1',
        '--session-id', path.basename(directory),
        '--media-dir', directory,
        '--jsonl-out', path.join(directory, 'sensor_log.jsonl'),
      ];
      child = isLive
        ? spawn('bash', ['scripts/start_pi.sh', '--pipeline-only', '--siglip'], {
          cwd: ROOT_DIR,
          detached: true,
          env: {
            ...process.env,
            PORT: String(address.port),
            ESP_URL: process.env.ESP_URL || process.env.ESP32_URL || 'http://192.168.4.1',
            SESSION_DIR: directory,
            CAPTURE_SESSION_ID: path.basename(directory),
          },
          stdio: ['ignore', log, log],
        })
        : spawn(python, captureArgs, { cwd: ROOT_DIR, stdio: ['ignore', 'ignore', log] });
    } finally {
      fs.closeSync(log);
    }
    recording = child;
    recordingStatus = { state: 'starting', session, mode };
    child.once('spawn', () => {
      if (!isLive && recordingStatus.state === 'starting') recordingStatus = { ...recordingStatus, state: 'recording' };
    });
    let spawnError;
    child.once('error', error => { spawnError = error.message; });
    child.once('close', (code) => {
      const stopped = recordingStatus.state === 'stopping';
      recordingStatus = spawnError || (!stopped && (isLive || code !== 0))
        ? { state: 'error', session, mode, error: spawnError || `Capture exited. Check ${logName} in the session folder.` }
        : { state: 'stopped', session, mode };
      recording = null;
    });
  }

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url, 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    if (pathname === '/recording' && req.method === 'GET') {
      return sendJson(res, 200, { ...recordingStatus, cliLive: process.env.CADENCE_CLI_LIVE === '1' });
    }

    if (pathname === '/recording/log' && req.method === 'GET') {
      try {
        let logFile = null;
        if (recordingStatus.session) {
          const base = path.join(ROOT_DIR, recordingStatus.session);
          for (const name of ['pipeline.log', 'capture.log']) {
            const cand = path.join(base, name);
            if (fs.existsSync(cand)) { logFile = cand; break; }
          }
        }
        if (!logFile) {
          const capRoot = path.join(ROOT_DIR, 'samples', 'live_capture');
          if (fs.existsSync(capRoot)) {
            const dirs = fs.readdirSync(capRoot)
              .map(n => ({ n, p: path.join(capRoot, n) }))
              .filter(d => fs.statSync(d.p).isDirectory())
              .sort((a, b) => fs.statSync(b.p).mtimeMs - fs.statSync(a.p).mtimeMs);
            for (const d of dirs) {
              for (const name of ['pipeline.log', 'capture.log']) {
                const cand = path.join(d.p, name);
                if (fs.existsSync(cand)) { logFile = cand; break; }
              }
              if (logFile) break;
            }
          }
        }
        if (!logFile) {
          return sendJson(res, 200, { ok: true, file: null, text: 'No pipeline.log or capture.log found yet. Tap Activate Cadence first.' });
        }
        const raw = fs.readFileSync(logFile, 'utf8');
        const tail = raw.split(/\r?\n/).slice(-45).join('\n').trim() || '(log file is currently empty)';
        return sendJson(res, 200, { ok: true, file: path.relative(ROOT_DIR, logFile).replace(/\\/g, '/'), text: tail });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message });
      }
    }

    if (req.method === 'POST' && pathname === '/pi/hold-switch') {
      try {
        const body = await readJsonBody(req);
        holdAutoSwitch = Boolean(body.hold);
        return sendJson(res, 200, {
          ok: true,
          hold_auto_switch: holdAutoSwitch,
          message: holdAutoSwitch ? 'Auto-switch HELD (context still logging)' : 'Auto-switch RESUMED'
        });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (req.method === 'POST' && ['/recording/start', '/recording/activate', '/recording/stop'].includes(pathname)) {
      if (req.headers['x-cadence-recording'] !== '1') {
        return sendJson(res, 403, { error: 'Use the Cadence recording controls.' });
      }
      if (pathname.endsWith('/stop')) {
        stopRecording();
      } else if (recording || process.env.CADENCE_CLI_LIVE === '1') {
        return sendJson(res, 409, { error: 'Cadence is already using the sensors.' });
      } else {
        try {
          const mode = pathname.endsWith('/activate') ? 'live' : 'capture';
          if (mode === 'live' && process.platform !== 'linux') {
            return sendJson(res, 501, { error: 'Browser activation requires the Cadence server on the Pi.' });
          }
          startRecording(mode);
        } catch (error) {
          return sendJson(res, 500, { error: error.message });
        }
      }
      return sendJson(res, 202, recordingStatus);
    }


    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
      });
      res.end();
      return;
    }

    if (req.method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, {
        status: 'ok',
        service: 'cadence-music-server',
        contract_version: 'v1',
        schemas: ['context_update.schema.json', 'crossfade_command.schema.json'],
        connected_players: sseClients.size,
        catalog_mode: recommender.catalogMode,
        catalog_size: recommender.catalog.length,
        local_audio_bound: Object.keys(localAudioManifest).length
      });
    }

    if (req.method === 'GET' && pathname === '/local-audio-manifest') {
      return sendJson(res, 200, { files: localAudioManifest });
    }

    if (req.method === 'GET' && pathname === '/system-metrics') {
      return sendJson(res, 200, getSystemMetrics());
    }

    if (req.method === 'GET' && pathname === '/edge-ai-status') {
      const daemonUrl = process.env.EDGE_AI_URL || 'http://127.0.0.1:8766';
      return new Promise(resolve => {
        const proxyReq = http.get(`${daemonUrl}/status`, { timeout: 1500 }, proxyRes => {
          let raw = '';
          proxyRes.on('data', c => { raw += c; });
          proxyRes.on('end', () => {
            try { sendJson(res, 200, JSON.parse(raw)); } catch { sendJson(res, 200, { status: 'offline' }); }
            resolve();
          });
        });
        proxyReq.on('error', () => { sendJson(res, 200, { status: 'offline' }); resolve(); });
        proxyReq.on('timeout', () => { proxyReq.destroy(); sendJson(res, 200, { status: 'offline' }); resolve(); });
      });
    }

    if (req.method === 'GET' && pathname === '/music-ai-status') {
      const musicAiUrl = process.env.MUSIC_AI_URL || 'http://127.0.0.1:8767';
      return new Promise(resolve => {
        const proxyReq = http.get(`${musicAiUrl}/status`, { timeout: 1500 }, proxyRes => {
          let raw = '';
          proxyRes.on('data', c => { raw += c; });
          proxyRes.on('end', () => {
            try { sendJson(res, 200, JSON.parse(raw)); } catch { sendJson(res, 200, { status: 'offline' }); }
            resolve();
          });
        });
        proxyReq.on('error', () => { sendJson(res, 200, { status: 'offline' }); resolve(); });
        proxyReq.on('timeout', () => { proxyReq.destroy(); sendJson(res, 200, { status: 'offline' }); resolve(); });
      });
    }

    if (req.method === 'POST' && pathname === '/vibe-request') {
      const musicAiUrl = process.env.MUSIC_AI_URL || 'http://127.0.0.1:8767';
      const body = await readJsonBody(req).catch(() => ({}));
      const payload = JSON.stringify(body);
      return new Promise(resolve => {
        const parsed = new URL(`${musicAiUrl}/vibe-query`);
        const proxyReq = http.request({
          hostname: parsed.hostname,
          port: parsed.port,
          path: parsed.pathname,
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
          timeout: 50000
        }, proxyRes => {
          let raw = '';
          proxyRes.on('data', c => { raw += c; });
          proxyRes.on('end', () => {
            try {
              const data = JSON.parse(raw);
              if (proxyRes.statusCode === 200 && body.auto_play !== false && Array.isArray(data.top_matches) && data.top_matches.length) {
                const topId = data.top_matches[0].id;
                const prevId = recommender.currentTrackId;
                const fadeMs = chooseAutoTrackFadeMs(prevId, topId, body.fade_ms);
                const cmd = Core.validateCrossfadeCommand({
                  session_id: 'vibe-dj',
                  event_id: `vibe-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                  to_track_id: topId,
                  fade_ms: fadeMs
                }, recommender.catalog);
                recommender.currentTrackId = topId;
                recommender.reviseQueue();
                const stateAfter = recommender.getState();
                broadcast('crossfade_command', { command: cmd, state: stateAfter, dj_note: data.dj_note });
                data.crossfade_command = cmd;
                data.state = stateAfter;
              }
              sendJson(res, proxyRes.statusCode || 200, data);
            } catch (err) {
              sendJson(res, 502, { error: 'Music AI parse error: ' + err.message });
            }
            resolve();
          });
        });
        proxyReq.on('error', () => { sendJson(res, 503, { error: 'Member C Music AI service is not running on port 8767' }); resolve(); });
        proxyReq.on('timeout', () => { proxyReq.destroy(); sendJson(res, 504, { error: 'Music AI request timed out' }); resolve(); });
        proxyReq.write(payload);
        proxyReq.end();
      });
    }

    if (req.method === 'POST' && pathname === '/music-ai-model') {
      const musicAiUrl = process.env.MUSIC_AI_URL || 'http://127.0.0.1:8767';
      const body = await readJsonBody(req).catch(() => ({}));
      const payload = JSON.stringify({ model: body.model || '' });
      return new Promise(resolve => {
        const parsed = new URL(`${musicAiUrl}/ollama-model`);
        const proxyReq = http.request({
          hostname: parsed.hostname,
          port: parsed.port,
          path: parsed.pathname,
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
          timeout: 5000
        }, proxyRes => {
          let raw = '';
          proxyRes.on('data', c => { raw += c; });
          proxyRes.on('end', () => {
            try { sendJson(res, proxyRes.statusCode || 200, JSON.parse(raw)); }
            catch { sendJson(res, 502, { error: 'Music AI parse error' }); }
            resolve();
          });
        });
        proxyReq.on('error', () => { sendJson(res, 503, { error: 'Music AI service is not running on port 8767' }); resolve(); });
        proxyReq.on('timeout', () => { proxyReq.destroy(); sendJson(res, 504, { error: 'Music AI request timed out' }); resolve(); });
        proxyReq.write(payload);
        proxyReq.end();
      });
    }

    if (req.method === 'POST' && pathname === '/trigger-edge-replay') {
      const daemonUrl = process.env.EDGE_AI_URL || 'http://127.0.0.1:8766';
      const body = await readJsonBody(req).catch(() => ({}));
      const payload = JSON.stringify(body);
      return new Promise(resolve => {
        const parsed = new URL(`${daemonUrl}/replay-session`);
        const proxyReq = http.request({
          hostname: parsed.hostname,
          port: parsed.port,
          path: parsed.pathname,
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
          timeout: 3000
        }, proxyRes => {
          let raw = '';
          proxyRes.on('data', c => { raw += c; });
          proxyRes.on('end', () => {
            try { sendJson(res, proxyRes.statusCode || 200, JSON.parse(raw)); }
            catch { sendJson(res, 502, { accepted: false, error: 'Bad response from Edge AI daemon' }); }
            resolve();
          });
        });
        proxyReq.on('error', () => { sendJson(res, 503, { accepted: false, error: 'Edge AI daemon is not running on port 8766' }); resolve(); });
        proxyReq.on('timeout', () => { proxyReq.destroy(); sendJson(res, 504, { accepted: false, error: 'Edge AI daemon timeout' }); resolve(); });
        proxyReq.write(payload);
        proxyReq.end();
      });
    }

    if (req.method === 'GET' && pathname === '/state') {
      return sendJson(res, 200, {
        ...recommender.getState(),
        connected_players: sseClients.size
      });
    }

    if (req.method === 'GET' && pathname === '/compare') {
      return sendJson(res, 200, recommender.compareProfiles());
    }

    if (req.method === 'GET' && pathname === '/track-waveforms') {
      return sendJson(res, 200, trackWaveformsCache);
    }

    if (req.method === 'GET' && pathname === '/logs') {
      return sendJson(res, 200, {
        recommender_logs: recommender.logs,
        playback_logs: playbackLogs,
        server_logs: serverLogs
      });
    }

    if (req.method === 'GET' && pathname === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'Access-Control-Allow-Origin': '*'
      });
      sseClients.add(res);
      res.write(`event: state_sync\ndata: ${JSON.stringify(recommender.getState())}\n\n`);
      const keepAlive = setInterval(() => {
        try { res.write(': keep-alive\n\n'); } catch { clearInterval(keepAlive); }
      }, 15000);
      req.on('close', () => {
        clearInterval(keepAlive);
        sseClients.delete(res);
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/context-update') {
      try {
        const body = await readJsonBody(req);
        const browserLive = recording && recordingStatus.mode === 'live'
          && body?.session_id === path.basename(recordingStatus.session);
        const priorMap = recommender.contextMap;
        let result;
        try {
          if (browserLive) recommender.contextMap = { ...priorMap, min_scene_score: 0 };
          result = recommender.processContextUpdate(body);
        } finally {
          recommender.contextMap = priorMap;
        }
        if (browserLive && result.accepted && recordingStatus.state === 'starting') {
          recordingStatus = { ...recordingStatus, state: 'recording' };
        }
        broadcast('context_update', {
          context: body,
          state: recommender.getState(),
          action: holdAutoSwitch && result.crossfade_command ? 'held_by_operator' : result.action
        });
        if (result.crossfade_command && !holdAutoSwitch) {
          broadcast('crossfade_command', {
            command: result.crossfade_command,
            state: recommender.getState()
          });
        }
        return sendJson(res, 200, result);
      } catch (err) {
        recordServerLog({ action: 'context_update_rejected', outcome: 'rejected', error: err.message });
        return sendJson(res, 400, { accepted: false, error: err.message });
      }
    }

    if (req.method === 'POST' && pathname === '/crossfade-command') {
      try {
        const body = await readJsonBody(req);
        const cmd = Core.validateCrossfadeCommand(body, recommender.catalog);
        broadcast('crossfade_command', { command: cmd, state: recommender.getState() });
        recordServerLog({
          action: 'direct_crossfade_command_forwarded',
          session_id: cmd.session_id,
          event_id: cmd.event_id,
          to_track_id: cmd.to_track_id,
          planned_fade_ms: cmd.fade_ms,
          outcome: 'scheduled'
        });
        return sendJson(res, 200, { accepted: true, crossfade_command: cmd, connected_players: sseClients.size });
      } catch (err) {
        return sendJson(res, 400, { accepted: false, error: err.message });
      }
    }

    if (req.method === 'POST' && pathname === '/profile') {
      try {
        const body = await readJsonBody(req);
        if (body.profile) recommender.setProfile(body.profile);
        if (body.fade_mode !== undefined) recommender.setFadeMode(body.fade_mode);
        const state = recommender.getState();
        broadcast('state_sync', state);
        return sendJson(res, 200, { accepted: true, state });
      } catch (err) {
        return sendJson(res, 400, { accepted: false, error: err.message });
      }
    }

    if (req.method === 'POST' && pathname === '/catalog-mode') {
      try {
        const body = await readJsonBody(req);
        const state = recommender.setCatalogMode(body.catalog_mode);
        broadcast('state_sync', state);
        return sendJson(res, 200, { accepted: true, state });
      } catch (err) {
        return sendJson(res, 400, { accepted: false, error: err.message });
      }
    }

    if (req.method === 'POST' && pathname === '/feedback') {
      try {
        const body = await readJsonBody(req);
        const result = recommender.recordFeedback(body.track_id, body.action);
        broadcast('state_sync', result.state);
        return sendJson(res, 200, result);
      } catch (err) {
        return sendJson(res, 400, { accepted: false, error: err.message });
      }
    }

    if (req.method === 'POST' && pathname === '/reset-learning') {
      try {
        const state = recommender.resetLearning();
        broadcast('state_sync', state);
        return sendJson(res, 200, { accepted: true, state });
      } catch (err) {
        return sendJson(res, 400, { accepted: false, error: err.message });
      }
    }

    if (req.method === 'POST' && pathname === '/playback-ack') {
      try {
        const body = await readJsonBody(req);
        const entry = {
          timestamp_utc: new Date().toISOString(),
          component: 'playback',
          ...body
        };
        playbackLogs.push(entry);
        return sendJson(res, 200, { accepted: true, logged: entry });
      } catch (err) {
        return sendJson(res, 400, { accepted: false, error: err.message });
      }
    }

    if (req.method === 'POST' && pathname === '/next-track') {
      try {
        const body = await readJsonBody(req);
        const stateBefore = recommender.getState();
        const queue = stateBefore.provisional_queue || [];
        const targetId = body.track_id || (queue[0] && queue[0].id);
        if (!targetId) {
          return sendJson(res, 400, { accepted: false, error: 'No candidate track available in queue' });
        }
        const fadeMs = chooseAutoTrackFadeMs(stateBefore.current_track_id, targetId, body.fade_ms);
        const cmd = Core.validateCrossfadeCommand({
          session_id: 'manual-control',
          event_id: `manual-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          to_track_id: targetId,
          fade_ms: fadeMs
        }, recommender.catalog);
        recommender.currentTrackId = targetId;
        recommender.reviseQueue();
        const stateAfter = recommender.getState();
        broadcast('crossfade_command', { command: cmd, state: stateAfter });
        recordServerLog({
          action: 'manual_next_track',
          to_track_id: targetId,
          planned_fade_ms: fadeMs,
          outcome: 'scheduled'
        });
        return sendJson(res, 200, { accepted: true, crossfade_command: cmd, state: stateAfter });
      } catch (err) {
        return sendJson(res, 400, { accepted: false, error: err.message });
      }
    }

    if (req.method === 'POST' && pathname === '/system-shutdown') {
      try {
        const body = await readJsonBody(req);
        if (!body || body.confirm !== true) {
          return sendJson(res, 400, { accepted: false, error: 'Missing confirm: true' });
        }
        if (os.platform() !== 'linux') {
          return sendJson(res, 400, { accepted: false, error: 'Safe shutdown is only enabled on Raspberry Pi (Linux).' });
        }
        recordServerLog({ action: 'system_shutdown_requested', outcome: 'scheduled' });
        sendJson(res, 200, {
          accepted: true,
          message: 'Raspberry Pi is shutting down safely. Wait until the green LED turns off for 5 seconds before unplugging USB-C power.'
        });
        setTimeout(() => {
          exec('sudo -n shutdown -h now', () => {});
        }, 400);
        return;
      } catch (err) {
        return sendJson(res, 400, { accepted: false, error: err.message });
      }
    }

    if (req.method === 'POST' && pathname === '/system-reboot') {
      try {
        const body = await readJsonBody(req);
        if (!body || body.confirm !== true) {
          return sendJson(res, 400, { accepted: false, error: 'Missing confirm: true' });
        }
        if (os.platform() !== 'linux') {
          return sendJson(res, 400, { accepted: false, error: 'Safe reboot is only enabled on Raspberry Pi (Linux).' });
        }
        recordServerLog({ action: 'system_reboot_requested', outcome: 'scheduled' });
        sendJson(res, 200, {
          accepted: true,
          message: 'Raspberry Pi is rebooting safely. Services will auto-start in ~35 seconds.'
        });
        setTimeout(() => {
          exec('sudo -n reboot', () => {});
        }, 400);
        return;
      } catch (err) {
        return sendJson(res, 400, { accepted: false, error: err.message });
      }
    }

    // ==================== ESP32-S3 Live Hardware Debug Proxy ====================
    if (req.method === 'GET' && (pathname === '/esp32/health' || pathname === '/esp32/snapshot.jpg' || pathname === '/esp32/mic.wav')) {
      const rawBase = (urlObj.searchParams.get('base') || process.env.ESP32_URL || 'http://192.168.4.1').trim().replace(/\/+$/, '');
      if (!/^http:\/\/(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.|127\.0\.0\.1)/.test(rawBase)) {
        return sendJson(res, 400, { ok: false, error: 'Only local LAN/AP http:// addresses are allowed for ESP32 debug proxy.' });
      }
      const targetPath = pathname.replace('/esp32', '');
      const t0 = Date.now();
      return new Promise(resolve => {
        const proxyReq = http.get(`${rawBase}${targetPath}`, { timeout: targetPath === '/mic.wav' ? 9000 : 3500 }, proxyRes => {
          const chunks = [];
          proxyRes.on('data', c => chunks.push(c));
          proxyRes.on('end', () => {
            const buf = Buffer.concat(chunks);
            const latencyMs = Date.now() - t0;
            if (targetPath === '/health') {
              let parsed = null;
              try { parsed = JSON.parse(buf.toString('utf8')); } catch { parsed = { raw: buf.toString('utf8') }; }
              sendJson(res, proxyRes.statusCode || 200, { ok: proxyRes.statusCode === 200, esp_url: rawBase, latency_ms: latencyMs, health: parsed });
            } else {
              res.writeHead(proxyRes.statusCode || 200, {
                'Content-Type': proxyRes.headers['content-type'] || (targetPath.endsWith('.jpg') ? 'image/jpeg' : 'audio/wav'),
                'Content-Length': buf.length,
                'Cache-Control': 'no-store',
                'X-ESP32-Latency-Ms': String(latencyMs)
              });
              res.end(buf);
            }
            resolve();
          });
        });
        proxyReq.on('error', err => {
          sendJson(res, 502, { ok: false, esp_url: rawBase, error: `ESP32 unreachable (${err.code || err.message})` });
          resolve();
        });
        proxyReq.on('timeout', () => {
          proxyReq.destroy();
          sendJson(res, 504, { ok: false, esp_url: rawBase, error: 'ESP32 request timed out' });
          resolve();
        });
      });
    }

    // ==================== Raspberry Pi Deep Monitor & Service Control ====================
    if (req.method === 'GET' && pathname === '/pi-details') {
      const execText = (cmd, timeout = 2500) => new Promise(resolve => {
        exec(cmd, { timeout }, (err, stdout) => resolve(err ? '' : String(stdout || '').trim()));
      });
      const nets = os.networkInterfaces();
      const ips = [];
      for (const [iface, addrs] of Object.entries(nets)) {
        for (const a of addrs || []) {
          if (a.family === 'IPv4' && !a.internal) ips.push(`${iface}: ${a.address}`);
        }
      }
      if (os.platform() !== 'linux') {
        return sendJson(res, 200, {
          platform: os.platform(),
          hostname: os.hostname(),
          ips,
          wifi_ssid: 'Non-Linux Host',
          disk_summary: 'N/A',
          cpu_mhz: null,
          throttled: 'N/A (not Raspberry Pi)',
          throttled_ok: true,
          load_avg: os.loadavg().map(v => Number(v.toFixed(2))),
          uptime_s: Math.round(os.uptime()),
          git_commit: 'local-dev',
          services: {}
        });
      }
      const [ssid, wifiSig, disk, armClock, throttledRaw, gitSha, sMusic, sMusicAi, sEdgeAi, sOllama, savedWifi] = await Promise.all([
        execText("iwgetid -r || nmcli -t -f active,ssid dev wifi | awk -F: '$1==\"yes\"{print $2; exit}'"),
        execText("nmcli -t -f active,signal dev wifi | awk -F: '$1==\"yes\"{print $2; exit}'"),
        execText("df -h / | awk 'NR==2{print $3\" / \"$2\" (\"$5\" used, \"$4\" free)\"}'"),
        execText("vcgencmd measure_clock arm"),
        execText("vcgencmd get_throttled"),
        execText(`git -C "${ROOT_DIR}" rev-parse --short HEAD`),
        execText('systemctl is-active cadence-music.service'),
        execText('systemctl is-active cadence-music-ai.service'),
        execText('systemctl is-active cadence-edge-ai.service'),
        execText('systemctl is-active ollama.service'),
        execText("nmcli -t -f NAME,TYPE con show | awk -F: '$2==\"802-11-wireless\"{print $1}'")
      ]);
      let cpuMhz = null;
      const clockMatch = armClock.match(/=(\d+)/);
      if (clockMatch) cpuMhz = Math.round(Number(clockMatch[1]) / 1e6);
      const thHex = (throttledRaw.split('=')[1] || '').trim();
      const thVal = thHex ? parseInt(thHex, 16) : 0;
      const thFlags = [];
      if (thVal & 0x1) thFlags.push('UNDER-VOLTAGE NOW');
      if (thVal & 0x4) thFlags.push('THROTTLED NOW');
      if (thVal & 0x10000) thFlags.push('Under-voltage occurred');
      if (thVal & 0x40000) thFlags.push('Throttling occurred');
      return sendJson(res, 200, {
        platform: 'linux',
        hostname: os.hostname(),
        ips,
        wifi_ssid: ssid || 'Unknown / Ethernet',
        wifi_signal_pct: wifiSig ? Number(wifiSig) : null,
        saved_wifi: savedWifi ? savedWifi.split('\n').filter(Boolean) : [],
        disk_summary: disk || 'N/A',
        cpu_mhz: cpuMhz,
        cpu_temp_c: readCpuTempC(),
        throttled_hex: thHex || '0x0',
        throttled_ok: thVal === 0,
        throttled: thVal === 0 ? '0x0 · Healthy (No Under-Voltage / No Throttling)' : `${thHex} · ${thFlags.join(', ')}`,
        load_avg: os.loadavg().map(v => Number(v.toFixed(2))),
        uptime_s: Math.round(os.uptime()),
        git_commit: gitSha || 'unknown',
        services: {
          'cadence-music': sMusic || 'unknown',
          'cadence-music-ai': sMusicAi || 'unknown',
          'cadence-edge-ai': sEdgeAi || 'unknown',
          'ollama': sOllama || 'unknown'
        }
      });
    }

    if (req.method === 'POST' && pathname === '/pi-service-restart') {
      try {
        const body = await readJsonBody(req);
        const allowed = new Set(['cadence-music-ai', 'cadence-edge-ai', 'ollama', 'cadence-music']);
        const svc = String(body.service || '').trim();
        if (!allowed.has(svc)) {
          return sendJson(res, 400, { ok: false, error: 'Unsupported service name' });
        }
        if (os.platform() !== 'linux') {
          return sendJson(res, 400, { ok: false, error: 'Service restart is only enabled on Raspberry Pi (Linux).' });
        }
        if (svc === 'cadence-music') {
          sendJson(res, 200, { ok: true, message: 'Restarting cadence-music.service… page will reconnect in 3s.' });
          setTimeout(() => exec('sudo -n systemctl restart cadence-music.service', () => {}), 300);
          return;
        }
        return new Promise(resolve => {
          exec(`sudo -n systemctl restart ${svc}.service`, { timeout: 15000 }, err => {
            if (err) {
              sendJson(res, 500, { ok: false, error: `Failed to restart ${svc}: ${err.message}` });
            } else {
              sendJson(res, 200, { ok: true, service: svc, message: `Restarted ${svc}.service` });
            }
            resolve();
          });
        });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (req.method === 'GET' && pathname === '/pi-logs') {
      const allowed = new Set(['cadence-music', 'cadence-music-ai', 'cadence-edge-ai', 'ollama']);
      const svc = String(urlObj.searchParams.get('service') || 'cadence-music-ai').trim();
      const lines = Math.min(80, Math.max(10, Number(urlObj.searchParams.get('lines') || 30)));
      if (!allowed.has(svc)) return sendJson(res, 400, { ok: false, error: 'Invalid service' });
      if (os.platform() !== 'linux') return sendJson(res, 200, { ok: true, service: svc, logs: 'journalctl is only available on Raspberry Pi (Linux).' });
      return new Promise(resolve => {
        exec(`journalctl -u ${svc}.service -n ${lines} --no-pager`, { timeout: 4000 }, (err, stdout, stderr) => {
          sendJson(res, 200, { ok: !err, service: svc, logs: (stdout || stderr || '(no log output)').trim() });
          resolve();
        });
      });
    }

    if (req.method === 'POST' && pathname === '/pi-unload-llm') {
      const ollamaUrl = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
      const models = ['qwen2.5:1.5b', 'qwen2.5:3b'];
      await Promise.all(models.map(model => new Promise(resolve => {
        const payload = JSON.stringify({ model, prompt: '', stream: false, keep_alive: 0 });
        const parsed = new URL(`${ollamaUrl}/api/generate`);
        const req2 = http.request({
          hostname: parsed.hostname,
          port: parsed.port,
          path: parsed.pathname,
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
          timeout: 5000
        }, r2 => { r2.resume(); r2.on('end', resolve); });
        req2.on('error', resolve);
        req2.on('timeout', () => { req2.destroy(); resolve(); });
        req2.write(payload);
        req2.end();
      })));
      return sendJson(res, 200, { ok: true, message: 'Unloaded Ollama Qwen models from RAM (freed ~1–2 GB).' });
    }

    if (req.method === 'POST' && pathname === '/pi/audio-cache-mode') {
      try {
        const body = await readJsonBody(req);
        const metrics = setRamAudioCacheMode(body.mode);
        const message = metrics.ram_audio_cache_mode === 'all'
          ? `Preloaded all ${metrics.ram_audio_cache_files} MP3s into RAM (${metrics.ram_audio_cache_mb} MB)`
          : `Switched to 64 MB LRU cache (${metrics.ram_audio_cache_files} MP3s, ${metrics.ram_audio_cache_mb} MB)`;
        return sendJson(res, 200, { ok: true, message, metrics });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (req.method === 'POST' && pathname === '/reset') {
      try {
        const body = await readJsonBody(req);
        if (body.profile) recommender.profileId = body.profile;
        if (body.fade_mode !== undefined) recommender.setFadeMode(body.fade_mode);
        recommender.reset();
        recommender.selectInitialTrack();
        playbackLogs.length = 0;
        const state = recommender.getState();
        broadcast('state_sync', state);
        return sendJson(res, 200, { accepted: true, state });
      } catch (err) {
        return sendJson(res, 400, { accepted: false, error: err.message });
      }
    }

    if (req.method === 'GET') {
      const cached = ramAudioCache.get(pathname);
      if (cached) {
        // Refresh LRU recency
        ramAudioCache.delete(pathname);
        ramAudioCache.set(pathname, cached);
        res.writeHead(200, {
          'Content-Type': cached.mime,
          'Content-Length': cached.buffer.length,
          'X-Cadence-Cache': 'RAM-LRU'
        });
        res.end(cached.buffer);
        return;
      }
      const safePath = pathname === '/' ? '/index.html' : pathname;
      const fullPath = path.resolve(ROOT_DIR, '.' + safePath);
      if (!fullPath.startsWith(ROOT_DIR)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        const ext = path.extname(fullPath).toLowerCase();
        const mime = MIME_TYPES[ext] || 'application/octet-stream';
        if (ramAudioCacheEnabled && (ext === '.mp3' || ext === '.wav' || ext === '.m4a')) {
          try {
            const buf = fs.readFileSync(fullPath);
            putRamAudioCache(pathname, buf, mime);
            res.writeHead(200, {
              'Content-Type': mime,
              'Content-Length': buf.length,
              'X-Cadence-Cache': 'DISK-TO-LRU'
            });
            res.end(buf);
            return;
          } catch {}
        }
        res.writeHead(200, { 'Content-Type': mime });
        fs.createReadStream(fullPath).pipe(res);
        return;
      }
    }

    sendJson(res, 404, { error: 'Not found' });
  });

  server.on('close', stopRecording);
  return { server, stopRecording, recommender, playbackLogs, serverLogs, sseClients, getSystemMetrics };
}

if (require.main === module) {
  const port = Number(process.env.PORT || process.argv[2] || 8765);
  const host = process.env.HOST || '127.0.0.1';
  const { server, getSystemMetrics, stopRecording } = createCadenceServer();
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      stopRecording();
      server.close();
      server.closeAllConnections();
    });
  }
  server.listen(port, host, () => {
    const metrics = getSystemMetrics();
    console.log(`Cadence Music Server listening on http://${host}:${port}`);
    if (host === '0.0.0.0') {
      const nets = os.networkInterfaces();
      const urls = [`http://${os.hostname()}.local:${port}/`];
      for (const iface of Object.values(nets)) {
        for (const addr of iface || []) {
          if (addr.family === 'IPv4' && !addr.internal) {
            urls.push(`http://${addr.address}:${port}/`);
          }
        }
      }
      console.log(`  Phone / LAN UI:  ${urls.join('  |  ')}`);
    } else {
      console.log(`  UI:              http://${host}:${port}/`);
    }
    console.log(`  Catalog mode:    ${metrics.catalog_mode} (${metrics.local_audio_bound} local MP3s bound, ${metrics.ram_audio_cache_files} cached in RAM: ${metrics.ram_audio_cache_mb} MB)`);
    console.log(`  Health check:    GET  http://${host}:${port}/health`);
    console.log(`  Edge metrics:    GET  http://${host}:${port}/system-metrics`);
    console.log(`  Context intake:  POST http://${host}:${port}/context-update`);
    console.log(`  Manual next:     POST http://${host}:${port}/next-track`);
    console.log(`  Feedback intake: POST http://${host}:${port}/feedback`);
    console.log(`  Catalog switch:  POST http://${host}:${port}/catalog-mode`);
    console.log(`  Profile compare: GET  http://${host}:${port}/compare`);
    console.log(`  Live SSE stream: GET  http://${host}:${port}/events`);
    console.log(`  Evaluation logs: GET  http://${host}:${port}/logs`);
  });
}

module.exports = { createCadenceServer };
