'use strict';

// Cadence Browser Playback & Recommendation Lab Controller (Thomas).
// Executes crossfade_command.schema.json payloads with (session_id, event_id) deduplication,
// exposes the multi-feature Recommendation System + Like/Skip real-time learning UI,
// supports dual-catalog switching (playable_10 <-> shortlist_30), and runs in both
// Standalone Offline Mode and Live HTTP+SSE Mode.

const $ = id => document.getElementById(id);

let ctx = null;
let master = null;
let reverbBuffer = null;
let recorder = null;
let recordDestination = null;
let current = null;
let fading = false;
let loading = false;
let paused = false;
let changingPause = false;
let currentTrackFeedback = { trackId: null, action: null };
let sessionToken = 0;
let liveMode = false;
let eventSource = null;

const buffers = new Map();
const cuePoints = new Map();
const trackGains = new Map();
const trackBpms = new Map();
const trackWaveforms = new Map();
const localBlobUrls = new Map();
let renderedWaveformTrackId = null;
const logs = [];
const seenCommands = new Set();
const activeSources = new Set();

const recommender = new CadenceRecommenderModule.CadenceRecommender({
  catalog: DEMO.catalog,
  shortlistCatalog: DEMO.shortlist_30 || DEMO.catalog,
  fullCatalog: DEMO.shortlist_180 || DEMO.shortlist_30 || DEMO.catalog,
  profiles: DEMO.profiles,
  contextMap: DEMO.context_map,
  initialProfile: ($('profile') && $('profile').value) || 'atmospheric',
  fadeMode: ($('fade') && $('fade').value) || 'auto',
  catalogMode: ($('catalog-mode') && $('catalog-mode').value) || 'playable_10'
});

function setStatus(text) {
  if ($('status')) $('status').textContent = text;
}

function recordLog(entry) {
  const full = {
    timestamp_utc: new Date().toISOString(),
    component: 'playback',
    ...entry
  };
  logs.push(full);
  if ($('logs')) $('logs').textContent = logs.map(x => JSON.stringify(x)).join('\n');
  if (liveMode && typeof fetch === 'function') {
    fetch('/playback-ack', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(full)
    }).catch(() => {});
  }
  return full;
}

function downloadBlob(blob, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.textContent = 'Download ' + filename;
  a.style.display = 'block';
  $('downloads').append(a);
  a.click();
}

function findTrack(trackId) {
  return recommender.catalog.find(t => t.id === trackId) || null;
}

function hasPlayableAudio(track) {
  return Boolean(
    track &&
    track.playable !== false &&
    (DEMO.audio[track.id] || localBlobUrls.has(track.id) || track.file)
  );
}

function formatDeltas(obj) {
  const entries = Object.entries(obj || {}).filter(([, v]) => Math.abs(v) > 0.0001);
  if (!entries.length) return 'none yet';
  return entries.map(([k, v]) => `${k}: ${v > 0 ? '+' : ''}${v.toFixed(2)}`).join(', ');
}

function renderLearningPanel(state) {
  if (!$('learned-summary')) return;
  const l = state.learned || {};
  $('learned-summary').textContent =
    `Likes: ${l.likes || 0} | Skips: ${l.skips || 0} | Energy bias: ${(l.energyBias || 0) >= 0 ? '+' : ''}${(l.energyBias || 0).toFixed(3)} | ` +
    `Style: [${formatDeltas(l.styleDeltas)}] | Language: [${formatDeltas(l.languageDeltas)}] | Genre: [${formatDeltas(l.genreDeltas)}]`;
}

function renderQueue(state) {
  const queueList = state.provisional_queue || [];
  if ($('queue')) {
    $('queue').replaceChildren();
    for (const t of queueList.slice(0, 5)) {
      const li = document.createElement('li');
      const artistPart = t.artist ? ` — ${t.artist}` : '';
      const langPart = t.language ? ` [${t.language.toUpperCase()}]` : '';
      const localBadge = t.playable && t.file && String(t.file).includes('local_audio') ? ' [MP3 Ready]' : '';
      const genrePart = Array.isArray(t.genres) && t.genres.length ? t.genres.join('/') : t.style;
      const b = t.score_breakdown || {};
      const titleLine = document.createElement('div');
      titleLine.className = 'q-title';
      titleLine.textContent = t.title || t.id;

      const artistLine = document.createElement('div');
      artistLine.className = 'q-artist';
      artistLine.textContent = t.artist || '';

      const playNowBtn = document.createElement('button');
      playNowBtn.textContent = 'Play';
      playNowBtn.className = 'mini';
      playNowBtn.onclick = safe(() => triggerNextTrack(t.id));

      const likeBtn = document.createElement('button');
      likeBtn.textContent = 'Like';
      likeBtn.className = 'mini secondary';
      likeBtn.onclick = safe(() => sendFeedback(t.id, 'like'));

      const skipBtn = document.createElement('button');
      skipBtn.textContent = 'Skip';
      skipBtn.className = 'mini secondary';
      skipBtn.onclick = safe(() => sendFeedback(t.id, 'skip'));

      if (t.artwork && typeof document !== 'undefined' && typeof document.createElement === 'function') {
        const row = document.createElement('div');
        row.className = 'q-row';
        const img = document.createElement('img');
        img.className = 'q-thumb';
        img.src = t.artwork.startsWith('/') ? t.artwork : '/' + t.artwork;
        img.alt = t.title || '';
        img.loading = 'lazy';
        const body = document.createElement('div');
        body.className = 'q-body';
        body.append(titleLine);
        if (t.artist) body.append(artistLine);
        body.append(playNowBtn);
        body.append(likeBtn);
        body.append(skipBtn);
        row.append(img);
        row.append(body);
        li.append(row);
      } else {
        li.append(titleLine);
        if (t.artist) li.append(artistLine);
        li.append(playNowBtn);
        li.append(likeBtn);
        li.append(skipBtn);
      }
      $('queue').append(li);
    }
  }
  if ($('queue-rev')) {
    $('queue-rev').textContent = `Revision #${state.queue_revision} · Catalog: ${state.catalog_mode} (${state.catalog_size} tracks)`;
  }
  renderLearningPanel(state);
}

function renderComparison(comp) {
  if (!$('compare-output') || !comp || !comp.profiles) return;
  const lines = [`Target energy: ${comp.target_energy} | Catalog: ${comp.catalog_mode}`];
  for (const [pid, info] of Object.entries(comp.profiles)) {
    const items = (info.top_3 || []).map((t, i) =>
      `#${i + 1} ${t.title}${t.artist ? ' (' + t.artist + ')' : ''} [${t.total_score.toFixed(3)}]`
    ).join('  |  ');
    lines.push(`${info.profile_name} (${pid}): ${items}`);
  }
  $('compare-output').textContent = lines.join('\n');
}

const FRIENDLY_SCENES = {
  quiet_indoor: 'Quiet Indoor',
  outdoor_park: 'Park',
  campus: 'Campus',
  outdoor_street: 'Street',
  gym: 'Gym'
};

function updateOverlay(state, context) {
  if (!$('ov-profile')) return;
  const prof = DEMO.profiles[state.profile];
  const profName = prof ? prof.name : state.profile;
  $('ov-profile').textContent = prof ? `${prof.name} (${state.profile})` : state.profile;
  if ($('ov-profile-mini')) $('ov-profile-mini').textContent = profName;
  const activeTrack = current ? current.track : findTrack(state.current_track_id);
  $('ov-track').textContent = activeTrack
    ? `${activeTrack.title}${activeTrack.artist ? ' — ' + activeTrack.artist : ''} (${activeTrack.id})`
    : 'Stopped';
  if ($('dev-track-params')) {
    $('dev-track-params').textContent = activeTrack
      ? `${activeTrack.id} · ${activeTrack.bpm || '—'} BPM · E=${activeTrack.energy ?? '—'} · ${activeTrack.style || '—'} (${activeTrack.energy_band || '—'})`
      : '—';
  }
  if ($('dev-fade-badge')) {
    $('dev-fade-badge').textContent = `Fade: ${state.fade_mode || 'adaptive'}`;
  }
  if ($('dev-ctx-sub')) {
    $('dev-ctx-sub').textContent = `Profile: ${profName} · Target E=${Number(state.target_energy ?? 0.5).toFixed(2)}`;
  }
  if (context) {
    $('ov-session').textContent = `${context.session_id} · sample ${context.sample_id} @ ${context.observed_at_ms} ms`;
    const sceneLabel = context.scene ? `${context.scene.label} (${context.scene.score})` : 'null (unavailable)';
    $('ov-context').textContent = `Scene: ${sceneLabel} | Activity: ${context.activity} | Change: ${context.change.state}`;
    if ($('dev-ctx-params')) {
      $('dev-ctx-params').textContent = `Scene: ${sceneLabel} · ${context.change.state}`;
    }
    if ($('ov-context-mini')) {
      const rawScene = context.scene && context.scene.label;
      $('ov-context-mini').textContent = (rawScene && FRIENDLY_SCENES[rawScene]) || rawScene || 'Ready';
    }
  } else if ($('dev-ctx-params')) {
    $('dev-ctx-params').textContent = `Target E=${Number(state.target_energy ?? 0.5).toFixed(2)} (idle)`;
  }
}

