# Cadence · Member C (Weeks 2–4: Music Planning, Integration & Evaluation)

Course **4764** · Wearable Computing Final Project · Member C deliverable.

This package extends the Week 1 standalone prototype to complete Member C's **Week 2** (independent recommendation/queue/fade modules), **Week 3** (live local HTTP + SSE handshake with Member A/B under `Cadence Model and Interface Specification v1`), and **Week 4** (reliability evaluation harness, multi-pair audio verification, and two-user demo rehearsal overlay).

---

## 1. Contract Handshake (with Member A & Member B)

Member C strictly implements the two downstream contracts defined in `Cadence Model and Interface Specification (Version 1)`:

1. **Inference → Recommendation (`schemas/context_update.schema.json`)**
   - Required fields: `session_id`, `sample_id`, `observed_at_ms` (integer ms), `scene` (`null` or `{label, score}`), `sound_events` (`null` or array of `{label, score}`), `activity` (`stationary | walking | running | unknown`), `change` (`{state: "stable" | "candidate" | "confirmed", event_id?}`).
   - **Stable / Candidate behavior:** Updates internal context state and revises the provisional queue (with hysteresis anti-churn), **never** triggers a crossfade.
   - **Confirmed behavior:** Requires non-empty `change.event_id`. Deduplicated strictly by the `(session_id, event_id)` pair so retrying a confirmed event produces **at most one** crossfade.
   - **Null / Stale streams:** `scene: null`, `sound_events: null`, and `activity: "unknown"` are handled gracefully without crashing or churning the queue.

2. **Recommendation → Playback (`schemas/crossfade_command.schema.json`)**
   - Payload: `{"session_id", "event_id", "to_track_id", "fade_ms"}`.
   - Playback deduplicates again by `(session_id, event_id)`, preloads the incoming track, executes a constant-power cosine/sine crossfade on one `AudioContext` clock, and logs actual start/duration/outcome under the same `(session_id, event_id)`.

3. **Places365 / YAMNet Mapping & Fade Duration Policy (`backend/music/context_map.json`)**
   - Configurable mapping from Places365 scene labels (e.g. `outdoor_street`, `quiet_indoor`, `library`, `gym`) and YAMNet sound candidates (`traffic`, `footsteps`, `silence`, etc.) to target energy in `[0, 1]`.
   - Automatic `fade_ms` mode: large energy jump (`>= 0.30`) uses a **3000 ms** sudden crossfade; smaller shift uses a **10000 ms** gradual crossfade. Fixed `3000 ms` and `10000 ms` manual overrides remain selectable in the UI and via `POST /profile`.

---

## 2. Quick Start

### Option A: Live HTTP + SSE Integration Mode (Recommended for Week 3–4 Team Handshake)

Requires Node.js (zero `npm install` needed):

```bash
node backend/music/server.js
```

1. Open `http://127.0.0.1:8765/` in Chrome or Edge.
2. Click **Start playback** (the top badge will show `Mode: Live HTTP + SSE Connected`).
3. Have Member A/B's inference pipeline POST `context_update.schema.json` packets to:
   - `POST http://127.0.0.1:8765/context-update`
4. Or replay the included ordered fixtures from a second terminal:
   ```bash
   node scripts/replay_fixture.js samples/fixtures/stable_session.json --url http://127.0.0.1:8765 --delay-ms 300
   node scripts/replay_fixture.js samples/fixtures/confirmed_transition.json --url http://127.0.0.1:8765 --delay-ms 500
   ```

### HTTP API Summary

| Method & Path | Purpose |
|---|---|
| `GET /health` | Health & v1 schema handshake check |
| `GET /state` | Current profile, active track, target energy, provisional queue, queue revision |
| `GET /events` | Server-Sent Events stream pushing `state_sync`, `context_update`, `crossfade_command` to the browser player |
| `POST /context-update` | Primary intake from Member A/B inference (`context_update.schema.json`) |
| `POST /crossfade-command` | Direct playback command intake (`crossfade_command.schema.json`) |
| `POST /profile` | Update listener profile (`{"profile": "atmospheric" \| "energetic"}`) and/or `{"fade_mode": "auto" \| 3000 \| 10000}` |
| `POST /playback-ack` | Browser player posts scheduled/completed timing and outcome logs |
| `GET /logs` | Export combined recommender, playback, and server logs |
| `POST /reset` | Reset session state cleanly between evaluation runs or demo filming takes |

### Option B: Standalone Offline Mode (No Server Needed)

Double-click `index.html` directly in Chrome or Edge. All 10 synthetic test tracks are embedded in `backend/music/data.js`.

---

## 3. Unified Inference + Recommendation/Playback Integration

The standalone inference subsystem (Places365 ResNet-18 + YAMNet v1) is integrated under `backend/inference/`, with the upstream `schemas/sensor_sample.schema.json` contract placed alongside `schemas/context_update.schema.json` and `schemas/crossfade_command.schema.json`.

### Stream Saved Inference Output Into the Live Music Server (No Model Weights Required)

1. Start the music server:
   ```bash
   node backend/music/server.js
   ```
2. Open `http://127.0.0.1:8765/` and click **Start playback**.
3. Replay the verified inference output JSONL via the zero-dependency Python bridge:
   ```bash
   python scripts/bridge_inference.py --input backend/inference/cadence_inference_example_output.jsonl --url http://127.0.0.1:8765 --delay-ms 750 --reset --retry-confirmed
   ```

### Stream Live Model Inference Directly Into the Music Server

With `backend/inference/requirements.txt` installed and the Places365 checkpoint available, either post directly with `--post-url`:

```bash
python backend/inference/cadence_inference.py \
  --input backend/inference/cadence_inference_example.jsonl \
  --media-root /path/to/pilot \
  --places-weights /path/to/resnet18_places365.pth.tar \
  --cache /path/to/cache \
  --post-url http://127.0.0.1:8765/context-update
```

Or pipe stdout JSONL through `scripts/bridge_inference.py`:

```bash
python backend/inference/cadence_inference.py --media-root /path/to/pilot --places-weights /path/to/resnet18_places365.pth.tar \
  | python scripts/bridge_inference.py --url http://127.0.0.1:8765
```

---

## 4. Running All Automated Checks

From the `Cadence_4764_C/` directory:

```bash
node tests/test_core.js
node tests/test_recommender.js
node tests/test_player.js
node tests/test_http_integration.js
node tests/test_inference_to_music_integration.js
node tests/run_week4_eval.js
python tests/check_audio.py
```

---

## 4. Managing Audio Assets (Synthetic vs. Real Local Songs)

- `scripts/bundle_demo.py` bundles `catalog.json`, `profiles.json`, `context_map.json`, sample events, and audio files into `backend/music/data.js` **without overwriting audio files**.
- `scripts/generate_catalog.py` is only needed if you intentionally want to regenerate the 10 synthetic WAV test tracks.
- `scripts/import_audio.py` inspects any DRM-free local WAV file (duration, sample rate, RMS/peak dBFS) and registers it in `backend/music/catalog.json`.
- You can also audition local DRM-free audio files directly in `index.html` using the **Audition Local Audio File** picker.
- **Note on Apple Music:** Streaming tracks saved in Apple Music are DRM-protected (FairPlay) and cannot be exported as raw local WAV/MP3 files for Web Audio decoding or course video licensing. To replace synthetic test tracks with real songs, use DRM-free local audio files whose course-demo/video use is cleared.

---

## 5. Recommended Save Location

Save the extracted `Cadence_4764_C` folder inside:
`C:\Users\txb08\iCloudDrive\Desktop\4764\Final_Project`
