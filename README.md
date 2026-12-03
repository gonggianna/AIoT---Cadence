# Cadence

Context-aware adaptive music playback system built for **4764 AIoT (Artificial Intelligence of Things)**.

Cadence uses a wearable **Seeed XIAO ESP32-S3 Sense** to capture surroundings (camera snapshots and short microphone clips), runs multimodal edge inference and music intelligence directly on a **Raspberry Pi 4B (8 GB, 64-bit ARM)**, and streams personalized, smooth Web Audio crossfades to a **mobile browser controller**.

For step-by-step installation and Raspberry Pi 4B deployment instructions from scratch, see **[SETUP.md](SETUP.md)**.

---

## System Architecture

```text
+--------------------------------------+
|  1. Wearable Hardware (Member B)     |  Wi-Fi AP: "Cadence-Media" (192.168.4.1)
|  Seeed XIAO ESP32-S3 Sense           |  GET /health, /snapshot.jpg, /mic.wav
|  (CadenceMedia.ino)                  |
+------------------+-------------------+
                   |  scripts/capture_esp32.py
                   v  (sensor_sample.schema.json JSONL)
+-------------------------------------------------------------------------+
|  2. Raspberry Pi 4B (8 GB) Edge Compute Node (192.168.4.10 / .local)    |
|                                                                         |
|  [Member A — Sensing AI]            [Member C — Edge Music Engine]      |
|  · Places365 / SigLIP-2 (scenes)    · Node.js HTTP + SSE Server (:8765) |
|  · YAMNet v1 (sound events)         · 30-Track RAM Audio Cache (173 MB) |
|  · Persistence filter               · LAION-CLAP 30-MP3 Vector Engine   |
|    (stable -> candidate -> confirmed)  & 30x30 Compatibility Matrix     |
|                                     · Offline Ollama qwen2.5:1.5b AI DJ |
|                                     · Multi-feature + Context Guard     |
+-----------------------------------+-------------------------------------+
                                    |  HTTP + SSE (Wi-Fi LAN)
                                    v  (crossfade_command.schema.json)
+-------------------------------------------------------------------------+
|  3. Mobile Browser Player & Control UI (Member C · index.html)          |
|  · Web Audio playback directly on phone / Bluetooth headphones          |
|  · Continuous 3.0–10.0s Adaptive Smooth crossfades                      |
|  · Beat / Bar-Aligned Exit Windows + Smart Entry Cues                   |
|  · Soft Reverb Wash / Smooth EQ Crossfade / Beat-Matched Mix            |
|  · Offline AI DJ natural-language vibe requests & Like/Skip learning    |
+-------------------------------------------------------------------------+
```

Three strict JSON Schemas in `schemas/` define the subsystem boundaries so each stage can be developed, mocked, and verified independently:
1. `schemas/sensor_sample.schema.json` — Hardware → Inference
2. `schemas/context_update.schema.json` — Inference → Recommendation
3. `schemas/crossfade_command.schema.json` — Recommendation → Playback

---

## Repository Structure

