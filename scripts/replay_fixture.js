#!/usr/bin/env node
'use strict';

// CLI tool to replay an ordered context_update JSON/JSONL fixture against the live local HTTP server
// (or in-process when --local is passed). Useful for Member A/B -> Member C handshake testing.
//
// Usage:
//   node scripts/replay_fixture.js samples/fixtures/confirmed_transition.json --url http://127.0.0.1:8765 --delay-ms 200
//   node scripts/replay_fixture.js samples/fixtures/stable_session.json --local

const fs = require('fs');
const http = require('http');
const path = require('path');
const { CadenceRecommender } = require('../backend/music/recommender.js');

const ROOT = path.resolve(__dirname, '..');

function loadFixture(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (raw.startsWith('[')) return JSON.parse(raw);
  return raw.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}

function postJson(targetUrl, payload) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': body.length
      }
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, body: JSON.parse(text) });
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function main() {
  const args = process.argv.slice(2);
  const fixtureArg = args.find(a => !a.startsWith('--'));
  if (!fixtureArg) {
    console.error('Usage: node scripts/replay_fixture.js <fixture.json|jsonl> [--url http://127.0.0.1:8765] [--delay-ms 0] [--local] [--profile atmospheric]');
    process.exit(1);
  }
  const urlIdx = args.indexOf('--url');
  const baseUrl = urlIdx !== -1 ? args[urlIdx + 1] : 'http://127.0.0.1:8765';
  const delayIdx = args.indexOf('--delay-ms');
  const delayMs = delayIdx !== -1 ? Number(args[delayIdx + 1]) : 0;
  const profileIdx = args.indexOf('--profile');
  const profile = profileIdx !== -1 ? args[profileIdx + 1] : 'atmospheric';
  const isLocal = args.includes('--local');

  const updates = loadFixture(path.resolve(fixtureArg));
  let recommender = null;
  if (isLocal) {
    recommender = new CadenceRecommender({
      catalog: JSON.parse(fs.readFileSync(path.join(ROOT, 'backend/music/catalog.json'), 'utf8')),
      profiles: JSON.parse(fs.readFileSync(path.join(ROOT, 'backend/music/profiles.json'), 'utf8')),
      contextMap: JSON.parse(fs.readFileSync(path.join(ROOT, 'backend/music/context_map.json'), 'utf8')),
      initialProfile: profile
    });
    recommender.selectInitialTrack();
  }

  let commandsIssued = 0;
  let duplicatesIgnored = 0;

  for (const update of updates) {
    let result;
    if (isLocal) {
      result = recommender.processContextUpdate(update);
    } else {
      const resp = await postJson(`${baseUrl}/context-update`, update);
      if (resp.status !== 200) {
        console.error(`HTTP ${resp.status} for sample ${update.sample_id}:`, resp.body);
        process.exit(1);
      }
      result = resp.body;
    }

    if (result.crossfade_command) commandsIssued += 1;
    if (result.duplicate) duplicatesIgnored += 1;
    console.log(JSON.stringify({
      session_id: update.session_id,
      sample_id: update.sample_id,
      change_state: update.change.state,
      action: result.action,
      queue_revision: result.queue_revision,
      crossfade_command: result.crossfade_command
    }));
    if (delayMs > 0) await sleep(delayMs);
  }

  console.log(`\nReplay summary: ${updates.length} updates processed, ${commandsIssued} crossfade commands issued, ${duplicatesIgnored} duplicates ignored.`);
}

main().catch(err => {
  console.error('Replay failed:', err.message);
  process.exit(1);
});
