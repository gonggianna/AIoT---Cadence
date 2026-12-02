'use strict';

// Full 3-stage Hardware -> Inference -> Music end-to-end integration test.
// Spins up a mock CadenceMedia.ino ESP32 HTTP server (/health, /snapshot.jpg, /mic.wav),
// captures live v1 sensor_sample JSONL via scripts/capture_esp32.py (including a simulated
// camera dropout), runs the persistence state machine matching cadence_inference.py,
// and streams context_update packets into backend/music/server.js via scripts/bridge_inference.py.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createCadenceServer } = require('../backend/music/server');

const ROOT = path.resolve(__dirname, '..');

function runProcess(cmd, args, cwd, stdinText = null) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    if (stdinText !== null) {
      child.stdin.write(stdinText);
    }
    child.stdin.end();
  });
}

function validateSensorSample(packet) {
  const allowed = new Set(['session_id', 'sample_id', 'observed_at_ms', 'image', 'audio', 'imu']);
  for (const key of Object.keys(packet)) {
    assert(allowed.has(key), `Unexpected sensor_sample key: ${key}`);
  }
  assert.strictEqual(typeof packet.session_id, 'string');
  assert(packet.session_id.length > 0);
  assert.strictEqual(typeof packet.sample_id, 'string');
  assert(packet.sample_id.length > 0);
  assert(Number.isInteger(packet.observed_at_ms) && packet.observed_at_ms >= 0);
  if (packet.image !== null) {
    assert.strictEqual(typeof packet.image.ref, 'string');
    assert(Number.isInteger(packet.image.captured_at_ms) && packet.image.captured_at_ms >= 0);
  }
  if (packet.audio !== null) {
    assert.strictEqual(typeof packet.audio.ref, 'string');
    assert(Number.isInteger(packet.audio.start_at_ms) && packet.audio.start_at_ms >= 0);
    assert(Number.isInteger(packet.audio.end_at_ms) && packet.audio.end_at_ms > packet.audio.start_at_ms);
  }
  assert.strictEqual(packet.imu, null);
}

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cadence-esp32-e2e-'));
  const sampleWav = fs.readFileSync(path.join(ROOT, 'samples', 'audio', 'track_01.wav'));
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);

  // 1. Start mock CadenceMedia.ino ESP32 server (sample #2 simulates a camera 500 error).
  let snapshotHits = 0;
  const espServer = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ camera: true, mic: true }));
      return;
    }
    if (req.url === '/snapshot.jpg') {
      snapshotHits += 1;
      if (snapshotHits === 2) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Simulated transient camera frame error');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
      res.end(fakeJpeg);
      return;
    }
    if (req.url === '/mic.wav') {
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' });
      res.end(sampleWav.subarray(0, 4096));
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => espServer.listen(0, '127.0.0.1', resolve));
  const espUrl = `http://127.0.0.1:${espServer.address().port}`;

  // 2. Start live Cadence music HTTP + SSE server.
  const musicInstance = createCadenceServer();
  await new Promise((resolve) => musicInstance.server.listen(0, '127.0.0.1', resolve));
  const musicUrl = `http://127.0.0.1:${musicInstance.server.address().port}`;

  const sseCommands = [];
  let sseReq;
  await new Promise((resolve, reject) => {
    sseReq = http.get(musicUrl + '/events', (res) => {
      assert.strictEqual(res.statusCode, 200);
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const frames = buf.split('\n\n');
        buf = frames.pop();
        for (const frame of frames) {
          const ev = frame.split('\n').find((l) => l.startsWith('event: '));
          const da = frame.split('\n').find((l) => l.startsWith('data: '));
          if (ev && da && ev.slice(7).trim() === 'crossfade_command') {
            sseCommands.push(JSON.parse(da.slice(6)));
          }
        }
      });
      resolve();
    });
    sseReq.on('error', reject);
  });

  try {
    const pythonCmd = process.platform === 'win32' ? 'python' : 'python3';

    // 3. Run scripts/capture_esp32.py against the mock ESP32 (4 samples).
    const capRes = await runProcess(
      pythonCmd,
      [
        path.join(ROOT, 'scripts', 'capture_esp32.py'),
        '--esp-url', espUrl,
        '--session-id', 'esp32-e2e-01',
        '--media-dir', tmpDir,
        '--interval-ms', '20',
        '--count', '4',
      ],
      ROOT
    );
    assert.strictEqual(capRes.status, 0, `capture_esp32.py failed:\n${capRes.stderr}`);

    const sensorLines = capRes.stdout.trim().split(/\r?\n/).filter(Boolean);
    assert.strictEqual(sensorLines.length, 4, 'Expected 4 captured sensor_sample lines');
    const sensorPackets = sensorLines.map((line) => JSON.parse(line));

    for (const pkt of sensorPackets) {
      validateSensorSample(pkt);
      if (pkt.image) assert(fs.existsSync(path.join(tmpDir, pkt.image.ref)), `Missing JPEG ${pkt.image.ref}`);
      if (pkt.audio) assert(fs.existsSync(path.join(tmpDir, pkt.audio.ref)), `Missing WAV ${pkt.audio.ref}`);
    }
    assert.strictEqual(sensorPackets[1].image, null, 'Sample #2 must gracefully emit image: null on camera 500');

    // 4. Mirror cadence_inference.py persistence state machine (persistence=2):
    //    sample 1: quiet_indoor -> stable
    //    sample 2: image=null   -> stable (stale dropout handled safely)
    //    sample 3: outdoor_park -> candidate
    //    sample 4: outdoor_park -> confirmed (event_id = change-0004)
    const mockScenes = [
      { label: 'quiet_indoor', score: 0.88 },
      null,
      { label: 'outdoor_park', score: 0.76 },
      { label: 'outdoor_park', score: 0.84 },
    ];
    let active = null;
    let candidate = null;
    let count = 0;
    const contextJsonl = sensorPackets.map((pkt, idx) => {
      const scene = pkt.image ? mockScenes[idx] : null;
      let change;
      if (!scene) {
        candidate = null;
        count = 0;
        change = { state: 'stable' };
      } else if (active === null || scene.label === active) {
        active = scene.label;
        candidate = null;
        count = 0;
        change = { state: 'stable' };
      } else {
        if (scene.label === candidate) count += 1;
        else { candidate = scene.label; count = 1; }
        if (count < 2) {
          change = { state: 'candidate' };
        } else {
          active = scene.label;
          candidate = null;
          count = 0;
          change = { state: 'confirmed', event_id: `change-${pkt.sample_id}` };
        }
      }
      return JSON.stringify({
        session_id: pkt.session_id,
        sample_id: pkt.sample_id,
        observed_at_ms: pkt.observed_at_ms,
        scene,
        sound_events: pkt.audio ? [{ label: idx >= 2 ? 'traffic' : 'silence', score: 0.72 }] : null,
        activity: 'unknown',
        change,
      });
    }).join('\n') + '\n';

    // 5. Stream context_update JSONL into live music server via scripts/bridge_inference.py.
    const bridgeRes = await runProcess(
      pythonCmd,
      [
        path.join(ROOT, 'scripts', 'bridge_inference.py'),
        '--url', musicUrl,
        '--reset',
        '--retry-confirmed',
      ],
      ROOT,
      contextJsonl
    );
    assert.strictEqual(bridgeRes.status, 0, `bridge_inference.py failed:\n${bridgeRes.stderr}`);

    const outLines = bridgeRes.stdout.trim().split(/\r?\n/);
    const summary = JSON.parse(outLines[outLines.length - 1]);
    assert.strictEqual(summary.sent, 4);
    assert.strictEqual(summary.commands_issued, 1);
    assert.strictEqual(summary.duplicates_suppressed, 1);
    assert.strictEqual(summary.errors, 0);

    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.strictEqual(sseCommands.length, 1);
    assert.strictEqual(sseCommands[0].command.session_id, 'esp32-e2e-01');
    assert.strictEqual(sseCommands[0].command.event_id, 'change-0004');

    console.log(
      'PASS test_esp32_to_music_e2e.js: Mock CadenceMedia.ino -> capture_esp32.py (with camera dropout) -> persistence -> bridge -> live SSE crossfade & dedup.'
    );
  } finally {
    if (sseReq) sseReq.destroy();
    await new Promise((resolve) => espServer.close(resolve));
    await new Promise((resolve) => musicInstance.server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
