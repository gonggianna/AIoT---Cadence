'use strict';

// Zero-dependency local HTTP + Server-Sent Events (SSE) integration server for Cadence Member C.
// Bridges Member A/B's inference context_update packets to Member C's recommender & browser player.

const http = require('http');
const fs = require('fs');
const path = require('path');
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
  const profiles = options.profiles || loadJson('backend/music/profiles.json');
  const contextMap = options.contextMap || loadJson('backend/music/context_map.json');

  const recommender = new CadenceRecommender({
    catalog,
    shortlistCatalog,
    profiles,
    contextMap,
    initialProfile: options.initialProfile || 'atmospheric',
    fadeMode: options.fadeMode || 'auto',
    catalogMode: options.catalogMode || 'playable_10'
  });
  recommender.selectInitialTrack();

  const sseClients = new Set();
  const playbackLogs = [];
  const serverLogs = [];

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

    if (req.method === 'GET' && pathname === '/state') {
      return sendJson(res, 200, {
        ...recommender.getState(),
        connected_players: sseClients.size
      });
    }

    if (req.method === 'GET' && pathname === '/compare') {
      return sendJson(res, 200, recommender.compareProfiles());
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

  return { server, recommender, playbackLogs, serverLogs, sseClients };
}

if (require.main === module) {
  const port = Number(process.env.PORT || process.argv[2] || 8765);
  const host = process.env.HOST || '127.0.0.1';
  const { server } = createCadenceServer();
  server.listen(port, host, () => {
    console.log(`Cadence Music Server listening on http://${host}:${port}`);
    console.log(`  UI:              http://${host}:${port}/`);
    console.log(`  Health check:    GET  http://${host}:${port}/health`);
    console.log(`  Context intake:  POST http://${host}:${port}/context-update`);
    console.log(`  Feedback intake: POST http://${host}:${port}/feedback`);
    console.log(`  Catalog switch:  POST http://${host}:${port}/catalog-mode`);
    console.log(`  Profile compare: GET  http://${host}:${port}/compare`);
    console.log(`  Live SSE stream: GET  http://${host}:${port}/events`);
    console.log(`  Evaluation logs: GET  http://${host}:${port}/logs`);
  });
}

module.exports = { createCadenceServer };
