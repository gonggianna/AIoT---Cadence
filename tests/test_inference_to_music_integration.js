'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { createCadenceServer } = require('../backend/music/server');

const ROOT = path.resolve(__dirname, '..');

function runProcess(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function extractPythonDictKeys(source, varName) {
  const regex = new RegExp(`${varName}\\s*=\\s*\\{([\\s\\S]*?)\\}`);
  const match = source.match(regex);
  assert(match, `Could not find ${varName} in backend/inference/cadence_models.py`);
  const entries = [];
  const pairRegex = /"([^"]+)"\s*:\s*"([^"]+)"/g;
  let m;
  while ((m = pairRegex.exec(match[1])) !== null) {
    entries.push([m[1], m[2]]);
  }
  return entries;
}

function httpGetJson(baseUrl, route) {
  return new Promise((resolve, reject) => {
    http.get(baseUrl + route, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
    }).on('error', reject);
  });
}

async function run() {
  // 1. Verify all three v1 schemas are present and valid JSON.
  for (const schemaName of [
    'sensor_sample.schema.json',
    'context_update.schema.json',
    'crossfade_command.schema.json',
    'playback_log.schema.json',
  ]) {
    const schemaPath = path.join(ROOT, 'schemas', schemaName);
    assert(fs.existsSync(schemaPath), `Missing schema: ${schemaName}`);
    const parsed = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
    assert(parsed.type === 'object', `Schema ${schemaName} must define an object`);
  }

  // 2. Verify Inference SCENE_MAP and AUDIO_MAP labels are 100% covered by Music context_map.json.
  const modelsSource = fs.readFileSync(path.join(ROOT, 'backend', 'inference', 'cadence_models.py'), 'utf8');
  const contextMap = JSON.parse(fs.readFileSync(path.join(ROOT, 'backend', 'music', 'context_map.json'), 'utf8'));

  const sceneEntries = extractPythonDictKeys(modelsSource, 'SCENE_MAP');
  const audioEntries = extractPythonDictKeys(modelsSource, 'AUDIO_MAP');
  assert(sceneEntries.length > 0, 'SCENE_MAP should not be empty');
  assert(audioEntries.length > 0, 'AUDIO_MAP should not be empty');

  for (const [, mappedScene] of sceneEntries) {
    assert(
      Object.prototype.hasOwnProperty.call(contextMap.scene_energy, mappedScene),
      `Inference scene label "${mappedScene}" missing from backend/music/context_map.json`
    );
  }
  for (const [mappedSound] of audioEntries) {
    assert(
      Object.prototype.hasOwnProperty.call(contextMap.sound_energy_nudge, mappedSound),
      `Inference sound label "${mappedSound}" missing from backend/music/context_map.json`
    );
  }

  // 3. Spin up the live music HTTP + SSE server and stream real inference JSONL via bridge_inference.py.
  const instance = createCadenceServer();
  await new Promise((resolve) => instance.server.listen(0, '127.0.0.1', resolve));
  const port = instance.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const sseCommands = [];
  let sseReq;
  await new Promise((resolve, reject) => {
    sseReq = http.get(baseUrl + '/events', (res) => {
      assert.strictEqual(res.statusCode, 200);
      let buffer = '';
      res.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        const frames = buffer.split('\n\n');
        buffer = frames.pop();
        for (const frame of frames) {
          const eventLine = frame.split('\n').find((l) => l.startsWith('event: '));
          const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
          if (eventLine && dataLine && eventLine.slice(7).trim() === 'crossfade_command') {
            sseCommands.push(JSON.parse(dataLine.slice(6)));
          }
        }
      });
      resolve();
    });
    sseReq.on('error', reject);
  });

  try {
    const exampleOutput = path.join(ROOT, 'backend', 'inference', 'cadence_inference_example_output.jsonl');
    const bridgeScript = path.join(ROOT, 'scripts', 'bridge_inference.py');
    const pythonCmd = process.platform === 'win32' ? 'python' : 'python3';
    const result = await runProcess(
      pythonCmd,
      [bridgeScript, '--input', exampleOutput, '--url', baseUrl, '--reset', '--retry-confirmed'],
      ROOT
    );
    assert.strictEqual(result.status, 0, `bridge_inference.py failed:\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`);

    const lines = result.stdout.trim().split(/\r?\n/);
    const summary = JSON.parse(lines[lines.length - 1]);
    assert.strictEqual(summary.sent, 3, 'Expected 3 inference context_update packets sent');
    assert.strictEqual(summary.commands_issued, 1, 'Expected exactly 1 crossfade command issued');
    assert.strictEqual(summary.duplicates_suppressed, 1, 'Expected confirmed retry to be deduplicated');
    assert.strictEqual(summary.errors, 0, 'Expected 0 bridge errors');

    // Allow SSE delivery to flush.
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.strictEqual(sseCommands.length, 1, 'Expected exactly 1 SSE crossfade_command pushed');
    assert.strictEqual(sseCommands[0].command.session_id, 'walk-01');
    assert.strictEqual(sseCommands[0].command.event_id, 'change-03');

    const logsResp = await httpGetJson(baseUrl, '/logs');
    assert.strictEqual(logsResp.status, 200);
    const issued = logsResp.body.recommender_logs.filter(
      (entry) => entry.action === 'crossfade_command_issued' && entry.event_id === 'change-03'
    );
    assert.strictEqual(issued.length, 1, 'Expected 1 crossfade_command_issued log entry for change-03');

    console.log(
      'PASS test_inference_to_music_integration.js: v1 schemas, SCENE_MAP/AUDIO_MAP coverage, live bridge JSONL -> HTTP -> SSE crossfade & dedup.'
    );
  } finally {
    if (sseReq) sseReq.destroy();
    await new Promise((resolve) => instance.server.close(resolve));
  }
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
