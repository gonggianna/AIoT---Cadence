'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Core = require('../backend/music/core.js');

const ROOT = path.resolve(__dirname, '..');
const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'backend/music/catalog.json'), 'utf8'));
const profiles = JSON.parse(fs.readFileSync(path.join(ROOT, 'backend/music/profiles.json'), 'utf8'));
const contextMap = JSON.parse(fs.readFileSync(path.join(ROOT, 'backend/music/context_map.json'), 'utf8'));
const quietEvt = JSON.parse(fs.readFileSync(path.join(ROOT, 'samples/events/quiet_indoor.json'), 'utf8'));
const walkEvt = JSON.parse(fs.readFileSync(path.join(ROOT, 'samples/events/outdoor_walking.json'), 'utf8'));
const runEvt = JSON.parse(fs.readFileSync(path.join(ROOT, 'samples/events/active_running.json'), 'utf8'));

// 1. Valid context_update passes strict schema check
assert.doesNotThrow(() => Core.validateContextUpdate(quietEvt));
assert.doesNotThrow(() => Core.validateContextUpdate(walkEvt));
assert.doesNotThrow(() => Core.validateContextUpdate(runEvt));

// 2. Null scene and null sound_events are allowed (stale/unavailable stream)
const staleEvt = {
  session_id: 's1',
  sample_id: '01',
  observed_at_ms: 1000,
  scene: null,
  sound_events: null,
  activity: 'unknown',
  change: { state: 'stable' }
};
assert.doesNotThrow(() => Core.validateContextUpdate(staleEvt));
assert.strictEqual(Core.targetEnergy(staleEvt, contextMap), null);

// 3. Schema violations are rejected
assert.throws(() => Core.validateContextUpdate({ ...walkEvt, change: { state: 'confirmed' } }), /event_id/);
assert.throws(() => Core.validateContextUpdate({ ...walkEvt, change: { state: 'stable', event_id: 'bad-id' } }), /Only a confirmed/);
assert.throws(() => Core.validateContextUpdate({ ...walkEvt, observed_at_ms: -1 }), /observed_at_ms/);
assert.throws(() => Core.validateContextUpdate({ ...walkEvt, activity: 'flying' }), /Invalid activity/);
assert.throws(() => Core.validateContextUpdate({ ...walkEvt, extra_field: true }), /Unexpected field/);
assert.throws(() => Core.validateContextUpdate({
  ...walkEvt,
  sound_events: [{ label: 'traffic', score: 0.7 }, { label: 'traffic', score: 0.5 }]
}), /Duplicate sound_events/);

// 4. Strict crossfade_command validation
assert.doesNotThrow(() => Core.validateCrossfadeCommand({
  session_id: 'walk-01',
  event_id: 'change-03',
  to_track_id: 'track_07',
  fade_ms: 3000
}, catalog));
assert.throws(() => Core.validateCrossfadeCommand({
  session_id: 'walk-01',
  event_id: 'change-03',
  to_track_id: 'track_999',
  fade_ms: 3000
}, catalog), /Unknown catalog/);
assert.throws(() => Core.validateCrossfadeCommand({
  session_id: 'walk-01',
  event_id: 'change-03',
  to_track_id: 'track_07',
  fade_ms: 0
}, catalog), /fade_ms/);

// 5. Preference-first deterministic ranking contrasts profiles on the same context
const quietAtm = Core.rank(catalog, profiles.atmospheric, quietEvt, [], contextMap);
const quietEne = Core.rank(catalog, profiles.energetic, quietEvt, [], contextMap);
const runEne = Core.rank(catalog, profiles.energetic, runEvt, ['track_03'], contextMap);
assert.notStrictEqual(quietAtm[0].id, quietEne[0].id);
assert.strictEqual(quietAtm[0].style, 'ambient');
assert.strictEqual(quietEne[0].style, 'electronic');
assert.ok(runEne[0].energy > quietEne[0].energy);
assert.ok(!runEne.some(t => t.id === 'track_03'));

// 6. Auto fade_ms distinguishes sudden vs gradual energy shifts + supports manual override
assert.strictEqual(Core.selectFadeMs(0.22, 0.88, 'auto', contextMap), 3000);
assert.strictEqual(Core.selectFadeMs(0.50, 0.62, 'auto', contextMap), 10000);
assert.strictEqual(Core.selectFadeMs(0.22, 0.88, 10000, contextMap), 10000);
assert.strictEqual(Core.selectFadeMs(0.50, 0.62, 3000, contextMap), 3000);

// 7. Constant-power crossfade curves preserve energy (cos^2 + sin^2 = 1)
const { outgoing, incoming } = Core.fadeCurves(1025);
for (let i = 0; i < 1025; i += 64) {
  const power = outgoing[i] * outgoing[i] + incoming[i] * incoming[i];
  assert.ok(Math.abs(power - 1) < 1e-5, `Power drift at ${i}: ${power}`);
}

console.log('PASS test_core.js: strict v1 schemas, Places365/YAMNet energy, contrasting profiles, auto/manual fade_ms, constant-power curves.');