async function initAudio() {
  if (paused || changingPause) throw new Error('Resume playback first.');
  if (!ctx) {
    ctx = new AudioContext();
    master = ctx.createGain();
    master.gain.value = Number($('volume').value);
    master.connect(ctx.destination);
    recordDestination = ctx.createMediaStreamDestination();
    master.connect(recordDestination);
    ctx.onstatechange = () => recordLog({ action: 'audio_state', state: ctx.state });
  }
  await ctx.resume();
  if (ctx.state !== 'running') {
    throw new Error('The audio device is not running. Click Start playback again.');
  }
}

function formatCueTime(seconds) {
  const s = Math.max(0, Math.round(seconds || 0));
  const mins = Math.floor(s / 60);
  const secs = String(s % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

function estimateTrackBpm(channel, sampleRate) {
  // Lightweight onset-envelope autocorrelation over up to 30s from the middle of the track
  const hop = Math.max(1, Math.floor(sampleRate / 50)); // 50 Hz envelope (20 ms frames)
  const totalFrames = Math.floor(channel.length / hop);
  if (totalFrames < 400) return null; // < 8 seconds
  const startFrame = Math.floor(totalFrames * 0.2);
  const frameCount = Math.min(1500, totalFrames - startFrame); // up to 30 seconds
  const flux = new Float32Array(frameCount);
  let prevEnergy = 0;

  for (let f = 0; f < frameCount; f += 1) {
    const base = (startFrame + f) * hop;
    let sum = 0;
    const step = 4;
    for (let i = 0; i < hop; i += step) {
      const v = channel[base + i] || 0;
      sum += v * v;
    }
    const energy = Math.sqrt(sum / (hop / step));
    flux[f] = Math.max(0, energy - prevEnergy);
    prevEnergy = energy;
  }

  // Search lags corresponding to 75..165 BPM at 50 Hz
  let bestBpm = null;
  let bestCorr = 0;
  for (let bpm = 75; bpm <= 165; bpm += 1) {
    const lag = Math.round((50 * 60) / bpm);
    let corr = 0;
    for (let i = 0; i < frameCount - lag; i += 1) {
      corr += flux[i] * flux[i + lag];
    }
    if (corr > bestCorr) {
      bestCorr = corr;
      bestBpm = bpm;
    }
  }
  return bestCorr > 0 ? bestBpm : null;
}

function computeTempoMatchRatio(fromBpm, toBpm) {
  if (!fromBpm || !toBpm) return 1.0;
  const candidates = [toBpm, toBpm * 2, toBpm / 2];
  let bestRatio = 1.0;
  let bestDiff = Infinity;
  for (const cand of candidates) {
    const r = fromBpm / cand;
    const diff = Math.abs(r - 1.0);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestRatio = r;
    }
  }
  return bestDiff <= 0.06 ? bestRatio : 1.0;
}

function getSoftReverbBuffer() {
  if (reverbBuffer || !ctx || typeof ctx.createBuffer !== 'function') return reverbBuffer;
  // Synthesize a smooth, warm 1.8s stereo reverb impulse response (no metallic echo repeats)
  const sr = ctx.sampleRate || 44100;
  const length = Math.floor(sr * 1.8);
  const buf = ctx.createBuffer(2, length, sr);
  for (let ch = 0; ch < 2; ch += 1) {
    const data = buf.getChannelData(ch);
    let lp = 0;
    for (let i = 0; i < length; i += 1) {
      const t = i / length;
      const decay = Math.pow(1 - t, 3.2);
      const white = Math.random() * 2 - 1;
      lp = lp * 0.72 + white * 0.28; // gentle low-pass warmth
      data[i] = lp * decay * 0.55;
    }
  }
  reverbBuffer = buf;
  return reverbBuffer;
}

function selectTransitionStyle(oldTrack, newTrack, fadeMs, fromBpm, toBpm) {
  const chosen = ($('transition-style') && $('transition-style').value) || 'auto';
  if (chosen !== 'auto') return chosen;
  const energyDelta = Math.abs((newTrack.energy || 0.5) - (oldTrack.energy || 0.5));
  const styleChanged = oldTrack.style && newTrack.style && oldTrack.style !== newTrack.style;
  const tempoRatio = computeTempoMatchRatio(fromBpm, toBpm);
  if (!styleChanged && energyDelta < 0.20 && Math.abs(tempoRatio - 1.0) <= 0.05 && fromBpm && toBpm) {
    return 'beat_match';
  }
  return 'warm_dip';
}

function analyzeTrackAudio(track, decoded) {
  const duration = Number(decoded && decoded.duration) || 0;
  if (!decoded || typeof decoded.getChannelData !== 'function' || duration < 10) {
    return {
      cues: track && track.cue_points
        ? {
            intro: Number(track.cue_points.intro || 0),
            groove: Number(track.cue_points.groove || 0),
            peak: Number(track.cue_points.peak || 0)
          }
        : { intro: 0, groove: 0, peak: 0 },
      normGain: 1.0
    };
  }
  const channel = decoded.getChannelData(0);
  const sampleRate = decoded.sampleRate || 44100;
  const totalSec = Math.floor(duration);
  const rms = new Float32Array(totalSec);
  let maxRms = 0;

  for (let sec = 0; sec < totalSec; sec += 1) {
    const start = sec * sampleRate;
    const end = Math.min(channel.length, start + sampleRate);
    let sumSq = 0;
    const step = 4; // downsample by 4x for fast UI-thread analysis
    let count = 0;
    for (let i = start; i < end; i += step) {
      const v = channel[i];
      sumSq += v * v;
      count += 1;
    }
    const val = count > 0 ? Math.sqrt(sumSq / count) : 0;
    rms[sec] = val;
    if (val > maxRms) maxRms = val;
  }
  if (maxRms <= 1e-6) {
    return { cues: { intro: 0, groove: 0, peak: 0 }, normGain: 1.0 };
  }

  // Loudness matching (ReplayGain-style): align 75th-percentile RMS to 0.16
  const activeRms = Array.from(rms).filter(v => v > maxRms * 0.1).sort((a, b) => a - b);
  const refRms = activeRms.length ? activeRms[Math.floor(activeRms.length * 0.75)] : maxRms * 0.5;
  const normGain = Math.max(0.55, Math.min(1.55, 0.16 / Math.max(refRms, 0.02)));

  if (track && track.cue_points) {
    return {
      cues: {
        intro: Number(track.cue_points.intro || 0),
        groove: Number(track.cue_points.groove || 0),
        peak: Number(track.cue_points.peak || 0)
      },
      normGain
    };
  }
  if (duration < 40) {
    return { cues: { intro: 0, groove: 0, peak: 0 }, normGain };
  }

  const safeEnd = Math.max(10, totalSec - 25);

  // Helper: find the quietest local dip just before a target second (phrase boundary pre-roll)
  function snapToPhraseEdge(targetSec, lookback = 5) {
    const lo = Math.max(0, targetSec - lookback);
    let best = lo;
    let lowest = rms[lo];
    for (let s = lo; s <= targetSec; s += 1) {
      if (rms[s] < lowest) {
        lowest = rms[s];
        best = s;
      }
    }
    return best;
  }

  // 1. intro: skip leading silence / quiet MV spoken intros (up to 75s) and honor explicit track.cue_points.intro
  let intro = 0;
  const silenceFloor = maxRms * 0.16;
  const introScanMax = Math.min(75, safeEnd - 2);
  for (let s = 0; s < introScanMax; s += 1) {
    const sustained = (rms[s] + rms[s + 1]) / 2;
    if (sustained >= silenceFloor) {
      intro = Math.max(0, s - 1);
      break;
    }
  }
  const explicitIntro = Number(track && track.cue_points && track.cue_points.intro);
  if (Number.isFinite(explicitIntro) && explicitIntro > 0 && explicitIntro < safeEnd) {
    intro = explicitIntro;
  }

  // 2. groove: phrase edge right before the song settles into its main rhythm (60th percentile)
  const sorted = Array.from(rms.slice(0, safeEnd)).sort((a, b) => a - b);
  const grooveThreshold = sorted[Math.floor(sorted.length * 0.6)] || (maxRms * 0.5);
  let groove = intro;
  const grooveLimit = Math.min(safeEnd - 3, Math.floor(totalSec * 0.45));
  for (let s = intro; s < grooveLimit; s += 1) {
    const avg3 = (rms[s] + rms[s + 1] + rms[s + 2]) / 3;
    if (avg3 >= grooveThreshold) {
      groove = snapToPhraseEdge(s, 4);
      break;
    }
  }

  // 3. peak: find the strongest energy rise into a chorus/hook and enter on its pre-roll phrase edge
  const win = 12;
  const peakStartMin = Math.min(12, Math.max(0, safeEnd - win - 1));
  const peakStartMax = Math.max(peakStartMin + 1, Math.min(safeEnd - win, Math.floor(totalSec * 0.65)));
  let bestPeak = groove;
  let bestScore = -1;
  for (let s = peakStartMin; s < peakStartMax; s += 1) {
    let afterSum = 0;
    for (let k = 0; k < win; k += 1) afterSum += rms[s + k];
    const afterAvg = afterSum / win;
    let beforeSum = 0;
    const preWin = Math.min(4, s);
    for (let k = 1; k <= preWin; k += 1) beforeSum += rms[s - k];
    const beforeAvg = preWin > 0 ? beforeSum / preWin : afterAvg;
    // Favor high sustained energy with a natural build-up rise right before it
    const riseBonus = Math.max(0, afterAvg - beforeAvg) * 0.45;
    const score = afterAvg + riseBonus;
    if (score > bestScore) {
      bestScore = score;
      bestPeak = s;
    }
  }
  const peak = snapToPhraseEdge(bestPeak, 4);
  const estimatedBpm = Number(track && track.bpm) || estimateTrackBpm(channel, sampleRate);
  return { cues: { intro, groove, peak }, normGain, estimatedBpm };
}

function selectEntryCue(track, options = {}) {
  const modeSetting = ($('entry-cue') && $('entry-cue').value) || 'auto';
  if (modeSetting === 'start') {
    return { mode: 'start', offset: 0 };
  }
  const cues = cuePoints.get(track.id) || { intro: 0, groove: 0, peak: 0 };
  if (modeSetting === 'intro') return { mode: 'intro', offset: cues.intro };
  if (modeSetting === 'peak') return { mode: 'peak', offset: cues.peak };
  if (modeSetting === 'groove') return { mode: 'groove', offset: cues.groove };

  const targetEnergy = Number(options.targetEnergy ?? 0.5);
  const fadeMs = Number(options.fadeMs ?? 10000);
  if (options.isInitial) {
    if (targetEnergy >= 0.72) return { mode: 'peak', offset: cues.peak };
    if (targetEnergy >= 0.45) return { mode: 'groove', offset: cues.groove };
    return { mode: 'intro', offset: cues.intro };
  }
  // Sudden transitions or high-energy targets jump straight into peak/chorus
  if (fadeMs <= 4000 || targetEnergy >= 0.72) {
    return { mode: 'peak', offset: cues.peak };
  }
  if (targetEnergy >= 0.45) {
    return { mode: 'groove', offset: cues.groove };
  }
  return { mode: 'intro', offset: cues.intro };
}

async function loadTrackBuffer(track) {
  if (buffers.has(track.id)) return buffers.get(track.id);
  let arrayBuffer;
  if (localBlobUrls.has(track.id)) {
    const resp = await fetch(localBlobUrls.get(track.id));
    arrayBuffer = await resp.arrayBuffer();
  } else if (DEMO.audio[track.id]) {
    const raw = Uint8Array.from(atob(DEMO.audio[track.id]), c => c.charCodeAt(0));
    arrayBuffer = raw.buffer;
  } else if (track.file) {
    const resp = await fetch(track.file);
    arrayBuffer = await resp.arrayBuffer();
  } else {
    throw new Error(`Track ${track.id} is metadata-only (no local audio file bound).`);
  }
  const decoded = await ctx.decodeAudioData(arrayBuffer);
  buffers.set(track.id, decoded);
  const analysis = analyzeTrackAudio(track, decoded);
  cuePoints.set(track.id, analysis.cues);
  trackGains.set(track.id, analysis.normGain);
  if (analysis.estimatedBpm) trackBpms.set(track.id, analysis.estimatedBpm);
  recordLog({
    action: 'decoded',
    to_track_id: track.id,
    duration_seconds: decoded.duration,
    cue_points: analysis.cues,
    norm_gain: Number(analysis.normGain.toFixed(3)),
    estimated_bpm: analysis.estimatedBpm || null
  });
  return decoded;
}

function preloadTopCandidate(queue) {
  if (!ctx || !Array.isArray(queue) || queue.length === 0) return;
  const top = queue[0];
  if (top && !buffers.has(top.id) && hasPlayableAudio(top)) {
    loadTrackBuffer(top).catch(() => {});
  }
}

function smoothEqualPowerCurves(points = 1025) {
  // S-curve eased equal-power curves: zero slope at start/end removes abrupt fade edges
  const outgoing = new Float32Array(points);
  const incoming = new Float32Array(points);
  for (let i = 0; i < points; i += 1) {
    const t = i / (points - 1);
    const eased = t * t * (3 - 2 * t);
    outgoing[i] = Math.cos((Math.PI * eased) / 2);
    incoming[i] = Math.sin((Math.PI * eased) / 2);
  }
  return { outgoing, incoming };
}

function createLoopedSource(track, startAt, initialGain, offsetSeconds = 0) {
  const source = ctx.createBufferSource();
  const trimGain = ctx.createGain();
  const gain = ctx.createGain();
  const buf = buffers.get(track.id);
  source.buffer = buf;
  source.loop = true;

  const norm = trackGains.get(track.id) || 1.0;
  trimGain.gain.setValueAtTime(norm, startAt);
  gain.gain.setValueAtTime(initialGain, startAt);

  // Optional DJ-style EQ filters (low-shelf bass swap + mid vocal duck + gentle high-frequency sweep)
  let lowShelf = null;
  let vocalEq = null;
  let lowPass = null;
  if (typeof ctx.createBiquadFilter === 'function') {
    lowShelf = ctx.createBiquadFilter();
    lowShelf.type = 'lowshelf';
    lowShelf.frequency.setValueAtTime(220, startAt);
    lowShelf.gain.setValueAtTime(0, startAt);

    vocalEq = ctx.createBiquadFilter();
    vocalEq.type = 'peaking';
    vocalEq.frequency.setValueAtTime(1800, startAt);
    vocalEq.Q.setValueAtTime(1.1, startAt);
    vocalEq.gain.setValueAtTime(0, startAt);

    lowPass = ctx.createBiquadFilter();
    lowPass.type = 'lowpass';
    lowPass.frequency.setValueAtTime(20000, startAt);
    lowPass.Q.setValueAtTime(0.7, startAt);

    source.connect(lowShelf);
    lowShelf.connect(vocalEq);
    vocalEq.connect(lowPass);
    lowPass.connect(trimGain);
  } else {
    source.connect(trimGain);
  }
  trimGain.connect(gain);
  gain.connect(master);

  activeSources.add(source);
  source.onended = () => {
    activeSources.delete(source);
    source.disconnect();
    if (lowShelf) lowShelf.disconnect();
    if (vocalEq) vocalEq.disconnect();
    if (lowPass) lowPass.disconnect();
    trimGain.disconnect();
    gain.disconnect();
  };
  const maxOffset = buf && buf.duration ? Math.max(0, buf.duration - 5) : 0;
  const safeOffset = Math.max(0, Math.min(offsetSeconds || 0, maxOffset));
  if (safeOffset > 0) {
    source.start(startAt, safeOffset);
  } else {
    source.start(startAt);
  }
  return {
    source,
    gain,
    trimGain,
    lowShelf,
    vocalEq,
    lowPass,
    track,
    entryOffset: safeOffset,
    startedAt: startAt,
    duration: (buf && buf.duration) || track.duration_seconds || 0
  };
}

function updateHeroVisuals(track, isPlaying) {
  const art = $('hero-artwork');
  const artImg = $('hero-art-img');
  if (art && art.classList) {
    art.classList.toggle('is-playing', Boolean(isPlaying));
    art.classList.remove('mood-calm', 'mood-warm', 'mood-groove', 'mood-peak');
    if (track) {
      const e = Number(track.energy || 0.5);
      if (e < 0.38) art.classList.add('mood-calm');
      else if (e >= 0.72) art.classList.add('mood-peak');
      else if (track.style === 'electronic') art.classList.add('mood-groove');
      else art.classList.add('mood-warm');
    } else {
      art.classList.add('mood-warm');
    }
    if ($('now-title')) $('now-title').textContent = track ? track.title : 'Ready to Play';
    if ($('now-artist')) $('now-artist').textContent = track ? (track.artist || 'Cadence') : 'Tap Play to begin';
    const artUrl = track && track.artwork ? (track.artwork.startsWith('/') ? track.artwork : '/' + track.artwork) : '';
    if (artImg) {
      if (artUrl) {
        if (artImg.getAttribute && artImg.getAttribute('src') !== artUrl) {
          artImg.src = artUrl;
        }
        art.classList.add('has-art');
      } else {
        art.classList.remove('has-art');
      }
    }
  }
  syncFeedbackButtons(track ? track.id : null, !isPlaying || !track);
}

function syncFeedbackButtons(trackId, forceClear = false) {
  if (forceClear || (trackId && currentTrackFeedback.trackId && currentTrackFeedback.trackId !== trackId)) {
    currentTrackFeedback = { trackId: trackId || null, action: null };
  }
  const likeBtn = $('like-current');
  const skipBtn = $('skip-current');
  const activeAction = (!forceClear && currentTrackFeedback.trackId === trackId) ? currentTrackFeedback.action : null;
  if (likeBtn && likeBtn.classList) {
    likeBtn.classList.toggle('liked', activeAction === 'like');
    if (likeBtn.setAttribute) likeBtn.setAttribute('aria-pressed', String(activeAction === 'like'));
  }
  if (skipBtn && skipBtn.classList) {
    skipBtn.classList.toggle('disliked', activeAction === 'skip');
    if (skipBtn.setAttribute) skipBtn.setAttribute('aria-pressed', String(activeAction === 'skip'));
  }
}

function setCrossfadeVisual(active, remainingSec, totalSec) {
  const trackEl = $('prog-track');
  const pillEl = $('fade-pill');
  const fillEl = $('fade-pill-fill');
  if (trackEl && trackEl.classList) {
    trackEl.classList.toggle('is-fading', Boolean(active));
  }
  if (pillEl && pillEl.classList) {
    pillEl.classList.toggle('active', Boolean(active));
    let pct = 0;
    if (active && typeof remainingSec === 'number' && typeof totalSec === 'number' && totalSec > 0) {
      pct = Math.max(0, Math.min(100, Math.round((1 - (remainingSec / totalSec)) * 100)));
    }
    if (fillEl && fillEl.style) {
      fillEl.style.width = `${pct}%`;
    }
    if (typeof pillEl.setAttribute === 'function') {
      pillEl.setAttribute('aria-valuenow', String(pct));
    }
  }
}

function renderTrackWaveform(trackId) {
  const trackEl = $('prog-track');
  if (!trackEl || typeof document.createElement !== 'function') return;
  if (renderedWaveformTrackId === trackId && trackEl.children && trackEl.children.length > 4) return;
  renderedWaveformTrackId = trackId || '__idle__';
  const raw = trackId && trackWaveforms.get(trackId);
  const bars = Array.isArray(raw) && raw.length >= 16
    ? raw
    : Array.from({ length: 64 }, (_, i) => Math.round(28 + 38 * Math.abs(Math.sin((i + 1) * 0.24))));
  if (typeof trackEl.replaceChildren === 'function') trackEl.replaceChildren();
  for (let i = 0; i < bars.length; i += 1) {
    const bar = document.createElement('span');
    bar.className = 'wf-bar';
    if (bar.style) bar.style.height = `${Math.max(12, Math.min(100, bars[i]))}%`;
    trackEl.append(bar);
  }
}

function syncPlaybackProgress() {
  syncPauseControl();
  const trackEl = $('prog-track');
  const elEl = $('prog-elapsed');
  const totEl = $('prog-total');
  if (!trackEl && !elEl && !totEl) return;
  if (!current || !ctx || !current.duration) {
    if (trackEl && (!trackEl.children || trackEl.children.length < 4)) renderTrackWaveform(null);
    if (trackEl && trackEl.children) {
      for (let i = 0; i < trackEl.children.length; i += 1) {
        if (trackEl.children[i].classList) trackEl.children[i].classList.remove('played');
      }
    }
    if (elEl) elEl.textContent = '0:00';
    if (totEl) totEl.textContent = '--:--';
    return;
  }
  renderTrackWaveform(current.track && current.track.id);
  const dur = current.duration;
  const elapsed = Math.max(0, (ctx.currentTime - (current.startedAt || 0)) + (current.entryOffset || 0));
  const pos = dur > 0 ? (elapsed % dur) : 0;
  const pct = dur > 0 ? Math.min(1, pos / dur) : 0;
  if (trackEl && trackEl.children && trackEl.children.length > 0) {
    const playedCount = Math.round(pct * trackEl.children.length);
    for (let i = 0; i < trackEl.children.length; i += 1) {
      if (trackEl.children[i].classList) {
        trackEl.children[i].classList.toggle('played', i < playedCount);
      }
    }
  }
  if (elEl) elEl.textContent = formatCueTime(pos);
  if (totEl) totEl.textContent = formatCueTime(dur);
}

if (typeof setInterval === 'function') {
  setInterval(syncPlaybackProgress, 250);
}

async function startPlayback() {
  if (changingPause) return;
  if (current) return togglePause();
  const chosenPreview = recommender.selectInitialTrack();
  if (!hasPlayableAudio(chosenPreview)) {
    $('now').textContent = `Simulated active track (metadata-only): ${chosenPreview.title}${chosenPreview.artist ? ' — ' + chosenPreview.artist : ''} (${chosenPreview.id})`;
    setStatus('Shortlist Metadata Lab active (no local audio bound for this track)');
    const state = recommender.getState();
    renderQueue(state);
    updateOverlay(state, state.last_context);
    return;
  }
  if (current || loading) return;
  const token = sessionToken;
  loading = true;
  try {
    await initAudio();
    const chosen = chosenPreview;
    setStatus(`Loading ${chosen.title}...`);
    await loadTrackBuffer(chosen);
    if (token !== sessionToken) return;
    const initState = recommender.getState();
    const cue = selectEntryCue(chosen, { targetEnergy: initState.target_energy, isInitial: true });
    current = createLoopedSource(chosen, ctx.currentTime + 0.05, 1, cue.offset);
    const cueLabel = cue.offset > 0 ? ` · cue ${cue.mode} @ ${formatCueTime(cue.offset)}` : '';
    $('now').textContent = `Now playing: ${chosen.title}${chosen.artist ? ' — ' + chosen.artist : ''} (${chosen.id})${cueLabel}`;
    setStatus('Playing');
    updateHeroVisuals(chosen, true);
    syncPlaybackProgress();
    const state = recommender.getState();
    renderQueue(state);
    updateOverlay(state, state.last_context);
    preloadTopCandidate(state.provisional_queue);
    recordLog({
      action: 'play',
      profile: state.profile,
      to_track_id: chosen.id,
      queue_revision: state.queue_revision,
      entry_mode: cue.mode,
      entry_offset_seconds: cue.offset,
      outcome: 'scheduled'
    });
  } finally {
    loading = false;
  }
}

const ICON_PAUSE_SVG = '<svg class="sf-ico" style="margin-left:0" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="3.5" y="2.6" width="3.3" height="10.8" rx="1.2"/><rect x="9.2" y="2.6" width="3.3" height="10.8" rx="1.2"/></svg>';
const ICON_PLAY_SVG = '<svg class="sf-ico" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4.2 2.4a.95.95 0 0 1 1.44-.82l8.3 4.92a.95.95 0 0 1 0 1.64l-8.3 4.92a.95.95 0 0 1-1.44-.82V2.4Z"/></svg>';

function syncPauseControl() {
  const startBtn = $('start');
  const isPlayingNow = Boolean(current && !paused);
  if (startBtn && startBtn.getAttribute) {
    const label = isPlayingNow ? 'Pause' : (paused ? 'Resume' : 'Play');
    if (startBtn.getAttribute('aria-label') !== label) {
      startBtn.setAttribute('aria-label', label);
      startBtn.title = label;
      if ('innerHTML' in startBtn) startBtn.innerHTML = isPlayingNow ? ICON_PAUSE_SVG : ICON_PLAY_SVG;
    }
  }
  const button = $('pause');
  if (!button) return;
  button.disabled = !current || loading || changingPause;
  const label = paused ? 'Resume' : 'Pause';
  if (button.getAttribute) {
    if (button.getAttribute('aria-label') !== label) {
      button.setAttribute('aria-label', label);
      button.title = label;
      if ('innerHTML' in button) button.innerHTML = paused ? ICON_PLAY_SVG : ICON_PAUSE_SVG;
    }
  } else {
    button.textContent = label;
  }
}

async function togglePause() {
  if (!current || !ctx || loading || changingPause) return;
  const token = sessionToken;
  const resume = paused;
  changingPause = true;
  syncPauseControl();
  try {
    if (resume) await ctx.resume();
    else await ctx.suspend();
    if (token !== sessionToken) return;
    paused = !resume;
    setStatus(paused ? 'Paused' : (fading ? 'Crossfade in progress' : 'Playing'));
    updateHeroVisuals(current.track, !paused);
    recordLog({ action: paused ? 'pause' : 'resume', outcome: 'completed' });
  } finally {
    changingPause = false;
    syncPauseControl();
  }
}

function stopPlayback() {
  paused = false;
  sessionToken += 1;
  for (const s of activeSources) {
    try { s.stop(); } catch {}
  }
  activeSources.clear();
  if (fading) {
    recordLog({ action: 'crossfade', outcome: 'interrupted' });
  }
  current = null;
  fading = false;
  $('now').textContent = 'Now playing: —';
  $('progress').textContent = '';
  setStatus('Stopped');
  updateHeroVisuals(null, false);
  setCrossfadeVisual(false);
  syncPlaybackProgress();
  if (recorder && recorder.state === 'recording') recorder.stop();
  recordLog({ action: 'stop', outcome: 'completed' });
  updateOverlay(recommender.getState(), recommender.getState().last_context);
}

async function executeCrossfadeCommand(command, receivedWallMs = Date.now()) {
  if (paused || changingPause) return { executed: false, reason: 'paused' };
  CadenceCore.validateCrossfadeCommand(command, recommender.catalog);
  const key = CadenceCore.eventKey(command.session_id, command.event_id);

  if (seenCommands.has(key)) {
    recordLog({
      action: 'crossfade_duplicate',
      session_id: command.session_id,
      event_id: command.event_id,
      to_track_id: command.to_track_id,
      planned_fade_ms: command.fade_ms,
      outcome: 'duplicate'
    });
    return { executed: false, reason: 'duplicate' };
  }

  let nextTrack = findTrack(command.to_track_id);
  if (!nextTrack) {
    throw new Error(`Unknown track in crossfade_command: ${command.to_track_id}`);
  }
  // Never crossfade a track into itself (can happen if server/browser initial track drifted)
  if (current && nextTrack.id === current.track.id) {
    const stateNow = recommender.getState();
    const alt = (stateNow.provisional_queue || []).find(t => t.id !== current.track.id && hasPlayableAudio(t))
      || recommender.catalog.find(t => t.id !== current.track.id && hasPlayableAudio(t));
    if (alt) {
      nextTrack = alt;
      recommender.currentTrackId = alt.id;
    }
  }

  // Metadata-only fallback when a shortlist track has no local audio file bound
  if (!hasPlayableAudio(nextTrack)) {
    seenCommands.add(key);
    $('now').textContent = `Recommended transition (metadata-only): ${nextTrack.title}${nextTrack.artist ? ' — ' + nextTrack.artist : ''} (${(command.fade_ms / 1000).toFixed(1)}s)`;
    setStatus('Shortlist recommendation transition simulated (no local audio file for target track)');
    recordLog({
      action: 'crossfade_simulated_metadata',
      session_id: command.session_id,
      event_id: command.event_id,
      profile: $('profile').value,
      to_track_id: nextTrack.id,
      planned_fade_ms: command.fade_ms,
      outcome: 'completed'
    });
    const state = recommender.getState();
    renderQueue(state);
    updateOverlay(state, state.last_context);
    return { executed: true, command, simulated: true };
  }

  if (loading || fading) {
    throw new Error('Loading or crossfading. Wait for the active transition to finish.');
  }
  if (!current) {
    throw new Error('Start playback first before triggering a crossfade.');
  }

  loading = true;
  const token = sessionToken;
  try {
    await initAudio();
    setStatus(`Preloading ${nextTrack.title}...`);
    await loadTrackBuffer(nextTrack);
    if (token !== sessionToken) return { executed: false, reason: 'stopped' };

    const durationSec = command.fade_ms / 1000;
    const oldSource = current;
    const fromBpm = trackBpms.get(oldSource.track.id) || oldSource.track.measured_bpm || oldSource.track.bpm || null;
    const toBpm = trackBpms.get(nextTrack.id) || nextTrack.measured_bpm || nextTrack.bpm || null;
    const exitMode = ($('exit-mode') && $('exit-mode').value) || 'immediate';
    let exitWaitSec = 0.1;
    if (exitMode === 'phrase' && fromBpm && oldSource.startedAt !== undefined) {
      const barSec = (60 / fromBpm) * 4;
      const elapsed = Math.max(0, ctx.currentTime - oldSource.startedAt);
      const rem = barSec - (elapsed % barSec);
      exitWaitSec = Math.min(1.2, Math.max(0.1, rem));
    }
    const startAt = ctx.currentTime + exitWaitSec;
    const endAt = startAt + durationSec;
    const currentState = recommender.getState();
    const cue = selectEntryCue(nextTrack, {
      fadeMs: command.fade_ms,
      targetEnergy: currentState.target_energy,
      isInitial: false
    });
    const transitionStyle = selectTransitionStyle(oldSource.track, nextTrack, command.fade_ms, fromBpm, toBpm);
    const tempoRatio = transitionStyle === 'beat_match' ? computeTempoMatchRatio(fromBpm, toBpm) : 1.0;

    const incomingStartAt = transitionStyle === 'warm_dip'
      ? startAt + Math.min(1.6, durationSec * 0.30)
      : (transitionStyle === 'reverb_wash' ? startAt + Math.min(1.4, durationSec * 0.25) : startAt);
    const incomingFadeDur = Math.max(1.2, endAt - incomingStartAt);
    const incoming = createLoopedSource(nextTrack, incomingStartAt, 0, cue.offset);
    const curves = smoothEqualPowerCurves();

    if (transitionStyle === 'warm_dip') {
      // Apple Music-style Warm Dip Handoff: outgoing yields cleanly before incoming lifts, preventing vocal & chord clashes
      const outDur = Math.max(1.2, durationSec * 0.74);
      oldSource.gain.gain.setValueCurveAtTime(curves.outgoing, startAt, outDur);
      if (oldSource.lowShelf && oldSource.vocalEq && oldSource.lowPass) {
        oldSource.lowShelf.gain.setValueAtTime(0, startAt);
        oldSource.lowShelf.gain.linearRampToValueAtTime(-6, startAt + outDur);
        oldSource.vocalEq.gain.setValueAtTime(0, startAt);
        oldSource.vocalEq.gain.linearRampToValueAtTime(-4, startAt + outDur);
        oldSource.lowPass.frequency.setValueAtTime(18000, startAt);
        oldSource.lowPass.frequency.exponentialRampToValueAtTime(6500, startAt + outDur);
      }

      incoming.gain.gain.setValueCurveAtTime(curves.incoming, incomingStartAt, incomingFadeDur);
      if (incoming.lowShelf && incoming.lowPass) {
        incoming.lowShelf.gain.setValueAtTime(-5, incomingStartAt);
        incoming.lowShelf.gain.linearRampToValueAtTime(0, incomingStartAt + incomingFadeDur * 0.45);
        incoming.lowPass.frequency.setValueAtTime(11000, incomingStartAt);
        incoming.lowPass.frequency.exponentialRampToValueAtTime(20000, incomingStartAt + incomingFadeDur * 0.5);
      }
    } else if (transitionStyle === 'reverb_wash' && typeof ctx.createConvolver === 'function' && getSoftReverbBuffer()) {
      // Soft Reverb Wash: outgoing track dissolves into a warm stereo reverb mist while incoming enters cleanly
      const convolver = ctx.createConvolver();
      convolver.buffer = getSoftReverbBuffer();
      const wetFilter = ctx.createBiquadFilter();
      wetFilter.type = 'lowpass';
      wetFilter.frequency.setValueAtTime(3600, startAt);
      const reverbSend = ctx.createGain();
      reverbSend.gain.setValueAtTime(0.001, startAt);
      reverbSend.gain.linearRampToValueAtTime(0.45, startAt + Math.min(0.8, durationSec * 0.25));
      reverbSend.gain.linearRampToValueAtTime(0.001, startAt + durationSec * 0.72);
      const reverbReturn = ctx.createGain();
      reverbReturn.gain.setValueAtTime(0.8, startAt);
      reverbReturn.gain.linearRampToValueAtTime(0.001, endAt + 1.4);

      oldSource.trimGain.connect(reverbSend);
      reverbSend.connect(convolver);
      convolver.connect(wetFilter);
      wetFilter.connect(reverbReturn);
      reverbReturn.connect(master);

      // Outgoing dry signal fades out smoothly in first 65% so vocals never clash
      const dryFadeDur = Math.max(0.9, durationSec * 0.65);
      oldSource.gain.gain.setValueCurveAtTime(curves.outgoing, startAt, dryFadeDur);
      if (oldSource.lowShelf && oldSource.vocalEq && oldSource.lowPass) {
        oldSource.lowShelf.gain.setValueAtTime(0, startAt);
        oldSource.lowShelf.gain.linearRampToValueAtTime(-16, startAt + dryFadeDur);
        oldSource.vocalEq.gain.setValueAtTime(0, startAt);
        oldSource.vocalEq.gain.linearRampToValueAtTime(-8, startAt + dryFadeDur);
        oldSource.lowPass.frequency.setValueAtTime(18000, startAt);
        oldSource.lowPass.frequency.exponentialRampToValueAtTime(3400, startAt + dryFadeDur);
      }

      // Incoming enters warmly without muddy bass clash
      incoming.gain.gain.setValueCurveAtTime(curves.incoming, incomingStartAt, incomingFadeDur);
      if (incoming.lowShelf && incoming.lowPass) {
        incoming.lowShelf.gain.setValueAtTime(-8, incomingStartAt);
        incoming.lowShelf.gain.linearRampToValueAtTime(0, incomingStartAt + incomingFadeDur * 0.55);
        incoming.lowPass.frequency.setValueAtTime(4200, incomingStartAt);
        incoming.lowPass.frequency.exponentialRampToValueAtTime(20000, incomingStartAt + incomingFadeDur * 0.6);
      }

      const cleanupAt = endAt + 2;
      const cleanupReverb = () => {
        if (token === sessionToken && ctx.currentTime < cleanupAt) {
          setTimeout(cleanupReverb, 250);
          return;
        }
        try {
          oldSource.trimGain.disconnect(reverbSend);
          reverbSend.disconnect();
          convolver.disconnect();
          wetFilter.disconnect();
          reverbReturn.disconnect();
        } catch {}
      };
      setTimeout(cleanupReverb, Math.round((durationSec + 2.0) * 1000));
    } else {
      // Vocal-Duck EQ Crossfade or Apple Music-style Beat-Matched Mix
      oldSource.gain.gain.setValueCurveAtTime(curves.outgoing, startAt, durationSec);
      incoming.gain.gain.setValueCurveAtTime(curves.incoming, startAt, durationSec);

      if (tempoRatio !== 1.0 && incoming.source.playbackRate && typeof incoming.source.playbackRate.setValueAtTime === 'function') {
        incoming.source.playbackRate.setValueAtTime(tempoRatio, startAt);
        incoming.source.playbackRate.linearRampToValueAtTime(1.0, endAt + 2.5);
      }

      const midAt = startAt + durationSec * 0.55;
      if (oldSource.lowShelf && oldSource.vocalEq && oldSource.lowPass) {
        oldSource.lowShelf.gain.setValueAtTime(0, startAt);
        oldSource.lowShelf.gain.linearRampToValueAtTime(-16, midAt);
        oldSource.vocalEq.gain.setValueAtTime(0, startAt);
        oldSource.vocalEq.gain.linearRampToValueAtTime(-9, midAt);
        oldSource.lowPass.frequency.setValueAtTime(18000, startAt);
        oldSource.lowPass.frequency.exponentialRampToValueAtTime(2800, endAt);
      }
      if (incoming.lowShelf && incoming.lowPass) {
        incoming.lowShelf.gain.setValueAtTime(-14, startAt);
        incoming.lowShelf.gain.linearRampToValueAtTime(0, midAt);
        incoming.lowPass.frequency.setValueAtTime(2400, startAt);
        incoming.lowPass.frequency.exponentialRampToValueAtTime(20000, startAt + durationSec * 0.75);
      }
    }

    oldSource.source.stop(endAt);

    current = incoming;
    fading = true;
    seenCommands.add(key);

    const responseLatencyMs = Date.now() - receivedWallMs;
    recordLog({
      action: 'crossfade_scheduled',
      session_id: command.session_id,
      event_id: command.event_id,
      profile: $('profile').value,
      from_track_id: oldSource.track.id,
      to_track_id: nextTrack.id,
      planned_fade_ms: command.fade_ms,
      transition_style: transitionStyle,
      tempo_match_ratio: Number(tempoRatio.toFixed(4)),
      entry_mode: cue.mode,
      entry_offset_seconds: cue.offset,
      response_latency_ms: responseLatencyMs,
      scheduled_start_audio_seconds: startAt,
      outcome: 'scheduled',
      timing_basis: 'Web Audio scheduled envelope; not hardware loopback measurement'
    });

    const tempoLabel = tempoRatio !== 1.0 ? ` ${tempoRatio.toFixed(2)}x` : '';
    const cuePart = cue.offset > 0 ? ` · cue ${cue.mode} @ ${formatCueTime(cue.offset)}` : '';
    const cueSuffix = ` [${transitionStyle}${tempoLabel}${cuePart}]`;
    $('now').textContent = `${oldSource.track.title} → ${nextTrack.title} (${durationSec.toFixed(1)}s)${cueSuffix}`;
    setStatus('Crossfade in progress');
    updateHeroVisuals(nextTrack, true);
    syncFeedbackButtons(nextTrack.id, true);
    setCrossfadeVisual(true, durationSec, durationSec);
    updateOverlay(recommender.getState(), recommender.getState().last_context);

    const poll = () => {
      if (token !== sessionToken) return;
      const remaining = Math.max(0, endAt - ctx.currentTime);
      $('progress').textContent = `Crossfade remaining: ${remaining.toFixed(1)}s`;
      setCrossfadeVisual(true, remaining, durationSec);
      if (ctx.currentTime >= endAt) {
        fading = false;
        setCrossfadeVisual(false);
        $('now').textContent = `Now playing: ${nextTrack.title}${nextTrack.artist ? ' — ' + nextTrack.artist : ''} (${nextTrack.id})${cueSuffix}`;
        $('progress').textContent = '';
        setStatus('Crossfade complete');
        recordLog({
          action: 'crossfade_completed',
          session_id: command.session_id,
          event_id: command.event_id,
          profile: $('profile').value,
          from_track_id: oldSource.track.id,
          to_track_id: nextTrack.id,
          planned_fade_ms: command.fade_ms,
          actual_fade_ms: Number(((endAt - startAt) * 1000).toFixed(2)),
          scheduled_start_audio_seconds: startAt,
          completion_observed_audio_seconds: ctx.currentTime,
          outcome: 'completed',
          timing_basis: 'Web Audio scheduled envelope; not hardware loopback measurement'
        });
        const state = recommender.getState();
        renderQueue(state);
        updateOverlay(state, state.last_context);
        preloadTopCandidate(state.provisional_queue);
      } else {
        setTimeout(poll, 100);
      }
    };
    poll();
    return { executed: true, command };
  } finally {
    loading = false;
  }
}

async function sendFeedback(trackId, action) {
  if (!trackId) throw new Error('No active track selected for feedback.');
  const notifyFeedbackUi = () => {
    const activeId = current ? current.track.id : recommender.currentTrackId;
    if (activeId === trackId) {
      currentTrackFeedback = { trackId, action };
      syncFeedbackButtons(trackId);
    }
    if (typeof window !== 'undefined' && typeof window.showCadenceToast === 'function') {
      window.showCadenceToast(action === 'like' ? 'Liked' : 'Disliked');
    }
    if (typeof window !== 'undefined' && typeof window.refreshCadenceDevVisuals === 'function') {
      window.refreshCadenceDevVisuals();
    }
  };
  if (liveMode && typeof fetch === 'function') {
    const resp = await fetch('/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ track_id: trackId, action })
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || 'Feedback rejected');
    renderQueue(data.state);
    notifyFeedbackUi();
    setStatus(`Recorded ${action.toUpperCase()} for ${trackId} — weights & queue updated`);
    return;
  }
  const result = recommender.recordFeedback(trackId, action);
  renderQueue(result.state);
  notifyFeedbackUi();
  setStatus(`Recorded ${action.toUpperCase()} for ${trackId} — weights & queue updated`);
}

async function submitContextFromEditor() {
  const receivedMs = Date.now();
  const payload = JSON.parse($('event').value);
  CadenceCore.validateContextUpdate(payload);

  if (liveMode && typeof fetch === 'function') {
    const resp = await fetch('/context-update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || 'Server rejected context_update');
    setStatus(`Server accepted (${data.action})`);
    return;
  }

  const result = recommender.processContextUpdate(payload);
  const state = recommender.getState();
  renderQueue(state);
  updateOverlay(state, payload);
  preloadTopCandidate(state.provisional_queue);

  if (!result.crossfade_command) {
    setStatus(`Context processed (${result.action}) — no crossfade triggered`);
    return;
  }
  await executeCrossfadeCommand(result.crossfade_command, receivedMs);
}

const EXTRA_PRESET_EVENTS = {
  outdoor_park: {
    session_id: 'dev-sim',
    sample_id: 'park-01',
    observed_at_ms: 14000,
    scene: { label: 'outdoor_park', score: 0.91 },
    sound_events: [],
    activity: 'unknown',
    change: { state: 'confirmed', event_id: 'change-park' }
  },
  campus: {
    session_id: 'dev-sim',
    sample_id: 'campus-01',
    observed_at_ms: 15000,
    scene: { label: 'campus', score: 0.89 },
    sound_events: [],
    activity: 'unknown',
    change: { state: 'confirmed', event_id: 'change-campus' }
  },
  outdoor_street: {
    session_id: 'dev-sim',
    sample_id: 'street-01',
    observed_at_ms: 16000,
    scene: { label: 'outdoor_street', score: 0.88 },
    sound_events: [],
    activity: 'unknown',
    change: { state: 'confirmed', event_id: 'change-street' }
  },
  gym: {
    session_id: 'dev-sim',
    sample_id: 'gym-01',
    observed_at_ms: 18000,
    scene: { label: 'gym', score: 0.92 },
    sound_events: [],
    activity: 'unknown',
    change: { state: 'confirmed', event_id: 'change-gym' }
  }
};

function loadSampleEvent(kind) {
  const source = (DEMO.events && DEMO.events[kind]) || EXTRA_PRESET_EVENTS[kind] || DEMO.events.outdoor_walking;
  const template = JSON.parse(JSON.stringify(source));
  template.sample_id = 'sample-' + Date.now();
  template.observed_at_ms = Math.floor(performance.now());
  if (template.change.state === 'confirmed') {
    template.change.event_id = `change-${kind}-${Date.now()}`;
  }
  $('event').value = JSON.stringify(template, null, 2);
}

let edgeMetricsTimer = null;

async function refreshEdgeMetrics() {
  if (!liveMode || typeof fetch !== 'function' || !$('ov-edge')) return;
  try {
    const [mResp, aiResp, musicAiResp] = await Promise.all([
      fetch('/system-metrics'),
      fetch('/edge-ai-status').catch(() => null),
      fetch('/music-ai-status').catch(() => null)
    ]);
    if (mResp && mResp.ok) {
      const m = await mResp.json();
      const ramUsedGb = (m.memory_used_mb / 1024).toFixed(2);
      const ramTotalGb = (m.memory_total_mb / 1024).toFixed(1);
      const tempPart = m.cpu_temp_c !== null && m.cpu_temp_c !== undefined ? ` | Temp ${m.cpu_temp_c}°C` : '';
      const cachePart = m.ram_audio_cache_files > 0 ? ` | Audio RAM Cache ${m.ram_audio_cache_mb} MB (${m.ram_audio_cache_files} tracks)` : '';
      $('ov-edge').textContent = `${m.hostname} (${m.arch}) · RAM ${ramUsedGb}/${ramTotalGb} GB (${m.memory_used_pct}%) · Load ${m.load_avg_1m}${tempPart}${cachePart}`;
    }
    if ($('ov-ai') && aiResp && aiResp.ok) {
      const ai = await aiResp.json();
      if (ai.status === 'ready') {
        const models = (ai.models_loaded || []).join(' + ');
        const rss = ai.daemon_rss_mb ? ` (${(ai.daemon_rss_mb / 1024).toFixed(2)} GB RAM)` : '';
        const lat = ai.last_latency_ms ? ` | Last infer: ${ai.last_latency_ms} ms` : '';
        const stateTag = ai.replay_running ? ' [REPLAYING LIVE]' : '';
        $('ov-ai').textContent = `Warm: ${models}${rss}${lat}${stateTag}`;
      } else {
        $('ov-ai').textContent = 'Standby (daemon not started)';
      }
    }
    if ($('ov-music-ai') && musicAiResp && musicAiResp.ok) {
      const ma = await musicAiResp.json();
      if (ma.status === 'ready') {
        const rss = ma.music_ai_rss_mb ? ` (${(ma.music_ai_rss_mb / 1024).toFixed(2)} GB RAM)` : '';
        $('ov-music-ai').textContent = `Thomas Warm: CLAP (${ma.tracks_indexed} MP3 vectors) + Ollama ${ma.ollama_model}${rss}`;
        if (ma.last_dj_note && $('ov-dj')) $('ov-dj').textContent = ma.last_dj_note;
      } else {
        $('ov-music-ai').textContent = 'Standby (warming up CLAP + Ollama...)';
      }
    }
  } catch {}
}

async function triggerNextTrack(targetTrackId) {
  if (paused || changingPause) return;
  if (!current) {
    await startPlayback();
  }
  const fadeChoice = $('fade') ? $('fade').value : 'adaptive';
  const explicitFadeMs = (fadeChoice === 'auto' || fadeChoice === 'adaptive') ? null : Number(fadeChoice);
  if (liveMode && typeof fetch === 'function') {
    const resp = await fetch('/next-track', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ track_id: targetTrackId || null, fade_ms: explicitFadeMs })
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || 'Failed to switch track');
    renderQueue(data.state);
    updateOverlay(data.state, data.state.last_context);
    return;
  }
  const queue = recommender.getState().provisional_queue || [];
  const nextId = targetTrackId || (queue[0] && queue[0].id);
  if (!nextId) throw new Error('No next track available in queue');
  const nextTrackObj = findTrack(nextId);
  const deltaE = (current && nextTrackObj) ? Math.abs((nextTrackObj.energy || 0.5) - (current.track.energy || 0.5)) : 0.35;
  const fadeMs = explicitFadeMs || (deltaE >= 0.30 ? 3000 : 10000);
  const cmd = {
    session_id: 'manual-control',
    event_id: `manual-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    to_track_id: nextId,
    fade_ms: fadeMs
  };
  await executeCrossfadeCommand(cmd, Date.now());
  recommender.currentTrackId = nextId;
  recommender.reviseQueue();
  renderQueue(recommender.getState());
  updateOverlay(recommender.getState(), recommender.getState().last_context);
}

function connectLiveServerIfAvailable() {
  if (typeof window === 'undefined' || !window.location || !window.location.protocol.startsWith('http')) {
    if ($('mode-badge')) $('mode-badge').textContent = 'Offline';
    return;
  }
  if (typeof EventSource === 'undefined') return;
  try {
    eventSource = new EventSource('/events');
    eventSource.onopen = () => {
      liveMode = true;
      if ($('mode-badge')) $('mode-badge').textContent = 'Live';
      if (typeof fetch === 'function') {
        fetch('/local-audio-manifest')
          .then(r => (r.ok ? r.json() : null))
          .then(data => {
            if (!data || !data.files) return;
            let bound = 0;
            for (const modeKey of ['shortlist_30', 'shortlist_180']) {
              for (const track of (recommender.catalogs[modeKey] || [])) {
                if (data.files[track.id]) {
                  track.playable = true;
                  track.file = data.files[track.id];
                  bound += 1;
                }
              }
            }
            if (bound > 0) {
              renderQueue(recommender.getState());
            }
          })
          .catch(() => {});
        fetch('/track-waveforms')
          .then(r => (r.ok ? r.json() : null))
          .then(data => {
            if (!data || !data.waveforms) return;
            for (const [tid, bars] of Object.entries(data.waveforms)) {
              trackWaveforms.set(tid, bars);
            }
            renderedWaveformTrackId = null;
            syncPlaybackProgress();
          })
          .catch(() => {});
        refreshEdgeMetrics();
        if (!edgeMetricsTimer) {
          edgeMetricsTimer = setInterval(refreshEdgeMetrics, 5000);
        }
      }
    };
    eventSource.addEventListener('state_sync', evt => {
      const state = JSON.parse(evt.data);
      if (state.catalog_mode && state.catalog_mode !== recommender.catalogMode) {
        recommender.setCatalogMode(state.catalog_mode);
      }
      if (!current && state.current_track_id) {
        recommender.currentTrackId = state.current_track_id;
      }
      if ($('catalog-mode')) $('catalog-mode').value = state.catalog_mode;
      renderQueue(state);
      updateOverlay(state, state.last_context);
      preloadTopCandidate(state.provisional_queue);
    });
    eventSource.addEventListener('context_update', evt => {
      const msg = JSON.parse(evt.data);
      $('event').value = JSON.stringify(msg.context, null, 2);
      renderQueue(msg.state);
      updateOverlay(msg.state, msg.context);
      preloadTopCandidate(msg.state.provisional_queue);
    });
    eventSource.addEventListener('crossfade_command', evt => {
      const msg = JSON.parse(evt.data);
      if (msg.dj_note && $('ov-dj')) $('ov-dj').textContent = msg.dj_note;
      executeCrossfadeCommand(msg.command, Date.now()).catch(err => {
        setStatus(err.message);
        recordLog({ action: 'error', event_id: msg.command.event_id, message: err.message, outcome: 'error' });
      });
    });
    eventSource.onerror = () => {
      liveMode = false;
      if ($('mode-badge')) $('mode-badge').textContent = 'Offline';
    };
  } catch {
    liveMode = false;
  }
}

function safe(fn) {
  return async () => {
    try {
      await fn();
    } catch (err) {
      setStatus(err.message);
      recordLog({ action: 'error', message: err.message, outcome: 'error' });
    }
  };
}

$('start').onclick = safe(startPlayback);
$('stop').onclick = stopPlayback;
if ($('pause')) $('pause').onclick = safe(togglePause);
$('trigger').onclick = safe(submitContextFromEditor);

if ($('next-track')) {
  $('next-track').onclick = safe(() => triggerNextTrack(null));
}
if ($('edge-replay')) {
  $('edge-replay').onclick = safe(async () => {
    if (!current) await startPlayback();
    const resp = await fetch('/trigger-edge-replay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ max_frames: 8, delay_s: 2.0 })
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || 'Edge AI replay failed');
    setStatus(`Pi AI replay started (${data.scene_model} + YAMNet, ${data.max_frames} real ESP32 frames)...`);
    refreshEdgeMetrics();
  });
}
if ($('vibe-send')) {
  let vibeBusy = false;
  const submitVibe = safe(async (overrideText, sourceBtn) => {
    if (vibeBusy) return;
    const text = (typeof overrideText === 'string' ? overrideText : ($('vibe-input') && $('vibe-input').value) || '').trim();
    if (!text) return;
    vibeBusy = true;
    const sendBtn = $('vibe-send');
    const djEl = $('ov-dj');
    const djBox = djEl && djEl.parentElement;
    const allChips = document.querySelectorAll('[data-vibe]');
    if ($('vibe-input')) $('vibe-input').value = text;
    if (sendBtn) {
      sendBtn.disabled = true;
      sendBtn.textContent = 'Thinking…';
    }
    allChips.forEach(c => {
      c.disabled = true;
      if (c.classList) c.classList.toggle('active', c === sourceBtn);
    });
    if (djBox && djBox.classList) djBox.classList.add('is-thinking');
    const t0 = Date.now();
    const shortPrompt = text.length > 36 ? text.slice(0, 36) + '…' : text;
    if (djEl) djEl.textContent = `Finding tracks for “${shortPrompt}”… 0.0s`;
    if (typeof window !== 'undefined' && typeof window.showCadenceToast === 'function') {
      window.showCadenceToast('AI DJ · Searching tracks…');
    }
    const tickTimer = setInterval(() => {
      if (djEl) {
        const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
        djEl.textContent = `Finding tracks for “${shortPrompt}”… ${elapsed}s`;
      }
    }, 200);
    try {
      if (!current) await startPlayback();
      setStatus(`Offline AI DJ matching "${text}"...`);
      const fadeChoice = $('fade') ? $('fade').value : 'auto';
      const explicitFadeMs = fadeChoice === 'auto' ? null : Number(fadeChoice);
      const resp = await fetch('/vibe-request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: text, auto_play: true, fade_ms: explicitFadeMs })
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'AI DJ request failed');
      const topTitle = data.top_matches && data.top_matches[0] ? data.top_matches[0].title : 'next track';
      if (djEl) djEl.textContent = data.dj_note || `Matched “${topTitle}”`;
      if (data.state) renderQueue(data.state);
      setStatus(`AI DJ matched "${topTitle}" in ${data.latency_ms} ms`);
      if (typeof window !== 'undefined' && typeof window.showCadenceToast === 'function') {
        window.showCadenceToast(`AI DJ · ${topTitle}`);
      }
    } catch (err) {
      if (djEl) djEl.textContent = `Couldn't match vibe: ${err.message}`;
      throw err;
    } finally {
      clearInterval(tickTimer);
      vibeBusy = false;
      if (sendBtn) {
        sendBtn.disabled = false;
        sendBtn.textContent = 'Go';
      }
      allChips.forEach(c => { c.disabled = false; });
      if (djBox && djBox.classList) djBox.classList.remove('is-thinking');
    }
  });
  $('vibe-send').onclick = () => submitVibe();
  if ($('vibe-input')) {
    $('vibe-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitVibe();
      }
    });
  }
  document.querySelectorAll('[data-vibe]').forEach(btn => {
    btn.onclick = () => submitVibe(btn.dataset.vibe, btn);
  });
}

