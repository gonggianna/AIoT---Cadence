# Cadence

Context-aware adaptive music playback system built for **4764 AIoT (Artificial Intelligence of Things)**.

Cadence uses a wearable **Seeed XIAO ESP32-S3 Sense** to capture surroundings (camera snapshots and short microphone clips), runs **SigLIP-2 / Places365** and **YAMNet** on a **Raspberry Pi 4B (8 GB)** edge node to detect sustained environmental changes, re-ranks a personalized upcoming song queue, and streams smooth Web Audio crossfades directly to a mobile browser controller.

For step-by-step installation and run instructions from scratch, see **[SETUP.md](SETUP.md)**.

---

## System Architecture

```text
+-----------------------------------+
|  1. Wearable Hardware             |   Wi-Fi AP: "Cadence-Media"
|  Seeed XIAO ESP32-S3 Sense        |   GET /health, /snapshot.jpg, /mic.wav
|  (CadenceMedia.ino)               |
+-----------------+-----------------+
                  |  scripts/capture_esp32.py
                  v  (sensor_sample.schema.json JSONL)
+-----------------------------------+
|  2. Context Inference             |   Places365 ResNet-18 (scenes)
|  backend/inference/               |   YAMNet v1 (sound events)
|  (cadence_inference.py)           |   Persistence filter: stable / candidate / confirmed
+-----------------+-----------------+
                  |  --post-url or scripts/bridge_inference.py
                  v  (POST /context-update, context_update.schema.json)
+-----------------------------------+
|  3. Music Recommendation & Player |   Multi-feature ranking + Like/Skip learning
|  backend/music/ + index.html      |   HTTP + SSE server (127.0.0.1:8765)
|  (server.js, recommender.js,      |   Web Audio loudness matching, smart cue points,
|   player.js)                      |   Soft Reverb Wash / EQ / Beat-Matched transitions
+-----------------------------------+
```

Three JSON Schemas in `schemas/` define the exact boundaries between stages so each subsystem can be developed, mocked, and tested independently:
1. `schemas/sensor_sample.schema.json` — Hardware → Inference
2. `schemas/context_update.schema.json` — Inference → Recommendation
3. `schemas/crossfade_command.schema.json` — Recommendation → Playback

---

## Repository Structure

```text
.
├── CadenceMedia.ino                 # ESP32-S3 Sense firmware (camera + PDM mic HTTP server over Wi-Fi AP)
├── index.html                       # Browser player, context editor, profile comparison & recording UI
├── README.md                        # Project overview, architecture, and subsystem manual
├── SETUP.md                         # Step-by-step setup and full end-to-end runbook
├── backend/
│   ├── inference/                   # Frozen Places365 + YAMNet inference pipeline (Python)
│   │   ├── cadence_inference.py     # JSONL stream processor with scene persistence & optional HTTP POST
│   │   ├── cadence_models.py        # Places365 ResNet-18 & YAMNet v1 wrappers + label mappings
│   │   ├── cadence_media_smoke.py   # End-to-end media smoke test harness
│   │   ├── cadence_inference_acceptance.py
│   │   └── requirements.txt
│   └── music/                       # Zero-dependency Node.js + Web Audio music engine
│       ├── server.js                # Local HTTP + SSE server (default port 8765)
│       ├── core.js                  # Schema validation, energy mapping, fade curves
│       ├── recommender.js           # Multi-feature scorer, provisional queue, Like/Skip learning, dedup
│       ├── player.js                # Web Audio playback, loudness norm, cue detection & transitions
│       ├── catalog.json             # 10 built-in synthetic test tracks
│       ├── catalog_30_shortlist.json# 30 CN/EN shortlist songs (metadata + auto-bound local MP3s)
│       ├── context_map.json         # Scene/sound/activity -> target energy [0, 1] & fade policy
│       ├── profiles.json            # Two contrasting listener profiles (atmospheric vs. energetic)
│       └── data.js                  # Embedded bundle for offline file:// playback
├── schemas/                         # Strict JSON Schema v1 contracts + playback log schema
├── scripts/
│   ├── capture_esp32.py             # Polls ESP32 /snapshot.jpg & /mic.wav -> sensor_sample JSONL
│   ├── bridge_inference.py          # Streams context_update JSONL -> POST /context-update
│   ├── replay_fixture.js            # Replays saved context_update fixture arrays to the server
│   ├── bundle_demo.py               # Rebuilds backend/music/data.js after metadata edits
│   ├── import_audio.py              # Inspects local WAV files (RMS/peak/duration) for catalog entry
│   └── evaluate_logs.py             # Summarizes exported playback/evaluation logs
├── samples/
│   ├── audio/                       # 10 synthetic WAV test tracks (track_01.wav .. track_10.wav)
│   ├── events/                      # Single-shot sample context_update payloads
│   └── fixtures/                    # Ordered test sessions (stable, confirmed transition, two-user demo)
├── tests/                           # 8 automated test suites (unit, HTTP+SSE, inference bridge, ESP32 E2E, audio)
└── evidence/                        # Automated evaluation reports and offline WAV overlap checks
```

