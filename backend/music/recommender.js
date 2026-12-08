// Stateful Cadence Recommendation Engine (Member C).
// Features:
// - Strict context_update.schema.json -> crossfade_command.schema.json contract
// - Multi-catalog switching: playable_10 (local WAVs) <-> shortlist_30 (100-song CN/EN) <-> shortlist_180 (180-song balanced full)
// - Multi-feature scoring (preference, context energy, transition smoothness, novelty)
// - Real-time Like/Skip feedback learning per listener profile
// - Anti-churn provisional queue + (session_id, event_id) deduplication
(function (root) {
  'use strict';

  const Core = (typeof module !== 'undefined' && module.exports)
    ? require('./core.js')
    : root.CadenceCore;

  function clamp(v, min, max) {
    return Math.min(max, Math.max(min, v));
  }

  function createEmptyLearningState() {
    return {
      styleDeltas: {},
      genreDeltas: {},
      languageDeltas: {},
      trackDeltas: {},
      energyBias: 0,
      likes: 0,
      skips: 0,
      history: []
    };
  }

  class CadenceRecommender {
    constructor({
      catalog,
      shortlistCatalog = null,
      fullCatalog = null,
      profiles,
      contextMap,
      initialProfile = 'atmospheric',
      fadeMode = 'auto',
      catalogMode = 'playable_10',
      compatibilityMatrix = null
    }) {
      if (!Array.isArray(catalog) || catalog.length < 2) {
        throw new Error('Playable catalog must contain at least 2 tracks');
      }
      if (!profiles || !profiles[initialProfile]) {
        throw new Error(`Unknown initial profile: ${initialProfile}`);
      }
      const shortlist100 = Array.isArray(shortlistCatalog) && shortlistCatalog.length >= 2 ? shortlistCatalog : catalog;
      this.catalogs = {
        playable_10: catalog,
        shortlist_30: shortlist100,
        shortlist_180: Array.isArray(fullCatalog) && fullCatalog.length >= 2 ? fullCatalog : shortlist100
      };
      this.catalogMode = this.catalogs[catalogMode] ? catalogMode : 'playable_10';
      this.profiles = profiles;
      this.contextMap = contextMap || Core.DEFAULT_CONTEXT_MAP;
      this.queueSize = (this.contextMap.queue_policy && this.contextMap.queue_policy.queue_size) || 5;
      this.hysteresisEpsilon = (this.contextMap.queue_policy && this.contextMap.queue_policy.hysteresis_energy_epsilon) || 0.05;
      this.minCooldownMs = (this.contextMap.queue_policy && this.contextMap.queue_policy.min_confirmed_cooldown_ms) || 0;

      this.profileId = initialProfile;
      this.fadeMode = fadeMode;
      this.compatibilityMatrix = compatibilityMatrix || null;
      this.learningByProfile = {};
      for (const pid of Object.keys(profiles)) {
        this.learningByProfile[pid] = createEmptyLearningState();
      }
      this.reset();
    }

    get catalog() {
      return this.catalogs[this.catalogMode];
    }

    getLearnedState(profileId = this.profileId) {
      if (!this.learningByProfile[profileId]) {
        this.learningByProfile[profileId] = createEmptyLearningState();
      }
      return this.learningByProfile[profileId];
    }

    reset() {
      this.currentTrackId = null;
      this.recentTrackIds = [];
      this.lastTargetEnergy = this.contextMap.neutral_energy;
      this.lastConfirmedEnergy = this.contextMap.neutral_energy;
      this.lastContext = null;
      this.provisionalQueue = [];
      this.queueRevision = 0;
      this.seenConfirmed = new Set();
      this.lastTransitionObservedMs = new Map();
      this.logs = [];
      this._refreshQueue(this.lastTargetEnergy, true);
    }

    resetLearning(profileId = this.profileId) {
      this.learningByProfile[profileId] = createEmptyLearningState();
      this._refreshQueue(this.lastTargetEnergy, true);
      this._log({
        action: 'learning_reset',
        profile: profileId,
        queue_revision: this.queueRevision,
        outcome: 'completed'
      });
      return this.getState();
    }

    _log(entry) {
      const record = {
        timestamp_utc: new Date().toISOString(),
        component: 'recommender',
        ...entry
      };
      this.logs.push(record);
      return record;
    }

    _findTrack(trackId) {
      return this.catalog.find(t => t.id === trackId) || null;
    }

    _recordRecent(trackId) {
      if (!trackId) return;
      this.recentTrackIds = [trackId, ...this.recentTrackIds.filter(id => id !== trackId)].slice(0, 5);
    }

    setCompatibilityMatrix(matrix) {
      this.compatibilityMatrix = matrix || null;
      this._refreshQueue(this.lastTargetEnergy, true);
      return this.getState();
    }

    reviseQueue() {
      this._recordRecent(this.currentTrackId);
      this._refreshQueue(this.lastTargetEnergy, true);
      return this.getState();
    }

    _rankForEnergy(energy, excluded, profileId = this.profileId) {
      const profile = this.profiles[profileId];
      const currentTrack = this._findTrack(this.currentTrackId);
      const learned = this.getLearnedState(profileId);
      const compatRow = (this.compatibilityMatrix && currentTrack && this.compatibilityMatrix[currentTrack.id]) || null;
      return this.catalog
        .filter(t => !excluded.includes(t.id))
        .map(t => {
          const scored = Core.scoreTrack(t, profile, energy, {
            learned,
            currentTrack,
            recentTrackIds: this.recentTrackIds
          });
          if (compatRow && typeof compatRow[t.id] === 'number') {
            const clapCompat = compatRow[t.id];
            // Replace heuristic transition term with measured CLAP + BPM + spectral compatibility
            const oldSmooth = (scored.score_breakdown && scored.score_breakdown.transition) || 0.75;
            scored.total_score = Number((scored.total_score - 0.14 * oldSmooth + 0.14 * clapCompat).toFixed(4));
            scored.compatibility_score = clapCompat;
            if (scored.score_breakdown) {
              scored.score_breakdown.transition = Number(clapCompat.toFixed(4));
            }
          }
          return scored;
        })
        .sort((a, b) =>
          b.total_score - a.total_score ||
          b.preference_fit - a.preference_fit ||
          b.context_fit - a.context_fit ||
          a.id.localeCompare(b.id)
        );
    }

    _refreshQueue(targetEnergy, force = false) {
      const excluded = this.currentTrackId ? [this.currentTrackId] : [];
      const ranked = this._rankForEnergy(targetEnergy, excluded);
      const nextQueue = ranked.slice(0, this.queueSize);
      const prevIds = this.provisionalQueue.map(t => t.id).join(',');
      const nextIds = nextQueue.map(t => t.id).join(',');
      if (force || prevIds !== nextIds) {
        this.provisionalQueue = nextQueue;
        this.queueRevision += 1;
        return true;
      }
      return false;
    }

    setCatalogMode(mode) {
      if (!this.catalogs[mode]) {
        throw new Error(`Unknown catalog mode: ${mode}. Use "playable_10", "shortlist_30", or "shortlist_180".`);
      }
      this.catalogMode = mode;
      this.currentTrackId = null;
      this.recentTrackIds = [];
      this.selectInitialTrack();
      this._log({
        action: 'catalog_mode_change',
        profile: this.profileId,
        catalog_mode: mode,
        queue_revision: this.queueRevision,
        outcome: 'completed'
      });
      return this.getState();
    }

    selectInitialTrack(contextUpdate) {
      let energy = this.lastTargetEnergy;
      if (contextUpdate) {
        Core.validateContextUpdate(contextUpdate);
        const computed = Core.targetEnergy(contextUpdate, this.contextMap);
        if (computed !== null) energy = computed;
      }
      const ranked = this._rankForEnergy(energy, []);
      const chosen = ranked[0];
      this.currentTrackId = chosen.id;
      this._recordRecent(chosen.id);
      this.lastTargetEnergy = energy;
      this.lastConfirmedEnergy = energy;
      this._refreshQueue(energy, true);
      this._log({
        action: 'initial_track_selected',
        profile: this.profileId,
        to_track_id: chosen.id,
        queue_revision: this.queueRevision,
        outcome: 'scheduled'
      });
      return chosen;
    }

    setProfile(profileId) {
      if (!this.profiles[profileId]) {
        throw new Error(`Unknown profile: ${profileId}`);
      }
      this.profileId = profileId;
      this._refreshQueue(this.lastTargetEnergy, true);
      this._log({
        action: 'profile_change',
        profile: this.profileId,
        from_track_id: this.currentTrackId,
        queue_revision: this.queueRevision,
        outcome: 'scheduled'
      });
      return this.getState();
    }

    setFadeMode(mode) {
      if (mode === 'auto' || mode === 'adaptive') {
        this.fadeMode = mode;
      } else {
        const parsed = Number(mode);
        const policy = this.contextMap.fade_policy;
        if (!Number.isInteger(parsed) || parsed < policy.min_fade_ms || parsed > policy.max_fade_ms) {
          throw new Error(`Invalid fade mode: ${mode}. Use "auto" or integer ms in [${policy.min_fade_ms}, ${policy.max_fade_ms}].`);
        }
        this.fadeMode = parsed;
      }
      this._log({
        action: 'fade_mode_change',
        profile: this.profileId,
        planned_fade_ms: typeof this.fadeMode === 'number' ? this.fadeMode : null,
        outcome: 'scheduled'
      });
      return this.getState();
    }

    /**
     * Real-time interactive feedback learning (Like / Skip).
     * Updates style, genre, language, energy bias, and per-track weights for the active profile.
     */
    recordFeedback(trackId, action) {
      if (action !== 'like' && action !== 'skip') {
        throw new Error('Feedback action must be "like" or "skip"');
      }
      const track = this._findTrack(trackId);
      if (!track) {
        throw new Error(`Track not found in active catalog (${this.catalogMode}): ${trackId}`);
      }

      const learned = this.getLearnedState();
      const sign = action === 'like' ? 1 : -1;
      const lrStyle = 0.08;
      const lrGenre = 0.10;
      const lrLang = 0.06;
      const lrEnergy = 0.12;

      // Update style weight delta
      const prevStyle = learned.styleDeltas[track.style] || 0;
      learned.styleDeltas[track.style] = Number(clamp(prevStyle + sign * lrStyle, -0.35, 0.35).toFixed(4));

      // Update genre deltas (for 30-song shortlist and tagged real songs)
      if (Array.isArray(track.genres)) {
        for (const g of track.genres) {
          const prevG = learned.genreDeltas[g] || 0;
          learned.genreDeltas[g] = Number(clamp(prevG + sign * lrGenre, -0.4, 0.4).toFixed(4));
        }
      }

      // Update language weight delta
      const lang = track.language || 'instrumental';
      const prevL = learned.languageDeltas[lang] || 0;
      learned.languageDeltas[lang] = Number(clamp(prevL + sign * lrLang, -0.25, 0.25).toFixed(4));

      // Nudge energy bias toward liked track energy (or away from skipped track energy)
      const energyDiff = track.energy - this.lastTargetEnergy;
      learned.energyBias = Number(clamp(learned.energyBias + sign * lrEnergy * energyDiff, -0.22, 0.22).toFixed(4));

      // Direct per-track boost/penalty (keep positive boost modest so Like generalizes to similar tracks instead of ping-ponging)
      const prevTrack = learned.trackDeltas[track.id] || 0;
      const stepTrack = action === 'like' ? 0.04 : -0.24;
      learned.trackDeltas[track.id] = Number(clamp(prevTrack + stepTrack, -0.45, 0.08).toFixed(4));

      if (action === 'like') learned.likes += 1;
      else learned.skips += 1;

      const event = {
        timestamp_utc: new Date().toISOString(),
        track_id: track.id,
        title: track.title,
        action,
        profile: this.profileId,
        catalog_mode: this.catalogMode
      };
      learned.history.push(event);
      if (learned.history.length > 20) learned.history.shift();

      this._refreshQueue(this.lastTargetEnergy, true);
      this._log({
        action: `feedback_${action}`,
        profile: this.profileId,
        to_track_id: track.id,
        queue_revision: this.queueRevision,
        outcome: 'completed'
      });

      return {
        accepted: true,
        feedback: event,
        learned: learned,
        state: this.getState()
      };
    }

    /**
     * Compares Top-3 recommendations for both profiles under the current or supplied context.
     */
    compareProfiles(contextUpdate) {
      let energy = this.lastTargetEnergy;
      if (contextUpdate) {
        Core.validateContextUpdate(contextUpdate);
        const computed = Core.targetEnergy(contextUpdate, this.contextMap);
        if (computed !== null) energy = computed;
      }
      const comparison = {};
      for (const pid of Object.keys(this.profiles)) {
        comparison[pid] = {
          profile_name: this.profiles[pid].name,
          top_3: this._rankForEnergy(energy, [], pid).slice(0, 3)
        };
      }
      return {
        catalog_mode: this.catalogMode,
        target_energy: energy,
        profiles: comparison
      };
    }

    processContextUpdate(update) {
      const receivedMs = Date.now();
      Core.validateContextUpdate(update);
      this.lastContext = update;

      const previousEnergy = this.lastTargetEnergy;
      const computedEnergy = Core.targetEnergy(update, this.contextMap);
      const staleStream = computedEnergy === null;
      const effectiveEnergy = staleStream ? previousEnergy : computedEnergy;

      if (update.change.state !== 'confirmed') {
        let queueChanged = false;
        const energyShift = Math.abs(effectiveEnergy - previousEnergy);
        if (!staleStream && energyShift >= this.hysteresisEpsilon) {
          this.lastTargetEnergy = effectiveEnergy;
          queueChanged = this._refreshQueue(effectiveEnergy, false);
        }
        this._log({
          action: 'context_observed',
          session_id: update.session_id,
          sample_id: update.sample_id,
          event_id: null,
          observed_at_ms: update.observed_at_ms,
          profile: this.profileId,
          from_track_id: this.currentTrackId,
          queue_revision: this.queueRevision,
          response_latency_ms: Date.now() - receivedMs,
          outcome: 'ignored'
        });
        return {
          accepted: true,
          action: staleStream ? 'stale_stream_held' : (queueChanged ? 'queue_revised' : 'stable_no_op'),
          duplicate: false,
          stale_stream: staleStream,
          target_energy: this.lastTargetEnergy,
          queue_revision: this.queueRevision,
          provisional_queue: this.provisionalQueue,
          crossfade_command: null
        };
      }

      const key = Core.eventKey(update.session_id, update.change.event_id);
      if (this.seenConfirmed.has(key)) {
        this._log({
          action: 'confirmed_duplicate',
          session_id: update.session_id,
          sample_id: update.sample_id,
          event_id: update.change.event_id,
          observed_at_ms: update.observed_at_ms,
          profile: this.profileId,
          from_track_id: this.currentTrackId,
          queue_revision: this.queueRevision,
          response_latency_ms: Date.now() - receivedMs,
          outcome: 'duplicate'
        });
        return {
          accepted: true,
          action: 'duplicate_ignored',
          duplicate: true,
          stale_stream: staleStream,
          target_energy: this.lastTargetEnergy,
          queue_revision: this.queueRevision,
          provisional_queue: this.provisionalQueue,
          crossfade_command: null
        };
      }

      const prevObs = this.lastTransitionObservedMs.get(update.session_id);
      if (this.minCooldownMs > 0 && typeof prevObs === 'number' && (update.observed_at_ms - prevObs) < this.minCooldownMs) {
        this.seenConfirmed.add(key);
        this._log({
          action: 'cooldown_suppressed',
          session_id: update.session_id,
          sample_id: update.sample_id,
          event_id: update.change.event_id,
          observed_at_ms: update.observed_at_ms,
          profile: this.profileId,
          from_track_id: this.currentTrackId,
          queue_revision: this.queueRevision,
          response_latency_ms: Date.now() - receivedMs,
          outcome: 'ignored'
        });
        return {
          accepted: true,
          action: 'cooldown_suppressed',
          duplicate: false,
          stale_stream: staleStream,
          target_energy: this.lastTargetEnergy,
          queue_revision: this.queueRevision,
          provisional_queue: this.provisionalQueue,
          crossfade_command: null
        };
      }

      const excluded = this.currentTrackId ? [this.currentTrackId] : [];
      const ranked = Core.rank(
        this.catalog,
        this.profiles[this.profileId],
        update,
        excluded,
        this.contextMap,
        previousEnergy,
        {
          learned: this.getLearnedState(),
          currentTrack: this._findTrack(this.currentTrackId),
          recentTrackIds: this.recentTrackIds
        }
      );
      const nextTrack = ranked[0];
      const fadeMs = Core.selectFadeMs(this.lastConfirmedEnergy, effectiveEnergy, this.fadeMode, this.contextMap);

      const command = Core.validateCrossfadeCommand({
        session_id: update.session_id,
        event_id: update.change.event_id,
        to_track_id: nextTrack.id,
        fade_ms: fadeMs
      }, this.catalog);

      const previousTrackId = this.currentTrackId;
      this.seenConfirmed.add(key);
      this.lastTransitionObservedMs.set(update.session_id, update.observed_at_ms);
      this.currentTrackId = nextTrack.id;
      this._recordRecent(nextTrack.id);
      this.lastTargetEnergy = effectiveEnergy;
      this.lastConfirmedEnergy = effectiveEnergy;
      this._refreshQueue(effectiveEnergy, true);

      const latencyMs = Date.now() - receivedMs;
      this._log({
        action: 'crossfade_command_issued',
        session_id: command.session_id,
        sample_id: update.sample_id,
        event_id: command.event_id,
        observed_at_ms: update.observed_at_ms,
        profile: this.profileId,
        from_track_id: previousTrackId,
        to_track_id: command.to_track_id,
        queue_revision: this.queueRevision,
        planned_fade_ms: command.fade_ms,
        response_latency_ms: latencyMs,
        outcome: 'scheduled'
      });

      return {
        accepted: true,
        action: 'crossfade_issued',
        duplicate: false,
        stale_stream: staleStream,
        target_energy: this.lastTargetEnergy,
        queue_revision: this.queueRevision,
        provisional_queue: this.provisionalQueue,
        crossfade_command: command
      };
    }

    getState() {
      return {
        profile: this.profileId,
        catalog_mode: this.catalogMode,
        catalog_size: this.catalog.length,
        fade_mode: this.fadeMode,
        current_track_id: this.currentTrackId,
        recent_track_ids: this.recentTrackIds,
        target_energy: this.lastTargetEnergy,
        queue_revision: this.queueRevision,
        provisional_queue: this.provisionalQueue,
        learned: this.getLearnedState(),
        last_context: this.lastContext,
        seen_confirmed_count: this.seenConfirmed.size
      };
    }
  }

  const api = { CadenceRecommender };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.CadenceRecommenderModule = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