async function toggleCurrentFeedback(action) {
  const activeId = current ? current.track.id : recommender.currentTrackId;
  if (!activeId) throw new Error('No active track selected for feedback.');
  if (currentTrackFeedback.trackId === activeId && currentTrackFeedback.action === action) {
    currentTrackFeedback = { trackId: activeId, action: null };
    syncFeedbackButtons(activeId);
    if (typeof window !== 'undefined' && typeof window.showCadenceToast === 'function') {
      window.showCadenceToast(action === 'like' ? 'Like removed' : 'Dislike removed');
    }
    return;
  }
  await sendFeedback(activeId, action);
}

if ($('like-current')) {
  $('like-current').onclick = safe(() => toggleCurrentFeedback('like'));
}
if ($('skip-current')) {
  $('skip-current').onclick = safe(() => toggleCurrentFeedback('skip'));
}
if ($('reset-learning')) {
  $('reset-learning').onclick = safe(async () => {
    if (liveMode && typeof fetch === 'function') {
      const resp = await fetch('/reset-learning', { method: 'POST' });
      const data = await resp.json();
      renderQueue(data.state);
    } else {
      renderQueue(recommender.resetLearning());
    }
    setStatus('Reset learned feedback weights for current profile');
    if (typeof window !== 'undefined' && typeof window.showCadenceToast === 'function') {
      window.showCadenceToast('Learned weights reset');
    }
    if (typeof window !== 'undefined' && typeof window.refreshCadenceDevVisuals === 'function') {
      window.refreshCadenceDevVisuals();
    }
  });
}
if ($('compare-btn')) {
  $('compare-btn').onclick = safe(async () => {
    let comp;
    if (liveMode && typeof fetch === 'function') {
      const resp = await fetch('/compare');
      comp = await resp.json();
    } else {
      let ctxPayload = null;
      try { ctxPayload = JSON.parse($('event').value); } catch {}
      comp = recommender.compareProfiles(ctxPayload);
    }
    renderComparison(comp);
  });
}
if ($('catalog-mode')) {
  $('catalog-mode').onchange = safe(async () => {
    const mode = $('catalog-mode').value;
    if (current) stopPlayback();
    if (liveMode && typeof fetch === 'function') {
      recommender.setCatalogMode(mode);
      const resp = await fetch('/catalog-mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ catalog_mode: mode })
      });
      const data = await resp.json();
      renderQueue(data.state);
      updateOverlay(data.state, data.state.last_context);
    } else {
      const state = recommender.setCatalogMode(mode);
      renderQueue(state);
      updateOverlay(state, state.last_context);
    }
    setStatus(`Switched catalog to ${mode}`);
  });
}

