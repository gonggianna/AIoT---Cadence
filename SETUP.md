# Cadence Setup & End-to-End Runbook

Follow these steps in order to go from a fresh laptop to a fully running **Wearable → Inference → Music Playback** system.

> **Windows vs. macOS note:** Wherever you see `python3` below, use `python` on Windows PowerShell.

---

## Step 1: Install Prerequisites

1. **Node.js (LTS, v18+):** Required for the music server and tests. Zero `npm install` is needed.
   - macOS: `brew install node` (or download from https://nodejs.org/)
   - Windows: `winget install OpenJS.NodeJS.LTS`
   - Verify: `node -v`
2. **Python 3.11 or 3.12:**
   - Standard library only is enough for the capture script, inference bridge, and audio checks.
   - Python 3.11/3.12 is specifically required if you plan to install PyTorch + TensorFlow for live Places365 + YAMNet inference in Step 4.
   - Verify: `python3 -V`
3. **Browser:** **Google Chrome** or **Microsoft Edge** (recommended over Safari so MediaRecorder `.webm` audio capture works reliably).
4. **Arduino IDE (only needed when flashing the ESP32):** Install the `esp32` board package by Espressif and select **XIAO_ESP32S3** with **PSRAM: OPI PSRAM** enabled.

---

## Step 2: Clone the Repository & Verify Baseline

```bash
git clone https://github.com/gonggianna/AIoT---Cadence.git
cd AIoT---Cadence
```

Run all 8 automated checks to verify everything works on your machine:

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

All 8 commands should exit cleanly with `PASS` (and JSON output from `check_audio.py` showing `silence_gap_detected: false` and `clipping_detected: false`).

---

## Step 3: Set Up Music Playback (and Optional Local MP3s)

### Option A: Built-In Test Tracks (Works Immediately)
No extra files needed — 10 synthetic WAV tracks are bundled in `samples/audio/` and `backend/music/data.js`.

### Option B: Bind Local Shortlist MP3s (For Real-Song Local Demos)
Commercial recordings are intentionally excluded from Git. To play your own local DRM-free audio files in `shortlist_30` mode:

1. Create `samples/local_audio/` inside the repository root (already listed in `.gitignore`).
2. Place your audio files named by their track ID from `backend/music/catalog_30_shortlist.json`:
   ```text
   samples/local_audio/shortlist_01.mp3
   samples/local_audio/shortlist_02.mp3
   ...
   samples/local_audio/shortlist_30.mp3
   ```
   *(Supports `.mp3`, `.wav`, or `.m4a`.)*

### Start the Music Server & Test in Browser

```bash
node backend/music/server.js
```

1. Open **Chrome or Edge** at `http://127.0.0.1:8765/`.
2. Confirm the top badge shows **`Mode: Live HTTP + SSE Connected`**.
3. Choose **Catalog** (`playable_10` for built-in WAVs, or `shortlist_30` if you placed local MP3s — bound tracks display `[MP3 Ready]`).
4. Click **Start playback**.
5. Test transitions using **Quiet indoor** / **Outdoor street** / **Gym / running** → **Send context_update**.
   - Try different **Transition Style** options (`Auto`, `Soft Reverb Wash`, `Smooth EQ Crossfade`, `Beat-Matched Mix`) and **Smart Entry Cue** modes (`Clean Intro`, `Auto`, `Main Groove`, `Chorus / Peak`).
   - Click **Like** / **Skip** on queued songs to see real-time preference learning.
   - Click **Start recording** → trigger a transition → **Stop recording and save** to download `cadence-live-recording.webm`, and click **Export log (JSON)** for `cadence-playback-log.json`.

---

## Step 4: Test Inference → Music Bridge (No Model Weights Needed First)

With `node backend/music/server.js` running and playback active in your browser, open a **second terminal** and replay the saved real-model inference output:

```bash
python3 scripts/bridge_inference.py \
  --input backend/inference/cadence_inference_example_output.jsonl \
  --url http://127.0.0.1:8765 \
  --delay-ms 1500 \
  --retry-confirmed
```

Expected behavior:
- Frame 1 (`stable`) and Frame 2 (`candidate`) revise the queue without interrupting music.
- Frame 3 (`confirmed`, `change-03`) triggers a live SSE crossfade in your browser.
- The retried duplicate `change-03` packet is suppressed (`duplicates_suppressed: 1`).

### Enable Live Places365 + YAMNet Inference (For Real Camera/Mic Input)

1. Create and activate a Python 3.11 or 3.12 virtual environment:
   ```bash
   python3 -m venv .venv
   # macOS / Linux:
   source .venv/bin/activate
   # Windows PowerShell:
   .venv\Scripts\Activate.ps1
   ```
2. Install the inference dependencies:
   ```bash
   pip install -r backend/inference/requirements.txt
   ```
3. Place the official Places365 ResNet-18 checkpoint (`resnet18_places365.pth.tar`) on your laptop (e.g., `../checkpoints/resnet18_places365.pth.tar`). YAMNet v1 and `categories_places365.txt` download automatically on first run and are cached under `--cache`.

---

## Step 5: Flash & Connect the ESP32-S3 Sense Wearable

1. Open `CadenceMedia.ino` in Arduino IDE.
2. Select board **XIAO_ESP32S3** (enable **OPI PSRAM** in Tools).
3. *(Optional)* Change `AP_PASSWORD` on line 10 if desired (default: `cadence-bench`).
4. Upload to the board and open Serial Monitor at `115200` baud. Confirm:
   ```text
   Camera: ready, microphone: ready
   Join Cadence-Media and open http://192.168.4.1/health
   ```
5. Connect your laptop Wi-Fi to **`Cadence-Media`** (password: `cadence-bench`).
6. Open `http://192.168.4.1/health` in a browser and confirm:
   ```json
   {"camera":true,"mic":true}
   ```
   You can also preview `http://192.168.4.1/snapshot.jpg` and download a 2-second clip from `http://192.168.4.1/mic.wav`.

---

## Step 6: Run the Full Live End-to-End System

Once connected to the `Cadence-Media` Wi-Fi AP (and after YAMNet + Places365 labels have been cached once while online):

1. **Terminal 1 — Start the Music Server:**
   ```bash
   node backend/music/server.js
   ```
   Open `http://127.0.0.1:8765/` in Chrome/Edge, select your listener profile and catalog, and click **Start playback**.

2. **Terminal 2 — Start Live Hardware Capture → Inference → Music:**
   ```bash
   python3 scripts/capture_esp32.py \
     --esp-url http://192.168.4.1 \
     --media-dir samples/live_capture/session1 \
     --jsonl-out samples/live_capture/session1/sensor_log.jsonl \
     | python3 backend/inference/cadence_inference.py \
         --media-root samples/live_capture/session1 \
         --places-weights /path/to/resnet18_places365.pth.tar \
         --cache .cadence-cache \
         --audio-seconds 2.0 \
         --post-url http://127.0.0.1:8765/context-update
   ```

As you walk between environments (e.g., quiet indoor → outdoor park), two consecutive frames supporting the new scene emit a `confirmed` update and automatically trigger a smooth crossfade in your browser.

---

## Step 7: Troubleshooting

- **Browser says "Start playback" has no audio:** Check that your browser tab is not muted, volume slider is > 0, and if using `shortlist_30`, verify your MP3 files are inside `samples/local_audio/` named `shortlist_01.mp3`..`shortlist_30.mp3` and hard-refresh (`Ctrl+F5` / `Cmd+Shift+R`).
- **`bridge_inference.py` or `capture_esp32.py` fails to connect to localhost/ESP32 when VPN is on:** Both scripts bypass system HTTP proxies for direct local connections, but make sure your laptop is actually joined to `Cadence-Media` for `192.168.4.1`.
- **Port 8765 already in use:** Stop the old `node` process or launch on another port: `PORT=8766 node backend/music/server.js` (and pass `--url http://127.0.0.1:8766` to the bridge).
- **YAMNet cache offline on `Cadence-Media` Wi-Fi:** Because the ESP32 AP has no internet access, run `cadence_inference.py` once while connected to normal Wi-Fi so `categories_places365.txt` and YAMNet are cached in `.cadence-cache` before switching to `Cadence-Media`.
- **Recording `.webm` fails in Safari:** Use Chrome or Edge for recording demos.
