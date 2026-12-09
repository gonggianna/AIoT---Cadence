# Cadence

Context-aware adaptive music playback system built for **4764 AIoT (Artificial Intelligence of Things)**.

Cadence uses a wearable **Seeed XIAO ESP32-S3 Sense** to capture surroundings (camera snapshots and short microphone clips), runs multimodal edge inference and music intelligence directly on a **Raspberry Pi 4B (8 GB, 64-bit ARM)**, and streams personalized, smooth Web Audio crossfades to a **mobile browser controller**.

For step-by-step installation and Raspberry Pi 4B deployment instructions from scratch, see **[SETUP.md](SETUP.md)**.

---

## System Architecture

```text
+--------------------------------------+
|  1. Wearable Hardware (Gianna)       |  Wi-Fi AP: "Cadence-Media" (192.168.4.1)
|  Seeed XIAO ESP32-S3 Sense           |  GET /health, /snapshot.jpg, /mic.wav
|  (CadenceMedia.ino)                  |
+------------------+-------------------+
                   |  scripts/capture_esp32.py (Thomas)
                   v  (sensor_sample.schema.json JSONL)
+-------------------------------------------------------------------------+
|  2. Raspberry Pi 4B (8 GB) Edge Compute Node (192.168.4.10 / .local)    |
|                                                                         |
|  [Charles — Sensing AI]            [Thomas — Edge Music Engine]         |
|  · SigLIP-2 (5-scene ladder)       · Node.js HTTP + SSE Server (:8765)  |
|    + Places365 + YAMNet v1         · 178-Song Balanced Catalog +        |
|  · Persistence filter                64 MB LRU RAM Cache (toggleable)   |
|    (stable -> candidate ->           · 3-Segment LAION-CLAP & Matrix    |
|     confirmed)                     · Offline Ollama qwen2.5:3b / 1.5b   |
|                                    · Multi-feature + Context Guard      |
+-----------------------------------+-------------------------------------+
                                    |  HTTP + SSE (Wi-Fi LAN · Thomas)
                                    v  (crossfade_command.schema.json)
+-------------------------------------------------------------------------+
|  3. Mobile Browser Player & Control UI (Thomas · index.html)            |
|  · Apple Music Dark Liquid Glass UI + 178 offline 400x400 album covers  |
|  · Web Audio playback + 64-bar real acoustic waveform + Liquid Glass    |
|    crossfade progress pill + Vocal-safe Warm Dip / Beat-Matched Mix     |
|  · Collapsible AI DJ & Playing Next drawers (iPhone / Foldable / Web)   |
|  · Two-phone live demo support: Player on Phone A, #dev on Phone B      |
|  · Dev Lab: 178-track Energy Map, Hold Auto-Switch, Reset, ESP32 & Pi   |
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
│   └── music/                             # Thomas recommendation, playback & Edge Music AI
│       ├── server.js                      # Zero-dependency Node.js HTTP + SSE server (:8765) + RAM audio cache
│       ├── core.js                        # Schema validation, energy mapping, mismatch guard, adaptive fade curves
│       ├── recommender.js                 # Multi-feature scorer, CLAP compatibility blending, Like/Skip learning
│       ├── player.js                      # Web Audio playback, loudness norm, Beat/Bar exits, Smart Entry Cues
│       ├── music_ai.py                    # Thomas Edge Music AI (:8767): LAION-CLAP 30-MP3 vectors + Ollama AI DJ
│       ├── catalog.json                   # 10 built-in synthetic test tracks
│       ├── catalog_30_shortlist.json      # 98 CN/EN core shortlist songs (local MP3 + offline artwork)
│       ├── catalog_180_full.json          # 178 balanced 6-cell (style x energy) full catalog (Pi 4 default)
│       ├── context_map.json               # 5-scene ladder (quiet_indoor..gym) -> target energy [0, 1]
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
│   ├── artwork/                           # 178 borderless 400x400 offline album covers + Cadence brand assets
│   ├── audio/                             # 10 synthetic WAV test tracks (track_01.wav .. track_10.wav)
│   ├── events/                            # Single-shot sample context_update payloads
│   └── fixtures/                          # Ordered test sessions (stable, confirmed transition, two-user demo)
├── tests/                                 # 8 automated test suites (unit, HTTP+SSE, inference bridge, ESP32 E2E, audio)
└── evidence/                              # Automated evaluation reports, CLAP matrix, DSP features & visualizations
```

---

## Raspberry Pi 4B (8 GB) Edge Memory Budget

Stress-tested live under full simultaneous load on `thomas-pi` (Raspberry Pi 4B 8 GB, Debian 13 ARM64, `torch 2.7.1+cpu`, `tensorflow 2.19.1`, `ollama qwen2.5:3b` + `1.5b` hot-switchable):

