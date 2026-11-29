'use strict';

// Week 4 Automated Reliability & Evaluation Harness (Member C).
// Runs repeated indoor/outdoor/activity-change trials across both listener profiles,
// computes quantitative reliability metrics, and writes evidence/week4_evaluation_report.json
// and evidence/WEEK4_EVALUATION.md.

const fs = require('fs');
const path = require('path');
const { CadenceRecommender } = require('../backend/music/recommender.js');

const ROOT = path.resolve(__dirname, '..');
const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'backend/music/catalog.json'), 'utf8'));
const profiles = JSON.parse(fs.readFileSync(path.join(ROOT, 'backend/music/profiles.json'), 'utf8'));
const contextMap = JSON.parse(fs.readFileSync(path.join(ROOT, 'backend/music/context_map.json'), 'utf8'));
const stableFixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'samples/fixtures/stable_session.json'), 'utf8'));
const confirmedFixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'samples/fixtures/confirmed_transition.json'), 'utf8'));
const twoUserDemo = JSON.parse(fs.readFileSync(path.join(ROOT, 'samples/fixtures/two_user_demo_script.json'), 'utf8'));

function runTrials() {
  const trialSummary = {
    mode: 'automated_in_process_simulation',
    generated_at_utc: new Date().toISOString(),
    caveat: 'Measures recommender logic, schema contract compliance, deduplication, queue stability, and processing latency. Does not replace physical headphone/speaker listening or live wearable filming.',
    stable_trials: {
      runs: 10,
      total_updates: 0,
      false_positive_crossfades: 0,
      stale_null_frames_handled: 0,
      total_queue_revisions: 0
    },
    confirmed_transition_trials: {
      runs: 10,
      expected_unique_crossfades: 20,
      actual_crossfades_issued: 0,
      duplicate_retries_suppressed: 0,
      sudden_3000ms_count: 0,
      gradual_10000ms_count: 0,
      decision_latencies_ms: []
    },
    two_user_comparison: []
  };

  // 1. Repeat stable trials 10 times across both profiles
  for (let i = 0; i < 10; i++) {
    const profileId = i % 2 === 0 ? 'atmospheric' : 'energetic';
    const rec = new CadenceRecommender({ catalog, profiles, contextMap, initialProfile: profileId });
    rec.selectInitialTrack(stableFixture[0]);
    const revStart = rec.queueRevision;
    for (const u of stableFixture) {
      const cloned = { ...u, session_id: `stable-run-${i}` };
      const res = rec.processContextUpdate(cloned);
      trialSummary.stable_trials.total_updates += 1;
      if (res.crossfade_command) trialSummary.stable_trials.false_positive_crossfades += 1;
      if (res.stale_stream) trialSummary.stable_trials.stale_null_frames_handled += 1;
    }
    trialSummary.stable_trials.total_queue_revisions += (rec.queueRevision - revStart);
  }

  // 2. Repeat confirmed transition trials (with duplicate retries + null frames) 10 times across both profiles
  for (let i = 0; i < 10; i++) {
    const profileId = i % 2 === 0 ? 'atmospheric' : 'energetic';
    const rec = new CadenceRecommender({ catalog, profiles, contextMap, initialProfile: profileId });
    rec.selectInitialTrack(confirmedFixture[0]);
    for (const u of confirmedFixture) {
      const cloned = { ...u, session_id: `confirm-run-${i}` };
      const t0 = process.hrtime.bigint();
      const res = rec.processContextUpdate(cloned);
      const dtMs = Number(process.hrtime.bigint() - t0) / 1e6;
      if (res.crossfade_command) {
        trialSummary.confirmed_transition_trials.actual_crossfades_issued += 1;
        trialSummary.confirmed_transition_trials.decision_latencies_ms.push(Number(dtMs.toFixed(3)));
        if (res.crossfade_command.fade_ms === 3000) trialSummary.confirmed_transition_trials.sudden_3000ms_count += 1;
        if (res.crossfade_command.fade_ms === 10000) trialSummary.confirmed_transition_trials.gradual_10000ms_count += 1;
      }
      if (res.duplicate) trialSummary.confirmed_transition_trials.duplicate_retries_suppressed += 1;
    }
  }

  // 3. Two-user contrasting demo comparison (User A vs User B sequential sessions)
  for (const seq of twoUserDemo.sequences) {
    const rec = new CadenceRecommender({ catalog, profiles, contextMap, initialProfile: seq.profile });
    const initial = rec.selectInitialTrack(seq.updates[0]);
    const transitions = [];
    for (const u of seq.updates) {
      const res = rec.processContextUpdate(u);
      if (res.crossfade_command) {
        transitions.push({
          event_id: res.crossfade_command.event_id,
          scene: u.scene ? u.scene.label : null,
          activity: u.activity,
          to_track_id: res.crossfade_command.to_track_id,
          fade_ms: res.crossfade_command.fade_ms,
          top_3_next_queue: res.provisional_queue.slice(0, 3).map(t => t.id)
        });
      }
    }
    trialSummary.two_user_comparison.push({
      shot_label: seq.shot_label,
      profile: seq.profile,
      initial_track_id: initial.id,
      transitions
    });
  }

  // Compute latency summary stats
  const lats = trialSummary.confirmed_transition_trials.decision_latencies_ms.slice().sort((a, b) => a - b);
  const meanLat = lats.reduce((a, b) => a + b, 0) / Math.max(lats.length, 1);
  const p95Lat = lats[Math.min(lats.length - 1, Math.floor(lats.length * 0.95))] || 0;
  trialSummary.confirmed_transition_trials.mean_decision_latency_ms = Number(meanLat.toFixed(3));
  trialSummary.confirmed_transition_trials.p95_decision_latency_ms = Number(p95Lat.toFixed(3));
  delete trialSummary.confirmed_transition_trials.decision_latencies_ms;

  // Verify contrasting rankings on comparable outdoor_street + walking context
  const userATrack = trialSummary.two_user_comparison[0].transitions[0].to_track_id;
  const userBTrack = trialSummary.two_user_comparison[1].transitions[0].to_track_id;
  trialSummary.profiles_differ_on_comparable_context = userATrack !== userBTrack;

  fs.writeFileSync(
    path.join(ROOT, 'evidence/week4_evaluation_report.json'),
    JSON.stringify(trialSummary, null, 2) + '\n',
    'utf8'
  );

  const md = [
    '# Cadence Week 4 Automated Reliability & Evaluation Report (Member C)',
    '',
    `Generated: ${trialSummary.generated_at_utc}`,
    '',
    '> **Verification boundary:** These metrics come from automated in-process simulation of `CadenceRecommender` against ordered `context_update.schema.json` fixtures. Physical speaker/headphone listening, browser MediaRecorder export, and live wearable filming must still be verified on the demo laptop.',
    '',
    '## 1. Stable & Noisy Session Stability (False-Positive Check)',
    '',
    '| Metric | Measured Value | Target |',
    '|---|---|---|',
    `| Repeated stable runs | ${trialSummary.stable_trials.runs} (${trialSummary.stable_trials.total_updates} updates) | Repeated multi-profile runs |`,
    `| False-positive crossfades | ${trialSummary.stable_trials.false_positive_crossfades} | 0 |`,
    `| Stale/null sensor frames handled gracefully | ${trialSummary.stable_trials.stale_null_frames_handled} | All handled without crash or fade |`,
    `| Queue revisions during stable runs | ${trialSummary.stable_trials.total_queue_revisions} | Minimal churn |`,
    '',
    '## 2. Confirmed Transition & Retry Deduplication Reliability',
    '',
    '| Metric | Measured Value |',
    '|---|---|',
    `| Repeated confirmed-transition runs | ${trialSummary.confirmed_transition_trials.runs} |`,
    `| Expected unique confirmed transitions | ${trialSummary.confirmed_transition_trials.expected_unique_crossfades} |`,
    `| Actual crossfade commands issued | ${trialSummary.confirmed_transition_trials.actual_crossfades_issued} |`,
    `| Duplicate (session_id, event_id) retries suppressed | ${trialSummary.confirmed_transition_trials.duplicate_retries_suppressed} |`,
    `| Auto-selected sudden fades (3000 ms) | ${trialSummary.confirmed_transition_trials.sudden_3000ms_count} |`,
    `| Auto-selected gradual fades (10000 ms) | ${trialSummary.confirmed_transition_trials.gradual_10000ms_count} |`,
    `| Recommender decision latency (mean / p95) | ${trialSummary.confirmed_transition_trials.mean_decision_latency_ms} ms / ${trialSummary.confirmed_transition_trials.p95_decision_latency_ms} ms |`,
    '',
    '## 3. Two-User Contrasting Profile Check (Comparable Context)',
    '',
    `Profiles produced different tracks for comparable outdoor walking context: **${trialSummary.profiles_differ_on_comparable_context ? 'YES' : 'NO'}**`,
    '',
    '| Listener | Initial Track | Transition 1 (outdoor_street / walking) | Transition 2 (running) |',
    '|---|---|---|---|',
    ...trialSummary.two_user_comparison.map(u =>
      `| ${u.shot_label} | ${u.initial_track_id} | ${u.transitions[0].to_track_id} (${u.transitions[0].fade_ms} ms) | ${u.transitions[1].to_track_id} (${u.transitions[1].fade_ms} ms) |`
    ),
    ''
  ].join('\n');

  fs.writeFileSync(path.join(ROOT, 'evidence/WEEK4_EVALUATION.md'), md, 'utf8');
  console.log('PASS run_week4_eval.js: wrote evidence/week4_evaluation_report.json and evidence/WEEK4_EVALUATION.md');
}

runTrials();
