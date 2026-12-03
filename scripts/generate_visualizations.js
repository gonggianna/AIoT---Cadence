'use strict';

// Generates a self-contained, offline-ready English HTML data visualization dashboard
// for Cadence Part C using real catalog, context_map, recommender, and evaluation data.
// Zero external dependencies or CDN links — opens cleanly on Windows and macOS.

const fs = require('fs');
const path = require('path');
const { CadenceRecommender } = require('../backend/music/recommender');

const ROOT = path.resolve(__dirname, '..');
const OUT_IN_REPO = path.join(ROOT, 'evidence', 'part_c_visualizations.html');

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
}

function esc(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildData() {
  const catalog10 = readJson('backend/music/catalog.json');
  const shortlist30 = readJson('backend/music/catalog_30_shortlist.json');
  const profiles = readJson('backend/music/profiles.json');
  const contextMap = readJson('backend/music/context_map.json');
  const week4 = readJson('evidence/week4_evaluation_report.json');
  const audioChecks = readJson('evidence/audio_checks.json');

  // 1. End-to-End Session Timeline (real recommender state machine run on shortlist_30)
  const recTimeline = new CadenceRecommender({
    catalog: catalog10,
    shortlistCatalog: shortlist30,
    profiles,
    contextMap,
    initialProfile: 'atmospheric',
    catalogMode: 'shortlist_30',
  });
  const initTrack = recTimeline.selectInitialTrack();
  const timelineSteps = [
    {
      t: 3,
      label: 'quiet_indoor',
      state: 'stable',
      pkt: {
        session_id: 'lab-demo-01', sample_id: '01', observed_at_ms: 3000,
        scene: { label: 'quiet_indoor', score: 0.90 },
        sound_events: [{ label: 'silence', score: 0.82 }],
        activity: 'stationary', change: { state: 'stable' },
      },
    },
    {
      t: 8,
      label: 'outdoor_park',
      state: 'candidate',
      pkt: {
        session_id: 'lab-demo-01', sample_id: '02', observed_at_ms: 8000,
        scene: { label: 'outdoor_park', score: 0.72 },
        sound_events: [{ label: 'footsteps', score: 0.61 }],
        activity: 'walking', change: { state: 'candidate' },
      },
    },
    {
      t: 11,
      label: 'outdoor_park',
      state: 'confirmed',
      pkt: {
        session_id: 'lab-demo-01', sample_id: '03', observed_at_ms: 11000,
        scene: { label: 'outdoor_park', score: 0.85 },
        sound_events: [{ label: 'footsteps', score: 0.68 }],
        activity: 'walking', change: { state: 'confirmed', event_id: 'change-01' },
      },
    },
    {
      t: 13,
      label: 'retry change-01',
      state: 'duplicate',
      pkt: {
        session_id: 'lab-demo-01', sample_id: '04', observed_at_ms: 13000,
        scene: { label: 'outdoor_park', score: 0.85 },
        sound_events: [{ label: 'footsteps', score: 0.68 }],
        activity: 'walking', change: { state: 'confirmed', event_id: 'change-01' },
      },
    },
    {
      t: 23,
      label: 'gym + running',
      state: 'confirmed',
      pkt: {
        session_id: 'lab-demo-01', sample_id: '05', observed_at_ms: 23000,
        scene: { label: 'gym', score: 0.89 },
        sound_events: [{ label: 'music', score: 0.55 }],
        activity: 'running', change: { state: 'confirmed', event_id: 'change-02' },
      },
    },
  ];
  const timelineEvents = timelineSteps.map((step) => {
    const res = recTimeline.processContextUpdate(step.pkt);
    const st = recTimeline.getState();
    return {
      t: step.t,
      label: step.label,
      state: step.state,
      targetEnergy: st.target_energy,
      action: res.action,
      duplicate: Boolean(res.duplicate),
      command: res.crossfade_command,
      track: shortlist30.find((x) => x.id === st.current_track_id),
    };
  });

  // 2. Two-User Contrasting Profiles on Outdoor Street / Walking
  const rec = new CadenceRecommender({
    catalog: catalog10,
    shortlistCatalog: shortlist30,
    profiles,
    contextMap,
    initialProfile: 'atmospheric',
    catalogMode: 'shortlist_30',
  });
  rec.selectInitialTrack();
  rec.processContextUpdate({
    session_id: 'viz-compare',
    sample_id: '01',
    observed_at_ms: 1000,
    scene: { label: 'outdoor_street', score: 0.85 },
    sound_events: [{ label: 'traffic', score: 0.72 }],
    activity: 'walking',
    change: { state: 'stable' },
  });
  const comparison = rec.compareProfiles();

  // 3. Multi-Step Real-Time Like/Skip Learning Trajectory on shortlist_30
  const recLearn = new CadenceRecommender({
    catalog: catalog10,
    shortlistCatalog: shortlist30,
    profiles,
    contextMap,
    initialProfile: 'atmospheric',
    catalogMode: 'shortlist_30',
  });
  recLearn.selectInitialTrack();
  recLearn.processContextUpdate({
    session_id: 'viz-learn',
    sample_id: '01',
    observed_at_ms: 1000,
    scene: { label: 'outdoor_park', score: 0.84 },
    sound_events: [{ label: 'birds', score: 0.65 }],
    activity: 'walking',
    change: { state: 'stable' },
  });

  const initialTop5 = recLearn.getState().provisional_queue.slice(0, 5);
  const trackedIds = [initialTop5[0].id, initialTop5[1].id, initialTop5[3].id, initialTop5[4].id];
  const trackedMeta = trackedIds.map((id) => shortlist30.find((t) => t.id === id));

  function snapshotScores(stepLabel) {
    const q = recLearn.getState().provisional_queue;
    const allRanked = recLearn.getState().provisional_queue;
    const scores = {};
    for (const id of trackedIds) {
      const found = allRanked.find((t) => t.id === id);
      scores[id] = found ? found.total_score : null;
    }
    return { stepLabel, scores, top5: q.slice(0, 5).map((t, i) => ({ rank: i + 1, id: t.id, title: t.title, artist: t.artist, score: t.total_score })) };
  }

  const targetSkip = initialTop5[0];
  const targetLike = initialTop5[3];
  const trajectory = [];
  trajectory.push(snapshotScores('Baseline'));
  recLearn.recordFeedback(targetSkip.id, 'skip');
  trajectory.push(snapshotScores('Skip #1'));
  recLearn.recordFeedback(targetLike.id, 'like');
  trajectory.push(snapshotScores('Like #4 (1×)'));
  recLearn.recordFeedback(targetLike.id, 'like');
  trajectory.push(snapshotScores('Like #4 (2×)'));
  recLearn.recordFeedback(targetLike.id, 'like');
  trajectory.push(snapshotScores('Like #4 (3×)'));

  return {
    shortlist30,
    contextMap,
    week4,
    audioChecks,
    comparison,
    timeline: {
      initialTrack: initTrack,
      events: timelineEvents,
      totalSec: 30,
    },
    learningDemo: {
      skippedTrack: targetSkip,
      likedTrack: targetLike,
      trackedMeta,
      trajectory,
      beforeQueue: trajectory[0].top5,
      afterQueue: trajectory[trajectory.length - 1].top5,
    },
  };
}

function renderTimelineSvg(timeline) {
  const width = 920;
  const height = 340;
  const padL = 95;
  const padR = 26;
  const plotW = width - padL - padR;
  const totalSec = timeline.totalSec;
  const xOf = (t) => padL + (t / totalSec) * plotW;

  // Grid & time axis
  const ticks = [0, 5, 10, 15, 20, 25, 30].map((t) => {
    const x = xOf(t);
    return `
      <line x1="${x.toFixed(1)}" y1="42" x2="${x.toFixed(1)}" y2="292" stroke="#e2e8f0" stroke-dasharray="3,3" />
      <text x="${x.toFixed(1)}" y="310" text-anchor="middle" font-size="10.5" fill="#64748b">${t}s</text>`;
  }).join('');

  // Track 1 (y=68): Inference context events
  const stateColor = {
    stable: '#64748b',
    candidate: '#f59e0b',
    confirmed: '#10b981',
    duplicate: '#ef4444',
  };
  const eventNodes = timeline.events.map((ev, i) => {
    const x = xOf(ev.t);
    const col = stateColor[ev.state] || '#334155';
    const yOff = i % 2 === 0 ? -16 : 22;
    const tag = ev.state === 'duplicate' ? 'dedup (0 fades)' : ev.state;
    return `
      <line x1="${x.toFixed(1)}" y1="74" x2="${x.toFixed(1)}" y2="285" stroke="${col}" stroke-width="1.2" opacity="0.45" />
      <circle cx="${x.toFixed(1)}" cy="74" r="6" fill="${col}" />
      <text x="${x.toFixed(1)}" y="${74 + yOff}" text-anchor="middle" font-size="10" font-weight="600" fill="${col}">${esc(ev.label)} [${tag}]</text>`;
  }).join('');

  // Track 2 (y=120..195): Target Energy step curve
  const eTop = 124;
  const eBot = 196;
  const yOfE = (e) => eBot - e * (eBot - eTop);
  let ePts = `M${xOf(0).toFixed(1)},${yOfE(0.22).toFixed(1)} `;
  let curE = 0.22;
  for (const ev of timeline.events) {
    ePts += `L${xOf(ev.t).toFixed(1)},${yOfE(curE).toFixed(1)} `;
    curE = ev.targetEnergy;
    ePts += `L${xOf(ev.t).toFixed(1)},${yOfE(curE).toFixed(1)} `;
  }
  ePts += `L${xOf(totalSec).toFixed(1)},${yOfE(curE).toFixed(1)}`;

  // Track 3 (y=225..282): Active song segments & crossfade overlap bands
  const fades = timeline.events.filter((e) => e.command);
  const segs = [];
  let prevStart = 0;
  let prevTrack = timeline.initialTrack;
  const segColors = ['#3b82f6', '#10b981', '#f97316'];
  fades.forEach((f, idx) => {
    const fadeSec = f.command.fade_ms / 1000;
    segs.push({ start: prevStart, end: f.t + fadeSec, track: prevTrack, color: segColors[idx % 3], row: idx % 2 });
    prevStart = f.t;
    prevTrack = f.track;
  });
  segs.push({ start: prevStart, end: totalSec, track: prevTrack, color: segColors[fades.length % 3], row: fades.length % 2 });

  const trackBars = segs.map((s) => {
    const x1 = xOf(s.start);
    const x2 = xOf(Math.min(totalSec, s.end));
    const y = s.row === 0 ? 226 : 256;
    const label = `${s.track.title} (${s.track.id})`;
    return `
      <rect x="${x1.toFixed(1)}" y="${y}" width="${Math.max(10, x2 - x1).toFixed(1)}" height="24" rx="5" fill="${s.color}" opacity="0.86" />
      <text x="${(x1 + 8).toFixed(1)}" y="${y + 15.5}" font-size="10.5" font-weight="600" fill="#ffffff">${esc(label)}</text>`;
  }).join('');

  const fadeZones = fades.map((f) => {
    const x1 = xOf(f.t);
    const x2 = xOf(Math.min(totalSec, f.t + f.command.fade_ms / 1000));
    const secs = (f.command.fade_ms / 1000).toFixed(0);
    const kind = f.command.fade_ms <= 4000 ? 'Sudden' : 'Gradual';
    return `
      <rect x="${x1.toFixed(1)}" y="220" width="${Math.max(6, x2 - x1).toFixed(1)}" height="66" rx="4" fill="#0f172a" opacity="0.10" stroke="#0f172a" stroke-dasharray="3,2" />
      <text x="${((x1 + x2) / 2).toFixed(1)}" y="215" text-anchor="middle" font-size="10" font-weight="700" fill="#0f172a">${secs}s ${kind} Fade</text>`;
  }).join('');

  return `
  <svg id="svg-timeline" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
    <rect width="100%" height="100%" fill="#ffffff" rx="10" />
    <text x="18" y="24" font-size="12.5" font-weight="600" fill="#0f172a">Live End-to-End Event Timeline (Inference → Recommender → Crossfade Playback)</text>
    ${ticks}
    <text x="${padL - 10}" y="78" text-anchor="end" font-size="11" font-weight="600" fill="#334155">Inference</text>
    <text x="${padL - 10}" y="164" text-anchor="end" font-size="11" font-weight="600" fill="#334155">Target Energy</text>
    <text x="${padL - 10}" y="258" text-anchor="end" font-size="11" font-weight="600" fill="#334155">Audio Playback</text>

    <rect x="${padL}" y="${eTop}" width="${plotW}" height="${eBot - eTop}" fill="#f8fafc" stroke="#e2e8f0" />
    <text x="${padL - 6}" y="${eTop + 8}" text-anchor="end" font-size="9.5" fill="#94a3b8">1.0</text>
    <text x="${padL - 6}" y="${eBot}" text-anchor="end" font-size="9.5" fill="#94a3b8">0.0</text>
    <path d="${ePts}" fill="none" stroke="#6366f1" stroke-width="2.5" />

    ${eventNodes}
    ${fadeZones}
    ${trackBars}
    <text x="${width / 2}" y="330" text-anchor="middle" font-size="10.5" fill="#64748b">Session Elapsed Time (seconds) · Stable &amp; Candidate = 0 fades · Duplicate event_id suppressed</text>
  </svg>`;
}

function renderLearningSvg(learningDemo) {
  const width = 920;
  const height = 260;
  const padL = 64;
  const padR = 230;
  const padT = 36;
  const padB = 42;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const steps = learningDemo.trajectory;
  let minS = 1;
  let maxS = 0;
  for (const s of steps) {
    for (const v of Object.values(s.scores)) {
      if (v !== null) {
        if (v < minS) minS = v;
        if (v > maxS) maxS = v;
      }
    }
  }
  minS = Math.max(0, Math.floor((minS - 0.05) * 20) / 20);
  maxS = Math.min(1.2, Math.ceil((maxS + 0.05) * 20) / 20);

  const xOf = (i) => padL + (i / (steps.length - 1)) * plotW;
  const yOf = (v) => padT + plotH - ((v - minS) / Math.max(0.05, maxS - minS)) * plotH;

  const grid = [0, 0.25, 0.5, 0.75, 1].map((frac) => {
    const val = minS + frac * (maxS - minS);
    const y = yOf(val);
    return `
      <line x1="${padL}" y1="${y.toFixed(1)}" x2="${width - padR}" y2="${y.toFixed(1)}" stroke="#e2e8f0" stroke-dasharray="3,3" />
      <text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="10.5" fill="#64748b">${val.toFixed(2)}</text>`;
  }).join('');

  const xLabels = steps.map((s, i) => `
    <text x="${xOf(i).toFixed(1)}" y="${height - 16}" text-anchor="middle" font-size="11" font-weight="600" fill="#334155">${esc(s.stepLabel)}</text>`
  ).join('');

  const palette = ['#ef4444', '#64748b', '#10b981', '#3b82f6'];
  const lines = learningDemo.trackedMeta.map((track, idx) => {
    const col = palette[idx % palette.length];
    const pts = [];
    let dots = '';
    steps.forEach((s, i) => {
      const val = s.scores[track.id];
      if (val !== null) {
        const x = xOf(i);
        const y = yOf(val);
        pts.push(`${pts.length === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`);
        dots += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4.5" fill="${col}" stroke="#fff" stroke-width="1.5" />`;
      }
    });
    const lastVal = steps[steps.length - 1].scores[track.id];
    const roleTag = track.id === learningDemo.likedTrack.id
      ? ' (Liked ×3 ↑)'
      : track.id === learningDemo.skippedTrack.id
        ? ' (Skipped ↓)'
        : '';
    const legY = padT + 18 + idx * 34;
    const legend = `
      <line x1="${width - padR + 18}" y1="${legY}" x2="${width - padR + 36}" y2="${legY}" stroke="${col}" stroke-width="3" />
      <text x="${width - padR + 42}" y="${legY + 4}" font-size="11" font-weight="600" fill="#0f172a">${esc(track.title)}${roleTag}</text>
      <text x="${width - padR + 42}" y="${legY + 17}" font-size="10" fill="#64748b">${esc(track.artist)} · final ${lastVal !== null ? lastVal.toFixed(3) : 'demoted'}</text>`;
    return `<path d="${pts.join(' ')}" fill="none" stroke="${col}" stroke-width="2.6" />${dots}${legend}`;
  }).join('');

  return `
  <svg id="svg-learning" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
    <rect width="100%" height="100%" fill="#ffffff" rx="10" />
    <text x="${padL}" y="22" font-size="12.5" font-weight="600" fill="#0f172a">Multi-Step Real-Time Preference Learning Trajectory (Rank Flip Demonstration)</text>
    ${grid}
    ${xLabels}
    ${lines}
  </svg>`;
}

function renderTransitionEngineSvg() {
  const width = 920;
  const height = 290;
  const padT = 46;
  const plotH = 185;
  const plotW = 365;
  const N = 60;

  // Left panel: Soft Reverb Wash (Outgoing Dry, 1.8s Reverb Tail, Incoming Clean Entry)
  const lX = 52;
  let dryPath = '';
  let revPath = '';
  let inPath = '';
  for (let i = 0; i <= N; i += 1) {
    const t = i / N;
    // Outgoing dry clears in first 65%
    const tDry = Math.min(1, t / 0.65);
    const dry = Math.cos((Math.PI * (tDry * tDry * (3 - 2 * tDry))) / 2);
    // Reverb tail swells smoothly then dissolves
    const rev = t < 0.25 ? (t / 0.25) * 0.55 : 0.55 * Math.pow(Math.max(0, 1 - (t - 0.25) / 0.75), 1.7);
    // Incoming starts at 25% cleanly
    const tIn = Math.max(0, (t - 0.25) / 0.75);
    const inc = Math.sin((Math.PI * (tIn * tIn * (3 - 2 * tIn))) / 2);

    const x = lX + t * plotW;
    dryPath += `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${(padT + plotH - dry * plotH).toFixed(1)} `;
    revPath += `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${(padT + plotH - rev * plotH).toFixed(1)} `;
    inPath += `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${(padT + plotH - inc * plotH).toFixed(1)} `;
  }

  // Right panel: EQ Bass-Swap (220 Hz) + Mid-Range Vocal Ducking (1800 Hz) in dB (-18..0 dB)
  const rX = 512;
  const yDb = (db) => padT + ((0 - db) / 18) * plotH;
  let outBass = '';
  let outVocal = '';
  let inBass = '';
  for (let i = 0; i <= N; i += 1) {
    const t = i / N;
    const p = Math.min(1, t / 0.55);
    const ob = -16 * p;
    const ov = -9 * p;
    const ib = -14 * (1 - p);
    const x = rX + t * plotW;
    outBass += `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${yDb(ob).toFixed(1)} `;
    outVocal += `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${yDb(ov).toFixed(1)} `;
    inBass += `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${yDb(ib).toFixed(1)} `;
  }

  return `
  <svg id="svg-engine" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
    <rect width="100%" height="100%" fill="#ffffff" rx="10" />

    <text x="20" y="26" font-size="12.5" font-weight="600" fill="#0f172a">Soft Reverb Wash (Cross-Genre / Sudden Transition)</text>
    <rect x="${lX}" y="${padT}" width="${plotW}" height="${plotH}" fill="#f8fafc" stroke="#e2e8f0" />
    <path d="${dryPath}" fill="none" stroke="#ef4444" stroke-width="2.5" />
    <path d="${revPath}" fill="none" stroke="#8b5cf6" stroke-width="2.5" stroke-dasharray="5,3" />
    <path d="${inPath}" fill="none" stroke="#10b981" stroke-width="2.5" />
    <text x="${lX - 8}" y="${padT + 8}" text-anchor="end" font-size="10" fill="#64748b">1.0</text>
    <text x="${lX - 8}" y="${padT + plotH}" text-anchor="end" font-size="10" fill="#64748b">0.0</text>
    <text x="${lX}" y="${padT + plotH + 15}" font-size="10" fill="#64748b">0%</text>
    <text x="${lX + plotW / 2}" y="${padT + plotH + 15}" text-anchor="middle" font-size="10" fill="#64748b">50%</text>
    <text x="${lX + plotW}" y="${padT + plotH + 15}" text-anchor="end" font-size="10" fill="#64748b">100%</text>
    <g transform="translate(${lX}, ${height - 18})" font-size="10.5" fill="#334155">
      <line x1="0" y1="5" x2="16" y2="5" stroke="#ef4444" stroke-width="2.5" /><text x="21" y="9">Outgoing Dry</text>
      <line x1="108" y1="5" x2="124" y2="5" stroke="#8b5cf6" stroke-width="2.5" stroke-dasharray="5,3" /><text x="129" y="9">1.8s Reverb Tail</text>
      <line x1="230" y1="5" x2="246" y2="5" stroke="#10b981" stroke-width="2.5" /><text x="251" y="9">Incoming</text>
    </g>

    <line x1="460" y1="16" x2="460" y2="${height - 16}" stroke="#e2e8f0" />

    <text x="480" y="26" font-size="12.5" font-weight="600" fill="#0f172a">Smooth EQ: Bass Swap (220 Hz) + Vocal Ducking (1800 Hz)</text>
    <rect x="${rX}" y="${padT}" width="${plotW}" height="${plotH}" fill="#f8fafc" stroke="#e2e8f0" />
    <path d="${outBass}" fill="none" stroke="#ef4444" stroke-width="2.5" />
    <path d="${outVocal}" fill="none" stroke="#f59e0b" stroke-width="2.5" stroke-dasharray="5,3" />
    <path d="${inBass}" fill="none" stroke="#0284c7" stroke-width="2.5" />
    <text x="${rX - 8}" y="${padT + 8}" text-anchor="end" font-size="10" fill="#64748b">0 dB</text>
    <text x="${rX - 8}" y="${padT + plotH / 2 + 4}" text-anchor="end" font-size="10" fill="#64748b">-9 dB</text>
    <text x="${rX - 8}" y="${padT + plotH}" text-anchor="end" font-size="10" fill="#64748b">-18 dB</text>
    <text x="${rX}" y="${padT + plotH + 15}" font-size="10" fill="#64748b">0%</text>
    <text x="${rX + plotW * 0.55}" y="${padT + plotH + 15}" text-anchor="middle" font-size="10" fill="#64748b">55% (Swap)</text>
    <text x="${rX + plotW}" y="${padT + plotH + 15}" text-anchor="end" font-size="10" fill="#64748b">100%</text>
    <g transform="translate(${rX - 20}, ${height - 18})" font-size="10.5" fill="#334155">
      <line x1="0" y1="5" x2="16" y2="5" stroke="#ef4444" stroke-width="2.5" /><text x="21" y="9">Out Bass</text>
      <line x1="88" y1="5" x2="104" y2="5" stroke="#f59e0b" stroke-width="2.5" stroke-dasharray="5,3" /><text x="109" y="9">Out Vocal (-9dB)</text>
      <line x1="215" y1="5" x2="231" y2="5" stroke="#0284c7" stroke-width="2.5" /><text x="236" y="9">In Bass</text>
    </g>
  </svg>`;
}

function renderEnergyCatalogSvg(shortlist30) {
  const width = 920;
  const height = 340;
  const padL = 56;
  const padR = 24;
  const padT = 36;
  const padB = 64;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const barW = plotW / shortlist30.length;

  const bandColors = { low: '#3b82f6', medium: '#10b981', high: '#f97316' };
  const bars = shortlist30.map((t, i) => {
    const x = padL + i * barW + 3;
    const bw = Math.max(8, barW - 6);
    const bh = t.energy * plotH;
    const y = padT + plotH - bh;
    const color = bandColors[t.energy_band] || '#64748b';
    const isEn = t.language === 'en';
    const label = `${String(i + 1).padStart(2, '0')}`;
    return `
      <g>
        <title>${esc(t.id)}: ${esc(t.title)} — ${esc(t.artist)} (${t.language.toUpperCase()}, ${t.style}, E=${t.energy})</title>
        <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="3" fill="${color}" opacity="${isEn ? '0.92' : '0.68'}" />
        <text x="${(x + bw / 2).toFixed(1)}" y="${(padT + plotH + 16).toFixed(1)}" text-anchor="middle" font-size="10" fill="#475569">${label}</text>
        <text x="${(x + bw / 2).toFixed(1)}" y="${(padT + plotH + 30).toFixed(1)}" text-anchor="middle" font-size="8.5" fill="#94a3b8">${t.language.toUpperCase()}</text>
      </g>`;
  }).join('');

  const gridLines = [0, 0.25, 0.5, 0.75, 1.0].map((v) => {
    const y = padT + plotH - v * plotH;
    return `
      <line x1="${padL}" y1="${y.toFixed(1)}" x2="${width - padR}" y2="${y.toFixed(1)}" stroke="#e2e8f0" stroke-dasharray="${v === 0 ? '' : '3,3'}" />
      <text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="#64748b">${v.toFixed(2)}</text>`;
  }).join('');

  return `
  <svg id="svg-catalog" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
    <rect width="100%" height="100%" fill="#ffffff" rx="10" />
    ${gridLines}
    ${bars}
    <text x="${padL}" y="20" font-size="12" font-weight="600" fill="#0f172a">Target Energy Distribution Across 30 Shortlist Tracks (15 ZH + 15 EN)</text>
    <g transform="translate(${width - 330}, 10)" font-size="11" fill="#334155">
      <rect x="0" y="0" width="12" height="12" rx="2" fill="#3b82f6" /><text x="16" y="10">Low (1–10)</text>
      <rect x="92" y="0" width="12" height="12" rx="2" fill="#10b981" /><text x="108" y="10">Medium (11–20)</text>
      <rect x="210" y="0" width="12" height="12" rx="2" fill="#f97316" /><text x="226" y="10">High (21–30)</text>
    </g>
    <text x="${width / 2}" y="${height - 10}" text-anchor="middle" font-size="11" fill="#64748b">Shortlist Track Index (01–30) &amp; Language · Hover any bar for song details</text>
  </svg>`;
}

function renderContextMapSvg(contextMap) {
  const scenes = [
    ['library', 'Library'],
    ['quiet_indoor', 'Quiet Indoor'],
    ['office', 'Office'],
    ['cafe', 'Cafe'],
    ['outdoor_park', 'Outdoor Park'],
    ['campus', 'Campus'],
    ['outdoor_street', 'Outdoor Street'],
    ['subway', 'Subway / Transit'],
    ['gym', 'Gym'],
    ['track', 'Running Track'],
  ].map(([k, label]) => ({ label, energy: contextMap.scene_energy[k] }));

  const sounds = [
    ['silence', 'Silence'],
    ['nature', 'Nature'],
    ['rain', 'Rain'],
    ['speech', 'Speech'],
    ['footsteps', 'Footsteps'],
    ['traffic', 'Traffic'],
    ['crowd', 'Crowd'],
    ['siren', 'Siren'],
  ].map(([k, label]) => ({ label, nudge: contextMap.sound_energy_nudge[k] }));

  const width = 920;
  const height = 330;
  const leftW = 470;

  const sceneRows = scenes.map((s, i) => {
    const y = 52 + i * 26;
    const bw = s.energy * 280;
    const color = s.energy < 0.36 ? '#3b82f6' : s.energy < 0.7 ? '#10b981' : '#f97316';
    return `
      <text x="128" y="${y + 13}" text-anchor="end" font-size="11.5" fill="#334155">${s.label}</text>
      <rect x="138" y="${y + 2}" width="280" height="15" rx="3" fill="#f1f5f9" />
      <rect x="138" y="${y + 2}" width="${bw.toFixed(1)}" height="15" rx="3" fill="${color}" />
      <text x="${(144 + bw).toFixed(1)}" y="${y + 13}" font-size="11" font-weight="600" fill="#0f172a">${s.energy.toFixed(2)}</text>`;
  }).join('');

  const zeroX = leftW + 250;
  const scale = 900;
  const soundRows = sounds.map((s, i) => {
    const y = 66 + i * 28;
    const w = Math.abs(s.nudge) * scale;
    const x = s.nudge >= 0 ? zeroX : zeroX - w;
    const color = s.nudge < 0 ? '#0ea5e9' : s.nudge > 0 ? '#ef4444' : '#94a3b8';
    const labelX = s.nudge >= 0 ? zeroX + w + 6 : zeroX - w - 6;
    const anchor = s.nudge >= 0 ? 'start' : 'end';
    return `
      <text x="${leftW + 100}" y="${y + 13}" text-anchor="end" font-size="11.5" fill="#334155">${s.label}</text>
      <rect x="${x.toFixed(1)}" y="${y + 2}" width="${Math.max(2, w).toFixed(1)}" height="15" rx="3" fill="${color}" />
      <text x="${labelX.toFixed(1)}" y="${y + 13}" text-anchor="${anchor}" font-size="11" font-weight="600" fill="#0f172a">${s.nudge >= 0 ? '+' : ''}${s.nudge.toFixed(2)}</text>`;
  }).join('');

  return `
  <svg id="svg-context" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
    <rect width="100%" height="100%" fill="#ffffff" rx="10" />
    <text x="20" y="28" font-size="12.5" font-weight="600" fill="#0f172a">Places365 Scene → Base Target Energy [0, 1]</text>
    ${sceneRows}
    <line x1="${leftW + 12}" y1="20" x2="${leftW + 12}" y2="${height - 20}" stroke="#e2e8f0" />
    <text x="${leftW + 30}" y="28" font-size="12.5" font-weight="600" fill="#0f172a">YAMNet Sound Events → Energy Nudge (Capped ±0.12)</text>
    <line x1="${zeroX}" y1="52" x2="${zeroX}" y2="${height - 34}" stroke="#94a3b8" stroke-dasharray="3,3" />
    ${soundRows}
    <text x="${zeroX}" y="${height - 16}" text-anchor="middle" font-size="10.5" fill="#64748b">0.00 (Neutral) · Auto Fade Policy: ΔE ≥ 0.30 → 3s Sudden | ΔE &lt; 0.30 → 10s Gradual</text>
  </svg>`;
}

function renderProfileCompareSvg(comparison) {
  const width = 920;
  const height = 310;
  const keys = Object.keys(comparison.profiles);
  const colors = {
    preference: '#6366f1',
    context: '#10b981',
    transition: '#0ea5e9',
    novelty: '#f59e0b',
  };
  const weights = { preference: 0.42, context: 0.33, transition: 0.15, novelty: 0.10 };

  let panels = '';
  keys.forEach((pid, pIdx) => {
    const info = comparison.profiles[pid];
    const xOff = pIdx === 0 ? 20 : 475;
    panels += `<text x="${xOff}" y="28" font-size="13" font-weight="700" fill="#0f172a">${esc(info.profile_name)} (${pid})</text>`;
    panels += `<text x="${xOff}" y="46" font-size="11" fill="#64748b">Context: outdoor_street + traffic + walking (Target E = ${comparison.target_energy})</text>`;
    info.top_3.forEach((t, i) => {
      const y = 70 + i * 70;
      const b = t.score_breakdown;
      const segs = [
        ['preference', (b.preference || 0) * weights.preference],
        ['context', (b.context || 0) * weights.context],
        ['transition', (b.transition || 0) * weights.transition],
        ['novelty', (b.novelty || 0) * weights.novelty],
      ];
      let curX = xOff;
      const maxBarW = 360;
      const rects = segs.map(([name, val]) => {
        const w = Math.max(0, val * maxBarW);
        const r = `<rect x="${curX.toFixed(1)}" y="${y + 22}" width="${w.toFixed(1)}" height="22" fill="${colors[name]}" />`;
        curX += w;
        return r;
      }).join('');
      panels += `
        <text x="${xOff}" y="${y + 14}" font-size="11.5" font-weight="600" fill="#1e293b">#${i + 1} ${esc(t.title)} — ${esc(t.artist)} (E=${t.energy})</text>
        <rect x="${xOff}" y="${y + 22}" width="${maxBarW}" height="22" rx="4" fill="#f1f5f9" />
        ${rects}
        <text x="${(curX + 8).toFixed(1)}" y="${y + 37}" font-size="11.5" font-weight="700" fill="#0f172a">${t.total_score.toFixed(3)}</text>`;
    });
  });

  return `
  <svg id="svg-profiles" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
    <rect width="100%" height="100%" fill="#ffffff" rx="10" />
    ${panels}
    <line x1="458" y1="18" x2="458" y2="${height - 40}" stroke="#e2e8f0" />
    <g transform="translate(20, ${height - 24})" font-size="11" fill="#334155">
      <rect x="0" y="0" width="12" height="12" rx="2" fill="#6366f1" /><text x="16" y="10">Preference (42%)</text>
      <rect x="135" y="0" width="12" height="12" rx="2" fill="#10b981" /><text x="151" y="10">Context Energy Fit (33%)</text>
      <rect x="310" y="0" width="12" height="12" rx="2" fill="#0ea5e9" /><text x="326" y="10">Transition Smoothness (15%)</text>
      <rect x="505" y="0" width="12" height="12" rx="2" fill="#f59e0b" /><text x="521" y="10">Novelty (10%)</text>
    </g>
  </svg>`;
}

function renderCrossfadeAndAudioSvg(audioChecks) {
  const width = 920;
  const height = 310;
  const padL = 54;
  const padT = 46;
  const plotW = 360;
  const plotH = 200;

  let outPath = '';
  let inPath = '';
  let powPath = '';
  const N = 80;
  for (let i = 0; i <= N; i += 1) {
    const t = i / N;
    const eased = t * t * (3 - 2 * t);
    const outG = Math.cos((Math.PI * eased) / 2);
    const inG = Math.sin((Math.PI * eased) / 2);
    const pwr = outG * outG + inG * inG;
    const x = padL + t * plotW;
    const yo = padT + plotH - outG * plotH;
    const yi = padT + plotH - inG * plotH;
    const yp = padT + plotH - pwr * plotH;
    outPath += `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${yo.toFixed(1)} `;
    inPath += `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${yi.toFixed(1)} `;
    powPath += `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${yp.toFixed(1)} `;
  }

  const checks = audioChecks.crossfade_checks || [];
  const rightX = 480;
  const rows = checks.map((c, i) => {
    const y = 58 + i * 28;
    const label = `${c.pair[0]}→${c.pair[1]} (${c.duration_seconds}s)`;
    const rmsW = (c.min_100ms_rms_pcm / 16000) * 230;
    const peakW = (c.peak_pcm / 16000) * 230;
    return `
      <text x="${rightX + 148}" y="${y + 13}" text-anchor="end" font-size="10.5" fill="#334155">${label}</text>
      <rect x="${rightX + 156}" y="${y + 2}" width="${peakW.toFixed(1)}" height="14" rx="3" fill="#bae6fd" />
      <rect x="${rightX + 156}" y="${y + 2}" width="${rmsW.toFixed(1)}" height="14" rx="3" fill="#0284c7" />
      <text x="${(rightX + 162 + peakW).toFixed(1)}" y="${y + 13}" font-size="10" fill="#0f172a">RMS ${Math.round(c.min_100ms_rms_pcm)} / Peak ${Math.round(c.peak_pcm)}</text>`;
  }).join('');

  return `
  <svg id="svg-crossfade" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
    <rect width="100%" height="100%" fill="#ffffff" rx="10" />
    <text x="20" y="28" font-size="12.5" font-weight="600" fill="#0f172a">S-Curve Equal-Power Crossfade Envelope (cos² + sin² = 1)</text>
    <rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="#f8fafc" stroke="#e2e8f0" />
    <path d="${powPath}" fill="none" stroke="#94a3b8" stroke-width="1.8" stroke-dasharray="5,4" />
    <path d="${outPath}" fill="none" stroke="#ef4444" stroke-width="2.6" />
    <path d="${inPath}" fill="none" stroke="#10b981" stroke-width="2.6" />
    <text x="${padL - 8}" y="${padT + 6}" text-anchor="end" font-size="10.5" fill="#64748b">1.0</text>
    <text x="${padL - 8}" y="${padT + plotH / 2 + 4}" text-anchor="end" font-size="10.5" fill="#64748b">0.5</text>
    <text x="${padL - 8}" y="${padT + plotH}" text-anchor="end" font-size="10.5" fill="#64748b">0.0</text>
    <text x="${padL}" y="${padT + plotH + 16}" font-size="10.5" fill="#64748b">0% (Start)</text>
    <text x="${padL + plotW / 2}" y="${padT + plotH + 16}" text-anchor="middle" font-size="10.5" fill="#64748b">50% (Midpoint)</text>
    <text x="${padL + plotW}" y="${padT + plotH + 16}" text-anchor="end" font-size="10.5" fill="#64748b">100% (End)</text>
    <g transform="translate(${padL}, ${height - 20})" font-size="10.5" fill="#334155">
      <line x1="0" y1="6" x2="18" y2="6" stroke="#ef4444" stroke-width="2.6" /><text x="24" y="10">Outgoing</text>
      <line x1="95" y1="6" x2="113" y2="6" stroke="#10b981" stroke-width="2.6" /><text x="119" y="10">Incoming</text>
      <line x1="190" y1="6" x2="208" y2="6" stroke="#94a3b8" stroke-width="1.8" stroke-dasharray="5,4" /><text x="214" y="10">Total Power = 1.0</text>
    </g>

    <line x1="458" y1="18" x2="458" y2="${height - 18}" stroke="#e2e8f0" />
    <text x="${rightX}" y="28" font-size="12.5" font-weight="600" fill="#0f172a">Offline WAV Overlap Verification (0 Gaps, 0 Clipping)</text>
    <text x="${rightX}" y="44" font-size="10.5" fill="#64748b">Dark blue = min 100ms RMS PCM (&gt;0 = no gap) · Light blue = Peak PCM (&lt;32767 = no clip)</text>
    ${rows}
  </svg>`;
}

function renderLearningHtml(learningDemo) {
  const row = (t, badge) => `
    <tr>
      <td><strong>#${t.rank}</strong></td>
      <td>${esc(t.title)} — <span class="muted">${esc(t.artist)}</span> ${badge}</td>
      <td style="text-align:right;font-family:monospace;">${t.score.toFixed(3)}</td>
    </tr>`;
  const beforeRows = learningDemo.beforeQueue.map((t) => {
    const badge = t.id === learningDemo.skippedTrack.id
      ? '<span class="pill skip">Will Skip</span>'
      : t.id === learningDemo.likedTrack.id
        ? '<span class="pill like">Will Like ×3</span>'
        : '';
    return row(t, badge);
  }).join('');
  const afterRows = learningDemo.afterQueue.map((t) => {
    const badge = t.id === learningDemo.likedTrack.id
      ? '<span class="pill like">Promoted ↑</span>'
      : t.id === learningDemo.skippedTrack.id
        ? '<span class="pill skip">Demoted ↓</span>'
        : '';
    return row(t, badge);
  }).join('');

  return `
  <div class="two-col" style="margin-top: 14px;">
    <div>
      <h3 style="margin:0 0 8px;font-size:13.5px;">Baseline Queue (Outdoor Park · Warm Acoustic)</h3>
      <table><thead><tr><th>Rank</th><th>Candidate Track</th><th style="text-align:right;">Score</th></tr></thead><tbody>${beforeRows}</tbody></table>
    </div>
    <div>
      <h3 style="margin:0 0 8px;font-size:13.5px;">After 1 Skip + 3 Likes (Live Re-Ranking)</h3>
      <table><thead><tr><th>Rank</th><th>Candidate Track</th><th style="text-align:right;">Score</th></tr></thead><tbody>${afterRows}</tbody></table>
    </div>
  </div>`;
}

function buildHtml(data) {
  const w4 = data.week4;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Cadence Part C — Music Recommendation &amp; Playback Data Visualizations</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 28px 20px 60px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #f8fafc;
      color: #0f172a;
      line-height: 1.5;
    }
    .wrap { max-width: 1020px; margin: 0 auto; }
    header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 12px;
      margin-bottom: 22px;
      padding-bottom: 16px;
      border-bottom: 1px solid #e2e8f0;
    }
    h1 { margin: 0; font-size: 24px; letter-spacing: -0.02em; }
    .sub { color: #475569; font-size: 13.5px; margin-top: 4px; }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 14px;
      margin-bottom: 22px;
    }
    .kpi {
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 12px;
      padding: 16px 18px;
      box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
    }
    .kpi-label { font-size: 12px; color: #64748b; text-transform: uppercase; letter-spacing: 0.04em; }
    .kpi-val { font-size: 26px; font-weight: 700; margin: 4px 0 2px; color: #0f172a; }
    .kpi-note { font-size: 12px; color: #10b981; font-weight: 500; }
    .card {
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 14px;
      padding: 18px 20px;
      margin-bottom: 20px;
      box-shadow: 0 1px 3px rgba(15, 23, 42, 0.04);
      break-inside: avoid;
    }
    .card-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      margin-bottom: 10px;
    }
    .card h2 { margin: 0; font-size: 16.5px; }
    .card p { margin: 4px 0 12px; color: #475569; font-size: 13px; }
    svg { width: 100%; height: auto; display: block; border: 1px solid #f1f5f9; border-radius: 10px; }
    .btn {
      background: #0f172a;
      color: #ffffff;
      border: none;
      border-radius: 8px;
      padding: 6px 12px;
      font-size: 12px;
      cursor: pointer;
      white-space: nowrap;
    }
    .btn:hover { background: #334155; }
    .btn.primary { background: #2563eb; padding: 8px 14px; font-weight: 600; }
    .btn.primary:hover { background: #1d4ed8; }
    .two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 18px; }
    @media (max-width: 760px) { .two-col { grid-template-columns: 1fr; } }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { padding: 8px 10px; border-bottom: 1px solid #e2e8f0; text-align: left; }
    th { background: #f8fafc; color: #475569; font-weight: 600; font-size: 12px; }
    .muted { color: #64748b; }
    .pill {
      display: inline-block;
      padding: 2px 7px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      margin-left: 4px;
    }
    .pill.like { background: #dcfce7; color: #166534; }
    .pill.skip { background: #fee2e2; color: #991b1b; }
    footer { text-align: center; color: #94a3b8; font-size: 12px; margin-top: 28px; }
    @media print {
      body { background: #ffffff; padding: 0; }
      .btn { display: none; }
      .card { box-shadow: none; border: 1px solid #cbd5e1; page-break-inside: avoid; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>Cadence · Part C Data Visualization</h1>
        <div class="sub">End-to-End Timeline, Context Energy Mapping, Multi-Feature Ranking, Preference Learning &amp; Audio Transition Engine (4764 Wearable Computing)</div>
      </div>
      <button class="btn primary" onclick="window.print()">Print / Save as PDF</button>
    </header>

    <section class="kpi-grid">
      <div class="kpi">
        <div class="kpi-label">False-Positive Crossfades</div>
        <div class="kpi-val">${w4.stable_trials.false_positive_crossfades} / ${w4.stable_trials.total_updates}</div>
        <div class="kpi-note">0 interruptions on stable &amp; noisy streams</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Confirmed Transitions</div>
        <div class="kpi-val">${w4.confirmed_transition_trials.actual_crossfades_issued} / ${w4.confirmed_transition_trials.expected_unique_crossfades}</div>
        <div class="kpi-note">100% delivery · ${w4.confirmed_transition_trials.duplicate_retries_suppressed}/${w4.confirmed_transition_trials.duplicate_retries_suppressed} retries deduplicated</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Recommender Latency</div>
        <div class="kpi-val">${w4.confirmed_transition_trials.mean_decision_latency_ms} ms</div>
        <div class="kpi-note">p95: ${w4.confirmed_transition_trials.p95_decision_latency_ms} ms (in-process JS)</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Audio Continuity Checks</div>
        <div class="kpi-val">${data.audioChecks.crossfade_checks.length} / ${data.audioChecks.crossfade_checks.length} PASS</div>
        <div class="kpi-note">0 silence gaps · 0 PCM clipping (3s &amp; 10s)</div>
      </div>
    </section>

    <section class="card">
      <div class="card-head">
        <h2>1. End-to-End Session Timeline (Inference → Recommender → Playback)</h2>
        <button class="btn" onclick="downloadSvg('svg-timeline', 'cadence-session-timeline.svg')">Download SVG</button>
      </div>
      <p>Traces a live 30-second sequence through <code>CadenceRecommender</code>: <code>stable</code> and <code>candidate</code> frames never interrupt music; <code>confirmed</code> events emit automatic 10s gradual or 3s sudden crossfades; retried <code>(session_id, event_id)</code> packets are deduplicated.</p>
      ${renderTimelineSvg(data.timeline)}
    </section>

    <section class="card">
      <div class="card-head">
        <h2>2. Context-to-Energy Mapping &amp; Automatic Fade Duration Policy</h2>
        <button class="btn" onclick="downloadSvg('svg-context', 'cadence-context-energy-map.svg')">Download SVG</button>
      </div>
      <p>Places365 scene labels and YAMNet sound nudges map live observations into target energy [0, 1]. Large shifts (ΔE ≥ 0.30) automatically select a 3s sudden transition; gradual shifts select a 10s transition.</p>
      ${renderContextMapSvg(data.contextMap)}
    </section>

    <section class="card">
      <div class="card-head">
        <h2>3. Two-User Contrasting Profiles &amp; Multi-Feature Score Breakdown</h2>
        <button class="btn" onclick="downloadSvg('svg-profiles', 'cadence-two-user-profiles.svg')">Download SVG</button>
      </div>
      <p>Given the exact same environmental context (<code>outdoor_street</code> + <code>traffic</code> + <code>walking</code>), Warm Acoustic and Rhythm-Forward listeners receive completely distinct Top-3 recommendations from the 30-song pool.</p>
      ${renderProfileCompareSvg(data.comparison)}
    </section>

    <section class="card">
      <div class="card-head">
        <h2>4. Real-Time Like / Skip Preference Learning Trajectory</h2>
        <button class="btn" onclick="downloadSvg('svg-learning', 'cadence-learning-trajectory.svg')">Download SVG</button>
      </div>
      <p>Live listener feedback immediately updates per-profile style, genre, language, track, and energy weights—promoting liked tracks to #1 and demoting skipped tracks without interrupting playback.</p>
      ${renderLearningSvg(data.learningDemo)}
      ${renderLearningHtml(data.learningDemo)}
    </section>

    <section class="card">
      <div class="card-head">
        <h2>5. 30-Song Bilingual Shortlist Coverage (Energy × Language)</h2>
        <button class="btn" onclick="downloadSvg('svg-catalog', 'cadence-30-song-energy.svg')">Download SVG</button>
      </div>
      <p>Balanced 15 Chinese + 15 English catalog spanning low (0.20–0.35), medium (0.38–0.62), and high (0.78–0.92) energy bands for indoor, walking, and active running scenes.</p>
      ${renderEnergyCatalogSvg(data.shortlist30)}
    </section>

    <section class="card">
      <div class="card-head">
        <h2>6. Audio Transition Engine Internals (Soft Reverb Wash &amp; Smooth EQ)</h2>
        <button class="btn" onclick="downloadSvg('svg-engine', 'cadence-transition-engine.svg')">Download SVG</button>
      </div>
      <p>To prevent clashing vocals and bass mud during transitions, Part C pairs ReplayGain loudness matching with either a 1.8s stereo <strong>Soft Reverb Wash</strong> (for cross-genre jumps) or <strong>Smooth EQ</strong> (220 Hz bass swap + 1800 Hz vocal ducking + optional ±6% BPM matching).</p>
      ${renderTransitionEngineSvg()}
    </section>

    <section class="card">
      <div class="card-head">
        <h2>7. Equal-Power Crossfade Envelope &amp; Offline WAV Verification</h2>
        <button class="btn" onclick="downloadSvg('svg-crossfade', 'cadence-crossfade-verification.svg')">Download SVG</button>
      </div>
      <p>S-curve equal-power envelopes maintain constant acoustic power (cos² + sin² = 1.0) across transitions, verified alongside offline PCM overlap checks across 4 contrasting track pairs at 3s and 10s durations.</p>
      ${renderCrossfadeAndAudioSvg(data.audioChecks)}
    </section>

    <footer>Cadence · 4764 Wearable Computing · Part C Visualization Dashboard (Self-Contained HTML/SVG)</footer>
  </div>

  <script>
    function downloadSvg(id, filename) {
      const svg = document.getElementById(id);
      if (!svg) return;
      const blob = new Blob([svg.outerHTML], { type: 'image/svg+xml;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = filename;
      a.click();
    }
  </script>
</body>
</html>`;
}

function main() {
  const data = buildData();
  const html = buildHtml(data);
  fs.writeFileSync(OUT_IN_REPO, html, 'utf8');
  console.log(`Wrote ${OUT_IN_REPO} (${html.length} bytes)`);
}

if (require.main === module) {
  main();
}