$('profile').onchange = safe(async () => {
  const prof = $('profile').value;
  if (liveMode && typeof fetch === 'function') {
    await fetch('/profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profile: prof })
    });
  }
  const state = recommender.setProfile(prof);
  renderQueue(state);
  updateOverlay(state, state.last_context);
  preloadTopCandidate(state.provisional_queue);
});

$('fade').onchange = safe(async () => {
  const raw = $('fade').value;
  const val = (raw === 'auto' || raw === 'adaptive') ? raw : Number(raw);
  if (liveMode && typeof fetch === 'function') {
    await fetch('/profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fade_mode: val })
    });
  }
  recommender.setFadeMode(val);
});

$('volume').oninput = () => {
  if (master) master.gain.setTargetAtTime(Number($('volume').value), ctx.currentTime, 0.02);
};

document.querySelectorAll('[data-event]').forEach(btn => {
  btn.onclick = safe(async () => {
    loadSampleEvent(btn.dataset.event);
    if (btn.dataset.autoSend === '1') {
      await submitContextFromEditor();
    }
  });
});

$('save').onclick = () => {
  downloadBlob(
    new Blob([JSON.stringify(logs, null, 2)], { type: 'application/json' }),
    'cadence-playback-log.json'
  );
};

$('record').onclick = safe(async () => {
  if (recorder && recorder.state === 'recording') {
    recorder.stop();
    return;
  }
  await initAudio();
  if (!window.MediaRecorder) {
    throw new Error('Recording is not supported in this browser. Use Edge or Chrome.');
  }
  const parts = [];
  recorder = new MediaRecorder(recordDestination.stream);
  recorder.ondataavailable = e => { if (e.data.size) parts.push(e.data); };
  recorder.onstop = () => {
    downloadBlob(new Blob(parts, { type: recorder.mimeType }), 'cadence-live-recording.webm');
    $('record').textContent = 'Start recording';
  };
  recorder.start();
  $('record').textContent = 'Stop recording and save';
  recordLog({ action: 'record_start', outcome: 'scheduled' });
});

