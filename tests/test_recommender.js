'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { CadenceRecommender } = require('../backend/music/recommender.js');

const ROOT = path.resolve(__dirname, '..');
const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'backend/music/catalog.json'), 'utf8'));
const shortlist = JSON.parse(fs.readFileSync(path.join(ROOT, 'backend/music/catalog_30_shortlist.json'), 'utf8'));
const profiles = JSON.parse(fs.readFileSync(path.join(ROOT, 'backend/music/profiles.json'), 'utf8'));
const contextMap = JSON.parse(fs.readFileSync(path.join(ROOT, 'backend/music/context_map.json'), 'utf8'));
const stableFixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'samples/fixtures/stable_session.json'), 'utf8'));
const confirmedFixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'samples/fixtures/confirmed_transition.json'), 'utf8'));

// 1. Stable session produces ZERO crossfades and handles null streams cleanly
const rec1 = new CadenceRecommender({ catalog, shortlistCatalog: shortlist, profiles, contextMap, initialProfile: 'atmospheric' });
rec1.selectInitialTrack(stableFixture[0]);
let stableCmds = 0;
for (const u of stableFixture) {
  const res = rec1.processContextUpdate(u);
  if (res.crossfade_command) stableCmds += 1;
}
assert.strictEqual(stableCmds, 0, 'Stable sequence must produce 0 crossfade commands');

// 2. Confirmed transition sequence with duplicate retry produces exact 1 fade per confirmed (session_id, event_id)
const rec2 = new CadenceRecommender({ catalog, shortlistCatalog: shortlist, profiles, contextMap, initialProfile: 'atmospheric' });
rec2.selectInitialTrack(confirmedFixture[0]);
const issued = [];
let duplicates = 0;
for (const u of confirmedFixture) {
  const res = rec2.processContextUpdate(u);
  if (res.crossfade_command) issued.push(res.crossfade_command);
  if (res.duplicate) duplicates += 1;
}
assert.strictEqual(issued.length, 2, 'Expected exactly 2 unique confirmed transitions');
assert.strictEqual(duplicates, 1, 'Expected 1 duplicate confirmed event to be suppressed');

// 3. Same event_id in a DIFFERENT session_id is NOT treated as duplicate (pair dedup)
const resNewSession = rec2.processContextUpdate({ ...confirmedFixture[2], session_id: 'walk-02', sample_id: '01' });
assert.strictEqual(resNewSession.duplicate, false);
assert.ok(resNewSession.crossfade_command);

// 4. Dual-catalog switcher works cleanly (playable_10 <-> shortlist_30) + contrasting two-profile comparison
rec2.setCatalogMode('shortlist_30');
assert.strictEqual(rec2.catalog.length, 30);
const comp = rec2.compareProfiles(confirmedFixture[2]);
assert.notStrictEqual(
  comp.profiles.atmospheric.top_3[0].id,
  comp.profiles.energetic.top_3[0].id,
  'Warm acoustic and Rhythm-forward must rank different tracks on 30-song shortlist'
);

// 5. Real-time Like / Skip feedback learning adapts weights and re-ranks queue
const topBefore = rec2.provisionalQueue[0];
const scoreBefore = topBefore.total_score;
rec2.recordFeedback(topBefore.id, 'skip');
const afterSkipEntry = rec2.provisionalQueue.find(t => t.id === topBefore.id);
assert.ok(!afterSkipEntry || afterSkipEntry.total_score < scoreBefore, 'Skipping a track must reduce its score');

const targetLike = rec2.provisionalQueue[2];
const likeScoreBefore = targetLike.total_score;
rec2.recordFeedback(targetLike.id, 'like');
const afterLikeEntry = rec2.provisionalQueue.find(t => t.id === targetLike.id);
assert.ok(afterLikeEntry && afterLikeEntry.total_score > likeScoreBefore, 'Liking a track must boost its score');
assert.strictEqual(rec2.getLearnedState().likes, 1);
assert.strictEqual(rec2.getLearnedState().skips, 1);

rec2.resetLearning();
assert.strictEqual(rec2.getLearnedState().likes, 0);
assert.strictEqual(rec2.getLearnedState().skips, 0);

console.log('PASS test_recommender.js: stable=0 fades, (session_id, event_id) dedup, dual-catalog 30-song shortlist, real-time Like/Skip learning.');