---

## How Each Subsystem Works

### 1. Wearable Hardware (`CadenceMedia.ino` + `scripts/capture_esp32.py`)
- **Firmware:** Runs on a Seeed XIAO ESP32-S3 Sense. Initializes the onboard OV2640 camera (QVGA JPEG) and PDM microphone (16 kHz, 16-bit mono WAV, 2-second clips), then creates a local Wi-Fi access point (`Cadence-Media`).
- **Endpoints:**
  - `GET /health` — reports whether camera and microphone initialized properly.
  - `GET /snapshot.jpg` — discards any stale buffered frame and captures a fresh JPEG.
  - `GET /mic.wav` — records a 2-second WAV clip on demand.
- **Laptop Capture Bridge:** `scripts/capture_esp32.py` polls the ESP32 on a fixed interval, saves each JPEG/WAV into a local session folder (`samples/live_capture/`, ignored by Git), and prints one validated `sensor_sample` JSON line per observation to `stdout`. If either sensor fails on a frame, it emits `null` for that stream instead of crashing.

### 2. Context Inference (`backend/inference/`)
- **Models:** Uses frozen pretrained **Places365 ResNet-18** for scene classification and **YAMNet v1** for audio event recognition on CPU.
- **Label Mapping:** Native model outputs are mapped in `cadence_models.py` (`SCENE_MAP` and `AUDIO_MAP`) into compact semantic labels (`quiet_indoor`, `outdoor_park`, `silence`, `speech`, `footsteps`, `rain`, `siren`, `music`) that match `backend/music/context_map.json`.
- **Change Persistence:** Single noisy frames do not trigger song changes. `cadence_inference.py` tracks each `session_id` independently and requires consecutive distinct image timestamps (`--scene-persistence`, default `2`) supporting a new scene before promoting `stable` → `candidate` → `confirmed` with a unique `event_id`.
- **Forwarding:** Passing `--post-url http://127.0.0.1:8765/context-update` sends each validated `context_update` straight to the music server while keeping clean JSONL on `stdout`.

### 3. Music Recommendation & Real-Time Playback (`backend/music/` + `index.html`)
- **Energy Mapping & Fade Policy (`context_map.json`):** Combines Places365 scene energy, YAMNet sound nudges (capped at `±0.12`), and activity state into a target energy in `[0, 1]`. Energy jumps `>= 0.30` select a **3000 ms** sudden transition; smaller shifts select a **10000 ms** gradual transition (manual 3 s / 10 s overrides are also available in the UI).
- **Multi-Feature Ranking & Real-Time Learning (`recommender.js`):**
  - Supports two contrasting listener profiles (`atmospheric` / Warm acoustic vs. `energetic` / Rhythm-forward) and two catalog modes (`playable_10` built-in WAVs vs. `shortlist_30` 30-song CN/EN pool).
  - Scores candidates on profile preference, context energy fit, transition smoothness, novelty, and live **Like / Skip** feedback adjustments.
  - Only `change.state === "confirmed"` emits a `crossfade_command`; `stable` and `candidate` updates revise the provisional queue (with hysteresis anti-churn) and never interrupt playback.
  - Both `recommender.js` and `player.js` deduplicate strictly by `(session_id, event_id)` so retried packets trigger at most one transition.
