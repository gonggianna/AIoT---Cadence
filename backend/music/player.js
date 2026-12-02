'use strict';

// Cadence Browser Playback & Recommendation Lab Controller (Member C).
// Executes crossfade_command.schema.json payloads with (session_id, event_id) deduplication,
// exposes the multi-feature Recommendation System + Like/Skip real-time learning UI,
// supports dual-catalog switching (playable_10 <-> shortlist_30), and runs in both
// Standalone Offline Mode and Live HTTP+SSE Mode.

const $ = id => document.getElementById(id);

let ctx = null;
let master = null;
let recorder = null;
let recordDestination = null;
let current = null;
let fading = false;
let loading = false;
let sessionToken = 0;
let liveMode = false;
let eventSource = null;

const buffers = new Map();
const localBlobUrls = new Map();
const logs = [];
const seenCommands = new Set();
const activeSources = new Set();

const recommender = new CadenceRecommenderModule.CadenceRecommender({
  catalog: DEMO.catalog,
  shortlistCatalog: DEMO.shortlist_30 || DEMO.catalog,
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
      titleLine.textContent =
        `${t.id} · ${t.title}${artistPart}${langPart}${localBadge} (${genrePart}, E=${t.energy}) — ` +
        `Total ${(t.total_score ?? 0).toFixed(3)} [Pref ${(b.preference ?? t.preference_fit ?? 0).toFixed(2)} | ` +
        `Ctx ${(b.context ?? t.context_fit ?? 0).toFixed(2)} | Smooth ${(b.transition ?? 0.75).toFixed(2)} | ` +
        `Nov ${(b.novelty ?? 1).toFixed(2)} | FB ${(b.feedback ?? 0) >= 0 ? '+' : ''}${(b.feedback ?? 0).toFixed(2)}]`;
      li.append(titleLine);

      const likeBtn = document.createElement('button');
      likeBtn.textContent = 'Like';
      likeBtn.className = 'mini secondary';
      likeBtn.onclick = safe(() => sendFeedback(t.id, 'like'));

      const skipBtn = document.createElement('button');
      skipBtn.textContent = 'Skip';
      skipBtn.className = 'mini secondary';
      skipBtn.onclick = safe(() => sendFeedback(t.id, 'skip'));

      li.append(likeBtn);
      li.append(skipBtn);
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

function updateOverlay(state, context) {
  if (!$('ov-profile')) return;
  const prof = DEMO.profiles[state.profile];
  $('ov-profile').textContent = prof ? `${prof.name} (${state.profile})` : state.profile;
  const activeTrack = current ? current.track : findTrack(state.current_track_id);
  $('ov-track').textContent = activeTrack
    ? `${activeTrack.title}${activeTrack.artist ? ' — ' + activeTrack.artist : ''} (${activeTrack.id})`
    : 'Stopped';
  if (context) {
    $('ov-session').textContent = `${context.session_id} · sample ${context.sample_id} @ ${context.observed_at_ms} ms`;
    const sceneLabel = context.scene ? `${context.scene.label} (${context.scene.score})` : 'null (unavailable)';
    $('ov-context').textContent = `Scene: ${sceneLabel} | Activity: ${context.activity} | Change: ${context.change.state}`;
  }
}

async function initAudio() {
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
  recordLog({ action: 'decoded', to_track_id: track.id, duration_seconds: decoded.duration });
  return decoded;
}

function preloadTopCandidate(queue) {
  if (!ctx || !Array.isArray(queue) || queue.length === 0) return;
  const top = queue[0];
  if (top && !buffers.has(top.id) && hasPlayableAudio(top)) {
    loadTrackBuffer(top).catch(() => {});
  }
}

function createLoopedSource(track, startAt, initialGain) {
  const source = ctx.createBufferSource();
  const gain = ctx.createGain();
  source.buffer = buffers.get(track.id);
  source.loop = true;
  gain.gain.setValueAtTime(initialGain, startAt);
  source.connect(gain);
  gain.connect(master);
  activeSources.add(source);
  source.onended = () => {
    activeSources.delete(source);
    source.disconnect();
    gain.disconnect();
  };
  source.start(startAt);
  return { source, gain, track };
}

async function startPlayback() {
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
    current = createLoopedSource(chosen, ctx.currentTime + 0.05, 1);
    $('now').textContent = `Now playing: ${chosen.title}${chosen.artist ? ' — ' + chosen.artist : ''} (${chosen.id})`;
    setStatus('Playing');
    const state = recommender.getState();
    renderQueue(state);
    updateOverlay(state, state.last_context);
    preloadTopCandidate(state.provisional_queue);
    recordLog({
      action: 'play',
      profile: state.profile,
      to_track_id: chosen.id,
      queue_revision: state.queue_revision,
      outcome: 'scheduled'
    });
  } finally {
    loading = false;
  }
}

function stopPlayback() {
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
  if (recorder && recorder.state === 'recording') recorder.stop();
  recordLog({ action: 'stop', outcome: 'completed' });
  updateOverlay(recommender.getState(), recommender.getState().last_context);
}

async function executeCrossfadeCommand(command, receivedWallMs = Date.now()) {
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

  const nextTrack = findTrack(command.to_track_id);
  if (!nextTrack) {
    throw new Error(`Unknown track in crossfade_command: ${command.to_track_id}`);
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
    const startAt = ctx.currentTime + 0.1;
    const endAt = startAt + durationSec;
    const incoming = createLoopedSource(nextTrack, startAt, 0);
    const curves = CadenceCore.fadeCurves();

    oldSource.gain.gain.setValueCurveAtTime(curves.outgoing, startAt, durationSec);
    incoming.gain.gain.setValueCurveAtTime(curves.incoming, startAt, durationSec);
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
      response_latency_ms: responseLatencyMs,
      scheduled_start_audio_seconds: startAt,
      outcome: 'scheduled',
      timing_basis: 'Web Audio scheduled envelope; not hardware loopback measurement'
    });

    $('now').textContent = `${oldSource.track.title} → ${nextTrack.title} (${durationSec.toFixed(1)}s)`;
    setStatus('Crossfade in progress');
    updateOverlay(recommender.getState(), recommender.getState().last_context);

    const poll = () => {
      if (token !== sessionToken) return;
      const remaining = Math.max(0, endAt - ctx.currentTime);
      $('progress').textContent = `Crossfade remaining: ${remaining.toFixed(1)}s`;
      if (ctx.currentTime >= endAt) {
        fading = false;
        $('now').textContent = `Now playing: ${nextTrack.title} (${nextTrack.id})`;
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
  if (liveMode && typeof fetch === 'function') {
    const resp = await fetch('/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ track_id: trackId, action })
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || 'Feedback rejected');
    renderQueue(data.state);
    setStatus(`Recorded ${action.toUpperCase()} for ${trackId} — weights & queue updated`);
    return;
  }
  const result = recommender.recordFeedback(trackId, action);
  renderQueue(result.state);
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

function loadSampleEvent(kind) {
  const template = JSON.parse(JSON.stringify(DEMO.events[kind]));
  template.sample_id = 'sample-' + Date.now();
  template.observed_at_ms = Math.floor(performance.now());
  if (template.change.state === 'confirmed') {
    template.change.event_id = `change-${kind}-${Date.now()}`;
  }
  $('event').value = JSON.stringify(template, null, 2);
}

function connectLiveServerIfAvailable() {
  if (typeof window === 'undefined' || !window.location || !window.location.protocol.startsWith('http')) {
    if ($('mode-badge')) $('mode-badge').textContent = 'Mode: Standalone Offline (file://)';
    return;
  }
  if (typeof EventSource === 'undefined') return;
  try {
    eventSource = new EventSource('/events');
    eventSource.onopen = () => {
      liveMode = true;
      if ($('mode-badge')) $('mode-badge').textContent = 'Mode: Live HTTP + SSE Connected';
      if (typeof fetch === 'function') {
        fetch('/local-audio-manifest')
          .then(r => (r.ok ? r.json() : null))
          .then(data => {
            if (!data || !data.files) return;
            let bound = 0;
            for (const track of (recommender.catalogs.shortlist_30 || [])) {
              if (data.files[track.id]) {
                track.playable = true;
                track.file = data.files[track.id];
                bound += 1;
              }
            }
            if (bound > 0) {
              renderQueue(recommender.getState());
            }
          })
          .catch(() => {});
      }
    };
    eventSource.addEventListener('state_sync', evt => {
      const state = JSON.parse(evt.data);
      if (state.catalog_mode && state.catalog_mode !== recommender.catalogMode) {
        recommender.setCatalogMode(state.catalog_mode);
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
      executeCrossfadeCommand(msg.command, Date.now()).catch(err => {
        setStatus(err.message);
        recordLog({ action: 'error', event_id: msg.command.event_id, message: err.message, outcome: 'error' });
      });
    });
    eventSource.onerror = () => {
      liveMode = false;
      if ($('mode-badge')) $('mode-badge').textContent = 'Mode: Offline Fallback (HTTP server unreachable)';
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
$('trigger').onclick = safe(submitContextFromEditor);

if ($('like-current')) {
  $('like-current').onclick = safe(() => sendFeedback(current ? current.track.id : recommender.currentTrackId, 'like'));
}
if ($('skip-current')) {
  $('skip-current').onclick = safe(() => sendFeedback(current ? current.track.id : recommender.currentTrackId, 'skip'));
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
  const val = $('fade').value === 'auto' ? 'auto' : Number($('fade').value);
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
  btn.onclick = () => loadSampleEvent(btn.dataset.event);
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