| Edge Service | Models / Workload | Resident RAM | Port |
|---|---|---|---|
| `cadence-music.service` (Thomas) | Node.js HTTP+SSE server + **178-song catalog** + **64 MB on-demand LRU Audio Cache** (runtime toggle to preload all 178 MP3s) + 64-bar waveforms | ~127 MB (64 MB LRU) | `:8765` |
| `cadence-music-ai.service` + `ollama` (Thomas) | **3-Segment LAION-CLAP** + **Ollama `qwen2.5:3b`** offline AI DJ | ~2.4 GB | `:8767` / `:11434` |
| `cadence-edge-ai.service` + Live Inference (Charles) | Warm **YAMNet v1 + Places365 + SigLIP-2** (5-scene ladder including `gym`) + active capture inference | ~1.7–2.8 GB | `:8766` |
| **Peak Full-Load Stress Footprint** | **All services + Ollama 3B + live SigLIP-2 + full LRU active simultaneously** | **4.61 GB / 7.82 GB (59.0%)** | — |
| **Free Headroom Reserved** | Verified thermal stability (`63.3°C` peak, zero OOM/throttling) | **3.21 GB free** | — |

---

## Thomas Implemented Features (Core + Semester Stretch Goals)

- **Balanced 178-Song Dual Catalog (`catalog_180_full.json`, `catalog_30_shortlist.json`):** 100% locally playable balanced 6-cell (`style × energy`) catalog (178 tracks default on Pi 4, plus 98-track CN/EN subset), paired with 178 borderless 400×400 offline album covers (`samples/artwork/`) and a 64 MB on-demand LRU RAM audio cache with a live Dev Lab toggle (`64 MB LRU` ↔ `Preload All 178 MP3s`).
- **Multi-Feature Recommendation with Context-Energy Mismatch Guard (`core.js`, `recommender.js`):** Scores candidates on listener preference (36%), context energy fit (30%, across the 5-scene ladder `quiet_indoor 0.22 → outdoor_park 0.45 → campus 0.56 → outdoor_street 0.68 → gym 0.88`, with extreme-mismatch protection), CLAP/BPM transition compatibility (22%), novelty with recent-play cooldown (12%), and toggleable **Like / Dislike** online learning.
- **3-Segment LAION-CLAP Embeddings & Segment-Aware Handoff Matrix (`music_ai.py`, `evidence/music_compatibility_matrix.json`):** Encodes 3 structural segments per track (Intro / Verse / Chorus) on the Pi 4B and computes outgoing-chorus → incoming-intro transition compatibility blended with BPM ratio and spectral smoothness.
- **4-Core Acoustic Feature & 64-Bar Waveform Extraction (`scripts/analyze_audio_features.py`, `scripts/extract_waveforms.py`):** Measures real BPM, RMS energy, spectral centroid, and 64-bar loudness waveforms across all local MP3s (`evidence/measured_audio_features.json`, `evidence/track_waveforms.json`).
- **Vocal-Safe Warm Dip Handoff & 3.2–5.8 s Adaptive Crossfades (`core.js`, `server.js`, `player.js`):** Smoothly yields the outgoing vocal track before lifting the incoming intro to prevent vocal/chord clashes, with automatic `Beat-Matched Mix` when BPMs align (±5%), `auto` Smart Entry Cues, and a **Liquid Glass** crossfade progress pill.
- **Apple Music Dark Liquid Glass UI & Two-Phone Field Demo Console (`index.html`, `server.js`):** Mood-reactive ambient backdrop, real album art + 64-bar waveform scrubber, collapsible **AI DJ** and **Playing Next** drawers (split-pane on desktop, compact mini-player on mobile/foldables), minimalist topbar Dev Lab toggle (plus `#dev` direct URL hash for second-phone monitoring), **Hold Auto-Switch**, **Reset Session**, **Live Pipeline Log**, ESP32 live cam/mic proxy, and Pi system monitor with safe reboot & shutdown sheets.

---

## Local HTTP + SSE API (`backend/music/server.js`)

Default address: `http://0.0.0.0:8765` (on Pi: `http://thomas-pi.local:8765/` or `http://192.168.4.10:8765/` on ESP32 AP).

| Method & Path | Purpose |
|---|---|
| `GET /health` | Server status, v1 contract info, active catalog size, bound local MP3 count |
| `GET /system-metrics` | Live Raspberry Pi telemetry (RAM used/free, CPU load, SoC temp, RAM audio cache) |
| `GET /edge-ai-status` | Charles warm sensing daemon status (`:8766`) |
| `GET /music-ai-status` | Thomas Music AI status — CLAP indexed tracks & Ollama model (`:8767`) |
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
| `POST /catalog-mode` | Switch between `playable_10`, `shortlist_30` (98 songs), and `shortlist_180` (178 songs) |
| `POST /pi/audio-cache-mode` | Live toggle between `lru` (64 MB on-demand RAM cache) and `all` (preload all 178 MP3s) |
| `POST /pi/hold-switch` | Lock/unlock automatic context-triggered track switching during filming |
| `POST /recording/activate` | Start/stop live ESP32 capture + SigLIP-2/YAMNet inference pipeline from the browser |
| `GET /recording/log` | Tail live `pipeline.log` from the active recording/inference session |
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
