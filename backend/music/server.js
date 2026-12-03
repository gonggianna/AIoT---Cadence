'use strict';

// Zero-dependency local HTTP + Server-Sent Events (SSE) integration server for Cadence Member C.
// Bridges Member A/B's inference context_update packets to Member C's recommender & browser player.

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { exec } = require('child_process');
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
  const localAudioManifest = attachLocalAudioFiles(shortlistCatalog);
  const ramAudioCache = new Map();
  let ramAudioCacheBytes = 0;

  let trackWaveformsCache = { bars: 64, tracks: 0, waveforms: {} };
  try {
    const wfPath = path.join(ROOT_DIR, 'evidence', 'track_waveforms.json');
    if (fs.existsSync(wfPath)) {
      trackWaveformsCache = JSON.parse(fs.readFileSync(wfPath, 'utf8'));
    }
  } catch {}

  if (options.cacheAudioInRam || process.env.CACHE_AUDIO_RAM === '1') {
    for (const relUrl of Object.values(localAudioManifest)) {
      const fullPath = path.join(ROOT_DIR, relUrl);
      try {
        const buf = fs.readFileSync(fullPath);
        ramAudioCache.set('/' + relUrl.replace(/\\/g, '/'), {
          buffer: buf,
          mime: MIME_TYPES[path.extname(fullPath).toLowerCase()] || 'application/octet-stream'
        });
        ramAudioCacheBytes += buf.length;
      } catch {}
    }
  }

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
      ram_audio_cache_files: ramAudioCache.size,
      ram_audio_cache_mb: Number((ramAudioCacheBytes / (1024 * 1024)).toFixed(1)),
      connected_players: sseClients.size,
      catalog_mode: recommender.catalogMode,
      local_audio_bound: Object.keys(localAudioManifest).length
    };
  }

  const profiles = options.profiles || loadJson('backend/music/profiles.json');
  const contextMap = options.contextMap || loadJson('backend/music/context_map.json');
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
    profiles,
    contextMap,
    initialProfile: options.initialProfile || process.env.INITIAL_PROFILE || 'atmospheric',
    fadeMode: options.fadeMode || process.env.FADE_MODE || 'auto',
    catalogMode: options.catalogMode || process.env.CATALOG_MODE || 'playable_10',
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

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url, 'http://127.0.0.1');
    const pathname = urlObj.pathname;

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
        const result = recommender.processContextUpdate(body);
        broadcast('context_update', {
          context: body,
          state: recommender.getState(),
          action: result.action
        });
        if (result.crossfade_command) {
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
          exec('sudo shutdown -h now', () => {});
        }, 400);
        return;
      } catch (err) {
        return sendJson(res, 400, { accepted: false, error: err.message });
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
        res.writeHead(200, {
          'Content-Type': cached.mime,
          'Content-Length': cached.buffer.length,
          'X-Cadence-Cache': 'RAM'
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
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        fs.createReadStream(fullPath).pipe(res);
        return;
      }
    }

    sendJson(res, 404, { error: 'Not found' });
  });

  return { server, recommender, playbackLogs, serverLogs, sseClients, getSystemMetrics };
}

if (require.main === module) {
  const port = Number(process.env.PORT || process.argv[2] || 8765);
  const host = process.env.HOST || '127.0.0.1';
  const { server, getSystemMetrics } = createCadenceServer();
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
