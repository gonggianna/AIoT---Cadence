# Cadence 4764 — Mac Quickstart & Demo Guide

This file is a quick reference for running the merged **Inference + Music Recommendation/Playback** system on macOS (synced via iCloud Drive or cloned from GitHub).

---

## 1. Pre-Flight Check on Mac

1. **Verify Node.js and Python 3:**
   ```bash
   node -v
   python3 -V
   ```
   *(If `node` is not installed, install Node.js LTS from https://nodejs.org/ or run `brew install node`.)*

2. **Confirm all 30 local MP3s finished downloading from iCloud:**
   - Open `Cadence_4764_C/samples/local_audio/` in Finder.
   - Make sure `shortlist_01.mp3` through `shortlist_30.mp3` are all present with **no cloud download icon**.
   - Note: `samples/local_audio/` is in `.gitignore` and is never pushed to GitHub.

---

## 2. Start the Local Music Server (Live HTTP + SSE)

```bash
cd ~/Desktop/4764/Final_Project/Cadence_4764_C
node backend/music/server.js
```

Then open **Chrome or Edge** (recommended over Safari for MediaRecorder `.webm` export) at:
- **URL:** `http://127.0.0.1:8765/`

Confirm the top badge shows **`Mode: Live HTTP + SSE Connected`**.

---

## 3. Browser Playback & Transition Controls

1. **Switch Catalog:** Set **Catalog** to `shortlist_30` — all 30 songs will show **`[MP3 Ready]`**.
2. **Start Playback:** Click **Start playback** (wait ~1s for MP3 decoding).
3. **Transition Tuning:**
   - **Smart Entry Cue:**
     - `Clean Intro (skip silence only)` — most natural for vocal pop tracks (default)
     - `Auto` / `Always Main Groove` / `Always Chorus / Peak` — skips flat intros
   - **Transition Style:**
     - `Auto (Soft Reverb / Smooth EQ)` — automatically picks `Soft Reverb Wash` on large style/energy jumps and `Smooth EQ` / `Beat-Matched` on similar tracks
     - `Soft Reverb Wash` — dissolves outgoing track into a warm 1.8s reverb tail while incoming enters cleanly
     - `Smooth EQ Crossfade` — loudness matching + bass swap + mid-range vocal ducking
     - `Beat-Matched Mix (BPM ±6%)` — gently aligns tempo during overlap, then returns to 1.0x
4. **Live Testing:**
   - Use **Quiet indoor**, **Outdoor street**, and **Gym / running** presets + **Send context_update**.
   - Click **Like** / **Skip** in the queue to watch real-time preference learning and queue re-ranking.
   - Click **Start recording** → trigger a transition → **Stop recording and save** to export `.webm` + **Export log (JSON)**.

---

## 4. Stream Inference Output Into the Live Browser Player

Open a **second terminal** while `server.js` is running and playback is active:

```bash
cd ~/Desktop/4764/Final_Project/Cadence_4764_C
python3 scripts/bridge_inference.py \
  --input backend/inference/cadence_inference_example_output.jsonl \
  --url http://127.0.0.1:8765 \
  --delay-ms 1500 \
  --retry-confirmed
```

- `stable` & `candidate` frames update the queue with **0 false crossfades**.
- `confirmed` (`change-03`) triggers **1** live SSE crossfade; retrying the same `(session_id, event_id)` is deduplicated.

To stream live Places365 + YAMNet model inference (when weights & `backend/inference/requirements.txt` are installed):
```bash
python3 backend/inference/cadence_inference.py \
  --media-root /path/to/pilot \
  --places-weights /path/to/resnet18_places365.pth.tar \
  --post-url http://127.0.0.1:8765/context-update
```

---

## 5. Full Live Hardware -> Inference -> Music Pipeline (ESP32-S3 Sense)

Once the Seeed XIAO ESP32-S3 Sense is flashed with `CadenceMedia.ino` and powered on:

1. **Join ESP32 Wi-Fi AP:** Connect your Mac to Wi-Fi **`Cadence-Media`** (password: `cadence-bench`) and verify `http://192.168.4.1/health` returns `{"camera":true,"mic":true}`.
2. **Terminal 1 — Start the Music Server** (and open `http://127.0.0.1:8765/` in Chrome/Edge → `shortlist_30` → **Start playback**):
   ```bash
   cd ~/Desktop/4764/Final_Project/Cadence_4764_C
   node backend/music/server.js
   ```
3. **Terminal 2 — Pipe Live ESP32 Capture → Inference → Music Server:**
   ```bash
   cd ~/Desktop/4764/Final_Project/Cadence_4764_C
   python3 scripts/capture_esp32.py \
     --esp-url http://192.168.4.1 \
     --media-dir samples/live_capture/demo1 \
     --jsonl-out samples/live_capture/demo1/sensor_log.jsonl \
     | python3 backend/inference/cadence_inference.py \
         --media-root samples/live_capture/demo1 \
         --places-weights /path/to/resnet18_places365.pth.tar \
         --audio-seconds 2.0 \
         --post-url http://127.0.0.1:8765/context-update
   ```

---

## 6. Run All 8 Automated Verification Suites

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