- **Web Audio Playback & Transitions (`player.js`):**
  - Automatically scans `samples/local_audio/` at server startup and binds any `shortlist_01.mp3`–`shortlist_30.mp3` files for local testing (commercial audio files are gitignored and never committed).
  - Performs ReplayGain-style RMS loudness normalization on decode, analyzes energy envelopes for optional **Smart Entry Cues** (`Clean Intro`, `Main Groove`, `Chorus / Peak`), and offers three transition styles:
    - **Soft Reverb Wash** — dissolves the outgoing track into a warm 1.8 s stereo reverb tail while the incoming track enters cleanly (default for large style/energy jumps).
    - **Smooth EQ Crossfade** — S-curve equal-power crossfade with bass swap (`220 Hz` low-shelf) and mid-range vocal ducking (`1800 Hz` peaking EQ).
    - **Beat-Matched Mix** — estimates BPM via onset autocorrelation and gently aligns tempo within `±6%` during overlap before ramping back to `1.0x`.
  - Built-in **MediaRecorder** exports `.webm` recordings alongside timestamped JSON playback logs.

---

## Local HTTP + SSE API (`backend/music/server.js`)

Default address: `http://127.0.0.1:8765`

| Method & Path | Purpose |
|---|---|
| `GET /health` | Server status, v1 contract info, active catalog size, bound local MP3 count |
| `GET /state` | Current profile, active track, target energy, provisional queue, queue revision |
| `GET /events` | Server-Sent Events stream (`state_sync`, `context_update`, `crossfade_command`) |
| `GET /local-audio-manifest` | Lists locally bound `samples/local_audio/shortlist_*.mp3` files |
| `POST /context-update` | Primary intake from inference (`context_update.schema.json`) |
| `POST /crossfade-command` | Direct playback transition command (`crossfade_command.schema.json`) |
| `POST /profile` | Switch listener profile (`atmospheric` \| `energetic`) and/or `fade_mode` (`auto` \| `3000` \| `10000`) |
| `POST /feedback` | Submit real-time `like` or `skip` feedback for a track |
| `POST /catalog-mode` | Switch between `playable_10` and `shortlist_30` |
| `POST /reset-learning` | Clear Like/Skip preference deltas for the active profile |
| `GET /compare` | Compare Top-3 rankings for both listener profiles on the current context |
| `POST /playback-ack` | Browser player posts scheduled/completed transition timings |
| `GET /logs` | Export combined recommender, playback, and server logs |
| `POST /reset` | Reset session state cleanly between runs |

---

## Raspberry Pi 4B (8 GB) Edge Deployment & Mobile Control

Cadence now runs its full processing stack directly on a **Raspberry Pi 4B (8 GB, 64-bit ARM)** edge node instead of a laptop, with a **mobile phone browser** acting as the playback & control interface:

- **Warm Multimodal Edge AI Daemon (`backend/inference/edge_daemon.py`):** Keeps **YAMNet v1**, **Places365 ResNet-18**, and **SigLIP-2 (`google/siglip2-base-patch16-224`)** resident in RAM (~2.03 GB RSS) for zero-cold-start scene & audio inference, plus live replay of captured ESP32 sessions (`POST /trigger-edge-replay`).
- **RAM-Cached Local Audio (`backend/music/server.js`):** Preloads all 30 local MP3 tracks (~173 MB) into RAM when `CACHE_AUDIO_RAM=1` is set, eliminating SD-card I/O jitter over Wi-Fi.
- **Live Edge Telemetry (`GET /system-metrics`, `GET /edge-ai-status`):** Reports Raspberry Pi RAM usage, CPU load, SoC temperature, RAM audio cache status, and loaded AI models directly to the mobile UI.
- **Mobile Player & Control UI (`index.html`, `backend/music/player.js`):** Responsive portrait layout with touch-friendly **Start**, **Next track (Crossfade)**, **Run Pi AI Replay**, **Play now** per queued song, and **Like / Skip** controls.
- **4-Core Audio DSP Feature Extraction (`scripts/analyze_audio_features.py`):** Measures real BPM, RMS energy, and spectral centroid across the 30-song shortlist on the Raspberry Pi (`evidence/measured_audio_features.json`).
- **One-Command Edge Launcher (`scripts/start_pi.sh`) & Dependencies (`backend/inference/requirements-pi.txt`):** Supports both standalone mobile playback and live ESP32 (`Cadence-Media` AP) → Pi 4B inference → mobile SSE playback.

---

## Automated Tests

All 8 test suites run with zero `npm install` required:

```bash
node tests/test_core.js
node tests/test_recommender.js
node tests/test_player.js
node tests/test_http_integration.js
node tests/test_inference_to_music_integration.js
node tests/test_esp32_to_music_e2e.js
node tests/run_week4_eval.js
python3 tests/check_audio.py
```

On Windows PowerShell, use `python` instead of `python3`.