if ($('local-audio')) {
  $('local-audio').onchange = () => {
    const file = $('local-audio').files && $('local-audio').files[0];
    if (!file) return;
    const style = ($('local-style') && $('local-style').value) || 'ambient';
    const energy = Number(($('local-energy') && $('local-energy').value) || 0.5);
    const id = 'local_' + Date.now();
    const url = URL.createObjectURL(file);
    localBlobUrls.set(id, url);
    DEMO.catalog.push({
      id,
      title: file.name.replace(/\.[^.]+$/, ''),
      file: file.name,
      duration_seconds: 0,
      style,
      energy,
      bpm: null,
      playable: true,
      source: 'User-selected local browser file',
      permission: 'User-supplied local file for auditioning'
    });
    const state = recommender.setProfile($('profile').value);
    renderQueue(state);
    setStatus(`Added local track "${file.name}" (${style}, energy ${energy})`);
  };
}

loadSampleEvent('outdoor_walking');
renderQueue(recommender.getState());
updateOverlay(recommender.getState(), null);
connectLiveServerIfAvailable();

if (typeof window !== 'undefined') {
  window.CadencePlayer = {
    startPlayback,
    stopPlayback,
    executeCrossfadeCommand,
    submitContextFromEditor,
    sendFeedback,
    recommender,
    logs
  };
}
