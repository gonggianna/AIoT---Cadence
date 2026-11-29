'use strict';

// End-to-end live localhost HTTP + SSE integration test for Member A/B -> Member C handshake,
// including /feedback, /catalog-mode, and /compare endpoints.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { createCadenceServer } = require('../backend/music/server.js');

const ROOT = path.resolve(__dirname, '..');
const stableFixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'samples/fixtures/stable_session.json'), 'utf8'));
const confirmedFixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'samples/fixtures/confirmed_transition.json'), 'utf8'));

function requestJson(port, method, reqPath, payload) {
  return new Promise((resolve, reject) => {
    const body = payload !== undefined ? Buffer.from(JSON.stringify(payload), 'utf8') : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: body ? { 'Content-Type': 'application/json', 'Content-Length': body.length } : {}
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, body: JSON.parse(text) });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function run() {
  const { server } = createCadenceServer({ initialProfile: 'atmospheric', fadeMode: 'auto' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const sseCommands = [];
  const sseReq = http.get({ hostname: '127.0.0.1', port, path: '/events' });
  const sseStream = await new Promise((resolve, reject) => {
    sseReq.on('response', res => resolve(res));
    sseReq.on('error', reject);
  });

  let sseBuffer = '';
  sseStream.on('data', chunk => {
    sseBuffer += chunk.toString('utf8');
    const blocks = sseBuffer.split('\n\n');
    sseBuffer = blocks.pop();
    for (const block of blocks) {
      const lines = block.split('\n');
      const evtLine = lines.find(l => l.startsWith('event: '));
      const dataLine = lines.find(l => l.startsWith('data: '));
      if (evtLine && dataLine && evtLine.slice(7) === 'crossfade_command') {
        sseCommands.push(JSON.parse(dataLine.slice(6)).command);
      }
    }
  });

  try {
    const health = await requestJson(port, 'GET', '/health');
    assert.strictEqual(health.status, 200);
    assert.strictEqual(health.body.contract_version, 'v1');

    const bad = await requestJson(port, 'POST', '/context-update', { session_id: 'bad' });
    assert.strictEqual(bad.status, 400);

    for (const u of stableFixture) {
      const r = await requestJson(port, 'POST', '/context-update', u);
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.body.crossfade_command, null);
    }

    for (const u of confirmedFixture) {
      const r = await requestJson(port, 'POST', '/context-update', u);
      assert.strictEqual(r.status, 200);
    }

    await new Promise(r => setTimeout(r, 80));
    assert.strictEqual(sseCommands.length, 2, `Expected 2 SSE commands, got ${sseCommands.length}`);

    // Test real-time feedback & dual-catalog endpoints over HTTP
    const fb = await requestJson(port, 'POST', '/feedback', { track_id: 'track_07', action: 'like' });
    assert.strictEqual(fb.status, 200);
    assert.strictEqual(fb.body.learned.likes, 1);

    const sw = await requestJson(port, 'POST', '/catalog-mode', { catalog_mode: 'shortlist_30' });
    assert.strictEqual(sw.status, 200);
    assert.strictEqual(sw.body.state.catalog_size, 30);

    const cmp = await requestJson(port, 'GET', '/compare');
    assert.strictEqual(cmp.status, 200);
    assert.ok(cmp.body.profiles.atmospheric.top_3.length === 3);

    const ack = await requestJson(port, 'POST', '/playback-ack', {
      action: 'crossfade_completed',
      session_id: sseCommands[0].session_id,
      event_id: sseCommands[0].event_id,
      to_track_id: sseCommands[0].to_track_id,
      planned_fade_ms: sseCommands[0].fade_ms,
      actual_fade_ms: sseCommands[0].fade_ms,
      outcome: 'completed'
    });
    assert.strictEqual(ack.status, 200);

    const logs = await requestJson(port, 'GET', '/logs');
    assert.strictEqual(logs.status, 200);
    assert.strictEqual(logs.body.playback_logs.length, 1);

    console.log('PASS test_http_integration.js: live HTTP+SSE handshake, /feedback, /catalog-mode (30 songs), /compare, /playback-ack.');
  } finally {
    sseReq.destroy();
    await new Promise(resolve => server.close(resolve));
  }
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
