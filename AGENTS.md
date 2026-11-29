# Cadence Member C — Workspace Rules & Handoff for Antigravity

## 1. Project Identity & Ownership
- **Course / Project ID:** `4764` (never use stale `4765`).
- **Role:** Member C — Music planning, multi-feature recommendation, real-time feedback learning, provisional queue, audio playback, equal-power crossfades, and evaluation logging.
- **Language Policy:** Write all code, comments, UI labels, JSON schemas, tests, and documentation in **English**. Chinese song titles and Chinese artist names (in `backend/music/catalog_30_shortlist.json`) may remain in Chinese.
- **Coding Style:** Keep the codebase straightforward, undergraduate-readable, zero-npm-dependency JavaScript (Node.js built-ins + Web Audio API) and Python standard library only.

## 2. Locked Interface Contracts (Member A/B ↔ Member C)
Never break these v1 schemas defined in `Cadence Model and Interface Specification (Version 1)`:
- **Inference → Recommendation:** `schemas/context_update.schema.json`
  - Required: `session_id`, `sample_id`, `observed_at_ms` (integer >= 0), `scene` (`null` or `{label, score}`), `sound_events` (`null` or array of unique `{label, score}`), `activity` (`stationary | walking | running | unknown`), `change` (`{state: "stable" | "candidate" | "confirmed", event_id?}`).
  - Only `change.state === "confirmed"` may carry a non-empty `event_id`.
  - Deduplicate strictly by `(session_id, event_id)` in both `recommender.js` and `player.js`.
  - Handle `scene: null`, `sound_events: null`, and `activity: "unknown"` gracefully without crashing or triggering false crossfades.
- **Recommendation → Playback:** `schemas/crossfade_command.schema.json`
  - Required: `session_id`, `event_id`, `to_track_id`, `fade_ms` (integer `1..30000`).
- **Live Local HTTP + SSE Server (`backend/music/server.js`, default port `8765`):**
  - `GET /health`, `GET /state`, `GET /events` (SSE), `POST /context-update`, `POST /crossfade-command`, `POST /profile`, `POST /feedback`, `POST /catalog-mode`, `POST /reset-learning`, `GET /compare`, `POST /playback-ack`, `GET /logs`, `POST /reset`.

## 3. Architecture & Key Guardrails
- **Dual Catalogs:**
  - `playable_10` (`backend/music/catalog.json`): 10 synthetic WAV tracks in `samples/audio/` (plus any user-loaded local DRM-free audio).
  - `shortlist_30` (`backend/music/catalog_30_shortlist.json`): 30 Chinese/English shortlisted songs with provisional human tags (`metadata_basis` is provisional, never fabricate measured BPM/loudness).
- **Audio Bundling Caution:** Run `python3 scripts/bundle_demo.py` to rebuild `backend/music/data.js` after editing JSON metadata. **Never** run `scripts/generate_catalog.py` unless intentionally regenerating synthetic WAVs.
- **Standalone + Live Parity:** `index.html` must continue to work both offline (`file://`) and connected to `http://127.0.0.1:8765/`.

## 4. Verification Commands (Run After Any Change)
```bash
python3 scripts/bundle_demo.py
node tests/test_core.js
node tests/test_recommender.js
node tests/test_player.js
node tests/test_http_integration.js
node tests/run_week4_eval.js
python3 tests/check_audio.py
```

## 5. Honest Current Status
- **Verified (automated):** All 6 automated suites above pass (v1 schema validation, Places365/YAMNet energy mapping, multi-feature scoring + Like/Skip learning, `(session_id, event_id)` deduplication, live localhost HTTP+SSE handshake, Week 4 repeated evaluation, and offline WAV overlap checks).
- **Still requires manual local verification:** Real browser speaker/headphone playback and MediaRecorder `.webm` export on the demo laptop, plus live end-to-end handshake with Member A/B's inference pipeline and wearable hardware.