```text
.
├── CadenceMedia.ino                       # ESP32-S3 Sense firmware (camera + PDM mic HTTP server over Wi-Fi AP)
├── index.html                             # Mobile-first browser player, AI DJ box, telemetry overlay & debug lab
├── README.md                              # Project overview, AIoT edge architecture, and API reference
├── SETUP.md                               # Laptop & Raspberry Pi 4B (8 GB) deployment runbook
├── backend/
│   ├── inference/                         # Scene + sound-event inference pipeline (Python)
│   │   ├── cadence_inference.py           # JSONL stream processor with persistence & optional HTTP POST
│   │   ├── cadence_models.py              # Places365, SigLIP-2 & YAMNet v1 wrappers + label mappings
│   │   ├── edge_daemon.py                 # Warm RAM-resident multimodal daemon (:8766) + capture replay
│   │   ├── requirements.txt               # Desktop/laptop inference dependencies
│   │   └── requirements-pi.txt            # Raspberry Pi 4B (ARM64) inference dependencies
│   └── music/                             # Member C recommendation, playback & Edge Music AI
│       ├── server.js                      # Zero-dependency Node.js HTTP + SSE server (:8765) + RAM audio cache
│       ├── core.js                        # Schema validation, energy mapping, mismatch guard, adaptive fade curves
│       ├── recommender.js                 # Multi-feature scorer, CLAP compatibility blending, Like/Skip learning
│       ├── player.js                      # Web Audio playback, loudness norm, Beat/Bar exits, Smart Entry Cues
│       ├── music_ai.py                    # Member C Edge Music AI (:8767): LAION-CLAP 30-MP3 vectors + Ollama AI DJ
│       ├── catalog.json                   # 10 built-in synthetic test tracks
│       ├── catalog_30_shortlist.json      # 30 CN/EN shortlist songs (metadata + auto-bound local MP3s)
│       ├── context_map.json               # Scene/sound/activity -> target energy [0, 1] & fade policy
│       ├── profiles.json                  # Two contrasting listener profiles (atmospheric vs. energetic)
│       └── data.js                        # Embedded bundle for offline file:// playback
├── schemas/                               # Strict JSON Schema v1 contracts + playback log schema
├── scripts/
│   ├── start_pi.sh                        # One-command Raspberry Pi 4B launcher (server + optional live pipeline)
│   ├── analyze_audio_features.py          # 4-core ffmpeg+NumPy acoustic DSP (BPM, RMS, spectral centroid)
│   ├── capture_esp32.py                   # Polls ESP32 /snapshot.jpg & /mic.wav -> sensor_sample JSONL
│   ├── bridge_inference.py                # Streams context_update JSONL -> POST /context-update
│   ├── replay_fixture.js                  # Replays saved context_update fixture arrays to the server
│   ├── bundle_demo.py                     # Rebuilds backend/music/data.js after metadata edits
│   ├── import_audio.py                    # Inspects local WAV files (RMS/peak/duration) for catalog entry
│   ├── evaluate_logs.py                   # Summarizes exported playback/evaluation logs
│   └── generate_visualizations.js         # Generates Part C interactive visualization report
├── samples/
│   ├── audio/                             # 10 synthetic WAV test tracks (track_01.wav .. track_10.wav)
│   ├── events/                            # Single-shot sample context_update payloads
│   └── fixtures/                          # Ordered test sessions (stable, confirmed transition, two-user demo)
├── tests/                                 # 8 automated test suites (unit, HTTP+SSE, inference bridge, ESP32 E2E, audio)
└── evidence/                              # Automated evaluation reports, CLAP matrix, DSP features & visualizations
```

---

## Raspberry Pi 4B (8 GB) Edge Memory Budget

Measured live on `thomas-pi` (Raspberry Pi 4B 8 GB, Debian 13 ARM64, `torch 2.7.1+cpu`, `tensorflow 2.19.1`, `ollama qwen2.5:1.5b`):

| Edge Service | Models / Workload | Resident RAM | Port |
|---|---|---|---|
| `cadence-music.service` (Member C) | Node.js HTTP+SSE server + **30-MP3 RAM Audio Cache** | ~230 MB (173.3 MB audio) | `:8765` |
| `cadence-music-ai.service` + `ollama` (Member C) | **LAION-CLAP** (30×512 audio embeddings + 30×30 matrix) + **Ollama `qwen2.5:1.5b`** offline AI DJ | ~1.7 GB | `:8767` / `:11434` |
| `cadence-edge-ai.service` (Member A) | Warm **YAMNet v1 + Places365 ResNet-18 + SigLIP-2** | ~1.74 GB | `:8766` |
| **Combined Live Footprint** | **All 5 neural networks + 30 MP3s in RAM simultaneously** | **~3.0–3.8 GB / 7.8 GB** | — |
| **Free Headroom Reserved** | Safe headroom for Member A live inference bursts & OS | **> 4.0 GB free** | — |

---

## Member C Implemented Features (Core + Semester Stretch Goals)

