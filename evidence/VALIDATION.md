# Cadence Member C Validation Summary (Weeks 2–4)

This document separates **automated verification executed in this build** from **physical device/browser checks** that still require your demo laptop and headphones.

## Automated Checks Verified

1. **Contract & Ranking Unit Tests (`tests/test_core.js`):** Validates strict `context_update.schema.json` and `crossfade_command.schema.json` rules (including null/stale streams and rejection of malformed fields), Places365/YAMNet energy mapping, contrasting two-profile rankings, automatic sudden (3000 ms) vs. gradual (10000 ms) fade selection, and constant-power cosine/sine envelopes.
2. **Recommender State Machine Tests (`tests/test_recommender.js`):** Verifies 0 crossfades on stable/candidate sequences, exact 1 crossfade per confirmed `(session_id, event_id)` pair under duplicate retries, cross-session event_id isolation, profile switching without interrupting active playback, and optional rapid-change cooldown.
3. **Simulated Browser Player Tests (`tests/test_player.js`):** Exercises actual `backend/music/player.js` with a fake DOM and AudioContext clock for start, 3 s / 10 s crossfade overlap, playback-layer `(session_id, event_id)` deduplication, and stop interruption.
4. **Live Localhost HTTP + SSE Integration Test (`tests/test_http_integration.js`):** Starts `backend/music/server.js` on an ephemeral localhost port, connects a live SSE subscriber, replays `stable_session.json` and `confirmed_transition.json`, verifies HTTP 400 on malformed payloads, verifies exact SSE command push counts, and verifies `/playback-ack` and `/logs`.
5. **Week 4 Reliability Evaluation (`tests/run_week4_eval.js`):** Repeats stable and confirmed-transition sessions across both profiles and writes `evidence/week4_evaluation_report.json` and `evidence/WEEK4_EVALUATION.md`.
6. **Offline Numerical Audio Checks (`tests/check_audio.py`):** Validates all 10 WAV files and checks 4 contrasting track pairs at both 3 s and 10 s overlap durations for zero silence gaps and zero PCM clipping (`evidence/audio_checks.json`).

## Remaining Manual Laptop / Hardware Checks (Not Verified in Sandbox)

- Opening `http://127.0.0.1:8765/` (and offline `index.html`) in Chrome or Edge on the demo laptop and listening on physical headphones/speakers for audible continuity, volume balance, and zero glitches.
- Clicking **Start recording** / **Stop recording and save** to confirm `.webm` MediaRecorder export and `cadence-playback-log.json` download in your browser.
- Running a live end-to-end walkthrough with Member A's Places365/YAMNet inference script posting real wearable `context_update` packets to `POST http://127.0.0.1:8765/context-update`.
