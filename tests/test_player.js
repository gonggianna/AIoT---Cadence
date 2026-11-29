'use strict';

// Exercises actual backend/music/player.js with a fake DOM and fake Web Audio clock.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

function makeElement(id, value = '') {
  return {
    id,
    value,
    textContent: '',
    className: '',
    children: [],
    dataset: {},
    style: {},
    files: [],
    replaceChildren() { this.children = []; },
    append(el) { this.children.push(el); },
    click() {}
  };
}

async function run() {
  const ids = [
    'catalog-mode', 'profile', 'fade', 'volume', 'start', 'stop', 'record', 'save',
    'like-current', 'skip-current', 'reset-learning', 'compare-btn', 'compare-output',
    'learned-summary', 'status', 'now', 'progress', 'downloads', 'event', 'trigger',
    'queue', 'queue-rev', 'logs', 'mode-badge', 'ov-profile', 'ov-session',
    'ov-context', 'ov-track', 'local-audio', 'local-style', 'local-energy'
  ];
  const els = Object.fromEntries(ids.map(id => [id, makeElement(id)]));
  els['catalog-mode'].value = 'playable_10';
  els.profile.value = 'atmospheric';
  els.fade.value = 'auto';
  els.volume.value = '0.35';

  let audioNow = 0;
  const scheduledCurves = [];
  const startedSources = [];

  class FakeAudioContext {
    constructor() {
      this.state = 'running';
      this.destination = {};
    }
    get currentTime() { return audioNow; }
    async resume() { this.state = 'running'; }
    createGain() {
      return {
        gain: {
          value: 1,
          setValueAtTime() {},
          setTargetAtTime() {},
          setValueCurveAtTime(curve, at, dur) {
            scheduledCurves.push({ len: curve.length, at, dur });
          }
        },
        connect() {},
        disconnect() {}
      };
    }
    createMediaStreamDestination() { return { stream: {} }; }
    createBufferSource() {
      const src = {
        buffer: null,
        loop: false,
        startedAt: null,
        stoppedAt: null,
        connect() {},
        disconnect() {},
        start(at) { this.startedAt = at; startedSources.push(this); },
        stop(at) { this.stoppedAt = at; if (this.onended) this.onended(); }
      };
      return src;
    }
    async decodeAudioData() { return { duration: 24 }; }
  }

  const pendingTimers = [];
  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Uint8Array,
    Float32Array,
    Map,
    Set,
    Error,
    Number,
    Array,
    Object,
    Promise,
    atob: s => Buffer.from(s, 'base64').toString('binary'),
    performance: { now: () => audioNow * 1000 },
    URL: { createObjectURL: () => 'blob:fake' },
    Blob: class FakeBlob { constructor(parts) { this.parts = parts; } },
    AudioContext: FakeAudioContext,
    setTimeout: fn => { pendingTimers.push(fn); return pendingTimers.length; },
    document: {
      getElementById: id => els[id] || null,
      createElement: tag => makeElement(tag),
      querySelectorAll: () => []
    },
    window: { location: { protocol: 'file:' } }
  };
  sandbox.globalThis = sandbox;

  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'backend/music/core.js'), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'backend/music/recommender.js'), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'backend/music/data.js'), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'backend/music/player.js'), 'utf8'), sandbox);

  // 1. Start playback
  await els.start.onclick();
  assert.ok(els.now.textContent.includes('Now playing:'), 'Playback must start');
  assert.strictEqual(startedSources.length, 1);

  // 2. Like/Skip feedback updates learned summary
  await els['like-current'].onclick();
  assert.ok(els['learned-summary'].textContent.includes('Likes: 1'));

  // 3. Execute a 3000 ms crossfade_command directly
  const cmd1 = { session_id: 'walk-01', event_id: 'change-01', to_track_id: 'track_08', fade_ms: 3000 };
  const res1 = await sandbox.window.CadencePlayer.executeCrossfadeCommand(cmd1);
  assert.strictEqual(res1.executed, true);
  assert.strictEqual(scheduledCurves.length, 2);
  assert.strictEqual(scheduledCurves[0].dur, 3);

  audioNow = 3.5;
  while (pendingTimers.length) pendingTimers.shift()();
  assert.strictEqual(els.status.textContent, 'Crossfade complete');

  // 4. Duplicate (session_id, event_id) is ignored
  const dupRes = await sandbox.window.CadencePlayer.executeCrossfadeCommand(cmd1);
  assert.strictEqual(dupRes.executed, false);
  assert.strictEqual(dupRes.reason, 'duplicate');

  // 5. Switch to 30-song shortlist lab and compare User A vs User B
  els['catalog-mode'].value = 'shortlist_30';
  await els['catalog-mode'].onchange();
  await els['compare-btn'].onclick();
  assert.ok(els['compare-output'].textContent.includes('Warm acoustic'));
  assert.ok(els['compare-output'].textContent.includes('Rhythm-forward'));

  console.log('PASS test_player.js: start, Like/Skip UI feedback, 3s crossfade overlap, dedup, 30-song shortlist compare.');
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