- **Multi-Feature Recommendation with Context-Energy Mismatch Guard (`core.js`, `recommender.js`):** Scores candidates on listener preference (`atmospheric` vs. `energetic`), context energy fit (with extreme-mismatch protection so high-energy gym/running contexts never select slow ballads), transition compatibility, novelty, and real-time **Like / Skip** online learning.
- **LAION-CLAP Audio Embeddings & 30×30 Musical Transition Compatibility Matrix (`music_ai.py`, `evidence/music_compatibility_matrix.json`):** Encodes all 30 real local MP3 waveforms into 512-D acoustic embeddings on the Pi 4B and computes pairwise transition compatibility (`0.55 × CLAP acoustic similarity + 0.25 × BPM ratio compatibility + 0.20 × spectral smoothness`).
- **4-Core Acoustic Feature Extraction (`scripts/analyze_audio_features.py`, `evidence/measured_audio_features.json`):** Measures real BPM, RMS energy, and spectral centroid across all 30 local MP3s on Raspberry Pi 4B in 13.1 s.
- **Continuous 3.0–10.0 s Adaptive Smooth Crossfades (`core.js`, `server.js`):** Continuously scales crossfade duration across `[3000, 10000]` ms based on energy contrast and CLAP transition compatibility (with `Classic Auto` 3 s / 10 s and fixed 3 / 5 / 7 / 10 s overrides).
- **Beat / Bar-Aligned Exit Windows (`player.js`):** Aligns crossfade onset to the next 4-beat musical bar boundary (capped at 2.4 s wait) to respect musical phrasing instead of abruptly cutting vocal hooks.
- **Web Audio Mixing & Smart Entry Cues (`player.js`):** ReplayGain-style RMS loudness normalization, Smart Entry Cues (`Clean Intro`, `Auto`, `Main Groove`, `Chorus / Peak`), and three transition styles (`Soft Reverb Wash`, `Smooth EQ Crossfade`, `Beat-Matched Mix`).
- **Mobile Player & Offline Edge AI DJ (`index.html`, `music_ai.py`):** Touch-friendly mobile browser UI with live Pi hardware/AI telemetry, one-tap CN/EN natural-language vibe requests powered offline by **Ollama `qwen2.5:1.5b` + CLAP**, and MediaRecorder `.webm` + JSON log export.

---

## Local HTTP + SSE API (`backend/music/server.js`)

Default address: `http://0.0.0.0:8765` (on Pi: `http://thomas-pi.local:8765/` or `http://192.168.4.10:8765/` on ESP32 AP).

| Method & Path | Purpose |
|---|---|
| `GET /health` | Server status, v1 contract info, active catalog size, bound local MP3 count |
| `GET /system-metrics` | Live Raspberry Pi telemetry (RAM used/free, CPU load, SoC temp, RAM audio cache) |
| `GET /edge-ai-status` | Member A warm sensing daemon status (`:8766`) |
| `GET /music-ai-status` | Member C Music AI status — CLAP indexed tracks & Ollama model (`:8767`) |
| `GET /state` | Current profile, active track, target energy, provisional queue, queue revision |
| `GET /events` | Server-Sent Events stream (`state_sync`, `context_update`, `crossfade_command`) |
| `GET /local-audio-manifest` | Lists locally bound `samples/local_audio/shortlist_*.mp3` files |
| `POST /context-update` | Primary intake from inference (`context_update.schema.json`) |
| `POST /crossfade-command` | Direct playback transition command (`crossfade_command.schema.json`) |
| `POST /next-track` | Manual mobile skip/play-now with continuous adaptive crossfade |
| `POST /vibe-request` | Offline AI DJ natural-language search (CLAP + Ollama `qwen2.5:1.5b`) + crossfade |
| `POST /trigger-edge-replay` | Replays saved ESP32 capture frames through live Pi multimodal inference |
| `POST /profile` | Switch listener profile (`atmospheric` \| `energetic`) and/or `fade_mode` (`adaptive` \| `auto` \| ms) |
| `POST /feedback` | Submit real-time `like` or `skip` feedback for a track |
| `POST /catalog-mode` | Switch between `playable_10` and `shortlist_30` |
| `POST /reset-learning` | Clear Like/Skip preference deltas for the active profile |
| `GET /compare` | Compare Top-3 rankings for both listener profiles on the current context |
| `POST /playback-ack` | Browser player posts scheduled/completed transition timings |
| `GET /logs` | Export combined recommender, playback, and server logs |
| `POST /reset` | Reset session state cleanly between runs |

---

## Automated Tests

All 8 test suites run with zero `npm install` required (verified on Windows, macOS, and Raspberry Pi 4B ARM64):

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
