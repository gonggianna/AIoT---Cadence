// Shared, deterministic Cadence music contracts, multi-feature scoring, and fade-curve logic.
// Works in both Node.js and browser environments with zero external dependencies.
(function (root) {
  'use strict';

  const ALLOWED_ACTIVITIES = ['stationary', 'walking', 'running', 'unknown'];
  const ALLOWED_CHANGE_STATES = ['stable', 'candidate', 'confirmed'];

  const SCORE_WEIGHTS = {
    preference: 0.42,
    context: 0.30,
    transition: 0.14,
    novelty: 0.14
  };

  const DEFAULT_CONTEXT_MAP = {
    min_scene_score: 0.45,
    min_sound_score: 0.45,
    neutral_energy: 0.5,
    activity_energy: {
      stationary: 0.25,
      walking: 0.6,
      running: 0.9
    },
    scene_energy: {
      quiet_indoor: 0.22,
      indoor_quiet: 0.22,
      library: 0.2,
      bedroom: 0.2,
      study: 0.22,
      office: 0.28,
      cafe: 0.38,
      indoor_social: 0.45,
      outdoor_park: 0.48,
      park: 0.48,
      campus: 0.52,
      outdoor: 0.58,
      outdoor_street: 0.62,
      street: 0.62,
      downtown: 0.65,
      transit: 0.65,
      subway: 0.68,
      gym: 0.88,
      track: 0.9,
      stadium: 0.88,
      unknown: null
    },
    sound_energy_nudge: {
      silence: -0.1,
      quiet: -0.1,
      nature: -0.06,
      birds: -0.05,
      rain: -0.05,
      speech: 0.0,
      chatter: 0.03,
      footsteps: 0.05,
      traffic: 0.08,
      siren: 0.12,
      crowd: 0.1,
      music: 0.05
    },
    max_sound_nudge: 0.12,
    fade_policy: {
      default_mode: 'auto',
      sudden_fade_ms: 3000,
      gradual_fade_ms: 10000,
      sudden_energy_delta_threshold: 0.3,
      min_fade_ms: 500,
      max_fade_ms: 30000
    },
    queue_policy: {
      queue_size: 5,
      hysteresis_energy_epsilon: 0.05,
      min_confirmed_cooldown_ms: 0
    }
  };

  function isNonEmptyString(value) {
    return typeof value === 'string' && value.trim().length > 0;
  }

  function isUnitScore(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function round4(value) {
    return Number(value.toFixed(4));
  }

  function eventKey(sessionId, eventId) {
    return `${sessionId}::${eventId}`;
  }

  function validateContextUpdate(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('context_update must be a JSON object');
    }
    const allowedKeys = new Set([
      'session_id', 'sample_id', 'observed_at_ms',
      'scene', 'sound_events', 'activity', 'change'
    ]);
    for (const key of Object.keys(payload)) {
      if (!allowedKeys.has(key)) {
        throw new Error(`Unexpected field in context_update: ${key}`);
      }
    }
    if (!isNonEmptyString(payload.session_id)) {
      throw new Error('session_id must be a non-empty string');
    }
    if (!isNonEmptyString(payload.sample_id)) {
      throw new Error('sample_id must be a non-empty string');
    }
    if (!Number.isInteger(payload.observed_at_ms) || payload.observed_at_ms < 0) {
      throw new Error('observed_at_ms must be a non-negative integer');
    }
    if (payload.scene !== null) {
      if (!payload.scene || typeof payload.scene !== 'object' || Array.isArray(payload.scene)) {
        throw new Error('scene must be null or an object with label and score');
      }
      if (!isNonEmptyString(payload.scene.label) || !isUnitScore(payload.scene.score)) {
        throw new Error('scene requires a non-empty label and score in [0, 1]');
      }
    }
    if (payload.sound_events !== null) {
      if (!Array.isArray(payload.sound_events)) {
        throw new Error('sound_events must be null or an array');
      }
      const seenLabels = new Set();
      for (const item of payload.sound_events) {
        if (!item || typeof item !== 'object' || !isNonEmptyString(item.label) || !isUnitScore(item.score)) {
          throw new Error('Each sound_events entry requires a non-empty label and score in [0, 1]');
        }
        if (seenLabels.has(item.label)) {
          throw new Error(`Duplicate sound_events label: ${item.label}`);
        }
        seenLabels.add(item.label);
      }
    }
    if (!ALLOWED_ACTIVITIES.includes(payload.activity)) {
      throw new Error(`Invalid activity: ${payload.activity}`);
    }
    if (!payload.change || typeof payload.change !== 'object' || Array.isArray(payload.change)) {
      throw new Error('change must be an object');
    }
    if (!ALLOWED_CHANGE_STATES.includes(payload.change.state)) {
      throw new Error(`Invalid change.state: ${payload.change.state}`);
    }
    if (payload.change.state === 'confirmed') {
      if (!isNonEmptyString(payload.change.event_id)) {
        throw new Error('Confirmed change requires a non-empty event_id');
      }
    } else if (payload.change.event_id !== undefined && payload.change.event_id !== null) {
      throw new Error('Only a confirmed change may carry an event_id');
    }
    return payload;
  }

  function validateCrossfadeCommand(command, catalog) {
    if (!command || typeof command !== 'object' || Array.isArray(command)) {
      throw new Error('crossfade_command must be a JSON object');
    }
    const allowedKeys = new Set(['session_id', 'event_id', 'to_track_id', 'fade_ms']);
    for (const key of Object.keys(command)) {
      if (!allowedKeys.has(key)) {
        throw new Error(`Unexpected field in crossfade_command: ${key}`);
      }
    }
    if (!isNonEmptyString(command.session_id)) {
      throw new Error('crossfade_command.session_id must be a non-empty string');
    }
    if (!isNonEmptyString(command.event_id)) {
      throw new Error('crossfade_command.event_id must be a non-empty string');
    }
    if (!isNonEmptyString(command.to_track_id)) {
      throw new Error('crossfade_command.to_track_id must be a non-empty string');
    }
    if (!Number.isInteger(command.fade_ms) || command.fade_ms < 1 || command.fade_ms > 30000) {
      throw new Error('crossfade_command.fade_ms must be an integer between 1 and 30000');
    }
    if (Array.isArray(catalog) && !catalog.some(t => t.id === command.to_track_id)) {
      throw new Error(`Unknown catalog track id: ${command.to_track_id}`);
    }
    return command;
  }

  function resolveSceneEnergy(scene, contextMap) {
    const cfg = contextMap || DEFAULT_CONTEXT_MAP;
    if (!scene || scene.score < cfg.min_scene_score) return null;
    const raw = scene.label.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(cfg.scene_energy, raw)) {
      return cfg.scene_energy[raw];
    }
    if (raw.includes('gym') || raw.includes('track') || raw.includes('stadium')) return 0.88;
    if (raw.includes('street') || raw.includes('outdoor') || raw.includes('sidewalk')) return 0.6;
    if (raw.includes('park') || raw.includes('campus') || raw.includes('garden')) return 0.48;
    if (raw.includes('quiet') || raw.includes('library') || raw.includes('bedroom') || raw.includes('study')) return 0.22;
    if (raw.includes('office') || raw.includes('indoor') || raw.includes('room')) return 0.3;
    return null;
  }

  function resolveSoundNudge(soundEvents, contextMap) {
    const cfg = contextMap || DEFAULT_CONTEXT_MAP;
    if (!Array.isArray(soundEvents) || soundEvents.length === 0) return 0;
    let total = 0;
    for (const s of soundEvents) {
      if (s.score < cfg.min_sound_score) continue;
      const key = s.label.trim().toLowerCase();
      const nudge = cfg.sound_energy_nudge[key];
      if (typeof nudge === 'number') {
        total += nudge * s.score;
      }
    }
    const bound = cfg.max_sound_nudge || 0.12;
    return clamp(total, -bound, bound);
  }

  function targetEnergy(contextUpdate, contextMap) {
    const cfg = contextMap || DEFAULT_CONTEXT_MAP;
    const actEnergy = Object.prototype.hasOwnProperty.call(cfg.activity_energy, contextUpdate.activity)
      ? cfg.activity_energy[contextUpdate.activity]
      : null;
    const sceneEnergy = resolveSceneEnergy(contextUpdate.scene, cfg);
    const soundNudge = resolveSoundNudge(contextUpdate.sound_events, cfg);

    if (actEnergy === null && sceneEnergy === null) {
      if (soundNudge === 0) return null;
      return round4(clamp(cfg.neutral_energy + soundNudge, 0.05, 0.98));
    }

    let base;
    if (actEnergy !== null && sceneEnergy !== null) {
      base = 0.7 * actEnergy + 0.3 * sceneEnergy;
    } else if (actEnergy !== null) {
      base = actEnergy;
    } else {
      base = sceneEnergy;
    }
    return round4(clamp(base + soundNudge, 0.05, 0.98));
  }

  function selectFadeMs(previousEnergy, nextEnergy, fadeMode, contextMap) {
    const policy = (contextMap && contextMap.fade_policy) || DEFAULT_CONTEXT_MAP.fade_policy;
    if (typeof fadeMode === 'number' && Number.isInteger(fadeMode) && fadeMode >= policy.min_fade_ms && fadeMode <= policy.max_fade_ms) {
      return fadeMode;
    }
    if (typeof fadeMode === 'string' && fadeMode !== 'auto' && fadeMode !== 'adaptive') {
      const parsed = Number(fadeMode);
      if (Number.isInteger(parsed) && parsed >= policy.min_fade_ms && parsed <= policy.max_fade_ms) {
        return parsed;
      }
    }
    const prev = typeof previousEnergy === 'number' ? previousEnergy : DEFAULT_CONTEXT_MAP.neutral_energy;
    const next = typeof nextEnergy === 'number' ? nextEnergy : prev;
    const delta = Math.abs(next - prev);
    if (fadeMode === 'adaptive') {
      // Continuous smooth mapping from energy delta [0.05..0.65] -> [10000..3000] ms (rounded to 100ms)
      const norm = clamp((delta - 0.05) / 0.60, 0, 1);
      const ms = policy.gradual_fade_ms - norm * (policy.gradual_fade_ms - policy.sudden_fade_ms);
      return Math.round(ms / 100) * 100;
    }
    return delta >= policy.sudden_energy_delta_threshold
      ? policy.sudden_fade_ms
      : policy.gradual_fade_ms;
  }

  /**
   * Multi-feature content-based track scorer with real-time learned profile adjustments.
   */
  function scoreTrack(track, profile, target, options = {}) {
    const learned = options.learned || {};
    const currentTrack = options.currentTrack || null;
    const recentTrackIds = Array.isArray(options.recentTrackIds) ? options.recentTrackIds : [];

    // 1. Preference fit: style + genre + timbre + language (incorporating online learned deltas)
    const baseStyle = (profile && profile.styles && profile.styles[track.style]) || 0.2;
    const styleDelta = (learned.styleDeltas && learned.styleDeltas[track.style]) || 0;
    const styleScore = clamp(baseStyle + styleDelta, 0.05, 1.0);

    let genreScore = styleScore;
    if (Array.isArray(track.genres) && track.genres.length > 0) {
      const preferredGenres = new Set((profile && profile.preferred_genres) || []);
      let sum = 0;
      for (const g of track.genres) {
        const baseG = preferredGenres.has(g) ? 1.0 : 0.35;
        const deltaG = (learned.genreDeltas && learned.genreDeltas[g]) || 0;
        sum += clamp(baseG + deltaG, 0.05, 1.0);
      }
      genreScore = sum / track.genres.length;
    }

    const lang = track.language || 'instrumental';
    const baseLang = (profile && profile.languages && typeof profile.languages[lang] === 'number')
      ? profile.languages[lang]
      : 1.0;
    const langDelta = (learned.languageDeltas && learned.languageDeltas[lang]) || 0;
    const langScore = clamp(baseLang + langDelta, 0.3, 1.2);

    let timbreBonus = 0;
    if (track.timbre && profile && Array.isArray(profile.preferred_timbres)) {
      timbreBonus = profile.preferred_timbres.includes(track.timbre) ? 0.06 : -0.04;
    }

    const preferenceFit = round4(clamp((0.6 * styleScore + 0.4 * genreScore + timbreBonus) * clamp(langScore, 0.5, 1.15), 0, 1));

    // 2. Context energy fit (with optional learned energy bias from Like/Skip)
    const energyBias = typeof learned.energyBias === 'number' ? learned.energyBias : 0;
    const adjustedTarget = clamp(target + energyBias, 0.05, 0.98);
    const contextFit = round4(clamp(1 - Math.abs(track.energy - adjustedTarget), 0, 1));

    // 3. Transition smoothness (crossfade compatibility with currentTrack)
    let transitionFit = 0.75;
    if (currentTrack) {
      let smooth = 0.75;
      if (typeof currentTrack.bpm === 'number' && typeof track.bpm === 'number') {
        const bpmDiff = Math.abs(currentTrack.bpm - track.bpm);
        smooth = clamp(1 - bpmDiff / 70, 0.25, 1.0);
      } else {
        // Use provisional vocal density & timbre compatibility when BPM is unmeasured
        if (currentTrack.vocal_density === 'dense' && track.vocal_density === 'dense') {
          smooth -= 0.18; // avoid heavy vocal-on-vocal overlap
        } else if (track.vocal_density === 'sparse' || currentTrack.vocal_density === 'sparse') {
          smooth += 0.15;
        }
        if (currentTrack.timbre && track.timbre && currentTrack.timbre === track.timbre) {
          smooth += 0.08;
        }
      }
      transitionFit = round4(clamp(smooth, 0, 1));
    }

    // 4. Novelty / anti-repeat decay based on recent play history
    let noveltyFit = 1.0;
    let recentCooldown = 0;
    const recIdx = recentTrackIds.indexOf(track.id);
    if (recIdx !== -1) {
      // Most recently played gets strongest penalty; decays over last 5 tracks
      noveltyFit = round4(clamp(0.25 + recIdx * 0.18, 0.25, 0.95));
      recentCooldown = round4(Math.max(0, 0.22 - recIdx * 0.045));
    }

    // 5. Direct per-track Like/Skip feedback bias + extreme context-energy mismatch guard
    const trackFeedback = (learned.trackDeltas && learned.trackDeltas[track.id]) || 0;
    const energyGap = Math.abs(track.energy - adjustedTarget);
    const mismatchPenalty = energyGap > 0.20 ? round4(1.8 * (energyGap - 0.20)) : 0;

    const totalScore = round4(
      SCORE_WEIGHTS.preference * preferenceFit +
      SCORE_WEIGHTS.context * contextFit +
      SCORE_WEIGHTS.transition * transitionFit +
      SCORE_WEIGHTS.novelty * noveltyFit +
      trackFeedback -
      mismatchPenalty -
      recentCooldown
    );

    return {
      ...track,
      total_score: totalScore,
      preference_fit: preferenceFit,
      context_fit: contextFit,
      transition_fit: transitionFit,
      novelty_fit: noveltyFit,
      feedback_delta: round4(trackFeedback),
      target_energy: round4(adjustedTarget),
      score_breakdown: {
        preference: preferenceFit,
        context: contextFit,
        transition: transitionFit,
        novelty: noveltyFit,
        feedback: round4(trackFeedback)
      }
    };
  }

  /**
   * Ranks candidate tracks using multi-feature content scoring + optional real-time feedback state.
   */
  function rank(catalog, profile, contextUpdate, excluded = [], contextMap, fallbackEnergy, options = {}) {
    validateContextUpdate(contextUpdate);
    const cfg = contextMap || DEFAULT_CONTEXT_MAP;
    const computed = targetEnergy(contextUpdate, cfg);
    const target = computed !== null
      ? computed
      : (typeof fallbackEnergy === 'number' ? fallbackEnergy : cfg.neutral_energy);

    return catalog
      .filter(t => !excluded.includes(t.id))
      .map(t => scoreTrack(t, profile, target, options))
      .sort((a, b) =>
        b.total_score - a.total_score ||
        b.preference_fit - a.preference_fit ||
        b.context_fit - a.context_fit ||
        a.id.localeCompare(b.id)
      );
  }

  function fadeCurves(n = 1025) {
    const outgoing = new Float32Array(n);
    const incoming = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = i / (n - 1);
      outgoing[i] = Math.cos(x * Math.PI / 2);
      incoming[i] = Math.sin(x * Math.PI / 2);
    }
    outgoing[n - 1] = 0;
    incoming[0] = 0;
    incoming[n - 1] = 1;
    return { outgoing, incoming };
  }

  const api = {
    ALLOWED_ACTIVITIES,
    ALLOWED_CHANGE_STATES,
    SCORE_WEIGHTS,
    DEFAULT_CONTEXT_MAP,
    eventKey,
    validateContextUpdate,
    validateCrossfadeCommand,
    resolveSceneEnergy,
    resolveSoundNudge,
    targetEnergy,
    selectFadeMs,
    scoreTrack,
    rank,
    fadeCurves
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.CadenceCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
