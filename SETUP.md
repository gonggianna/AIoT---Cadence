# Cadence Setup & Raspberry Pi 4B (8 GB) Edge Runbook

Follow this guide to deploy the full **Wearable (ESP32-S3 Sense) → Edge Compute (Raspberry Pi 4B 8 GB) → Mobile Browser Controller** AIoT pipeline, or run the standalone baseline locally on a laptop.

> **Windows vs. Linux/macOS note:** Wherever you see `python3` below, use `python` on Windows PowerShell.

---

## Part A: Raspberry Pi 4B (8 GB) Edge Deployment (Recommended AIoT Setup)

### 1. OS & Hardware Prerequisites
- **Board:** Raspberry Pi 4B (8 GB RAM) with **5V 3A (15W) USB-C power supply** (never use a 15V fixed adapter or low-power laptop USB-A port).
- **Storage:** 64 GB microSD card flashed with **Raspberry Pi OS (64-bit / ARM64)**.
- **Network:** Connect to home/lab Wi-Fi first to install packages and cache weights; for untethered field demos, the Pi connects to the ESP32 Wi-Fi AP **`Cadence-Media`** (`192.168.4.1`) with static IP **`192.168.4.10`**.

### 2. Install System Dependencies, Node.js, `uv`, and Ollama
SSH into the Raspberry Pi (`ssh thomasx@thomas-pi.local`):

```bash
sudo apt-get update
sudo apt-get install -y nodejs libsndfile1 ffmpeg curl
node -v   # v20+

# Install uv (fast Python 3.12 virtualenv manager)
curl -LsSf https://astral.sh/uv/install.sh | sh
source ~/.local/bin/env

# Install Ollama & pull offline AI DJ model (986 MB)
curl -fsSL https://ollama.com/install.sh | sh
sudo systemctl enable --now ollama
ollama pull qwen2.5:1.5b
```

### 3. Clone Repository & Set Up ARM64 Python 3.12 Environment
> **Important Raspberry Pi 4B (Cortex-A72) note:** Install PyTorch from the official **CPU wheel index** (`--index-url https://download.pytorch.org/whl/cpu`) so `torch.matmul` does not invoke ARMv8.2+/Grace server instructions (`SIGILL`), and pin `setuptools==80.9.0` for `tensorflow-hub` and `numpy==2.1.3` for TensorFlow 2.19.

```bash
git clone https://github.com/gonggianna/AIoT---Cadence.git ~/Cadence
cd ~/Cadence

uv venv --python 3.12 .venv
uv pip install --python .venv/bin/python -r backend/inference/requirements-pi.txt
uv pip install --python .venv/bin/python --index-url https://download.pytorch.org/whl/cpu --reinstall torch==2.7.1 torchvision==0.22.1
uv pip install --python .venv/bin/python "numpy==2.1.3" "setuptools==80.9.0"
```

Verify all 8 automated tests pass on the Pi:
```bash
node tests/test_core.js && node tests/test_recommender.js && node tests/test_player.js && \
node tests/test_http_integration.js && node tests/test_inference_to_music_integration.js && \
node tests/test_esp32_to_music_e2e.js && node tests/run_week4_eval.js && python3 tests/check_audio.py
```

### 4. Bind Local MP3s & Extract Real Acoustic Features
Place your local DRM-free audio files in `~/Cadence/samples/local_audio/` named `shortlist_01.mp3` .. `shortlist_30.mp3` (gitignored, never committed), then run 4-core acoustic DSP feature extraction:

```bash
cd ~/Cadence
.venv/bin/python scripts/analyze_audio_features.py --workers 4 --write-catalog
```

This measures real BPM, RMS energy, and spectral centroid across all 30 tracks in ~13 seconds and writes `evidence/measured_audio_features.json`.

### 5. Enable Auto-Start Edge Services (`systemd`)
Three lightweight `systemd` services keep the entire AIoT stack warm in the 8 GB RAM on boot:

1. **`cadence-music.service` (`:8765`, Member C):** Runs `node backend/music/server.js` with `HOST=0.0.0.0`, `CATALOG_MODE=shortlist_30`, `CACHE_AUDIO_RAM=1`, and `FADE_MODE=adaptive`.
2. **`cadence-music-ai.service` (`:8767`, Member C):** Runs `backend/music/music_ai.py --threads 4` with `HF_HUB_DISABLE_XET=1`. On first boot it caches LAION-CLAP embeddings for all 30 MP3s into `.cadence-cache/clap_30_embeddings.npz`, builds `evidence/music_compatibility_matrix.json`, and warms Ollama `qwen2.5:1.5b`.
3. **`cadence-edge-ai.service` (`:8766`, Member A):** Runs `backend/inference/edge_daemon.py --enable-siglip --threads 4` to keep YAMNet v1, Places365 ResNet-18, and SigLIP-2 warm in RAM for zero-cold-start inference and real ESP32 session replay.

### 6. Configure ESP32 `Cadence-Media` Wi-Fi Profile (Static IP `192.168.4.10`)
```bash
sudo nmcli con add type wifi ifname wlan0 con-name Cadence-Media ssid Cadence-Media \
  wifi-sec.key-mgmt wpa-psk wifi-sec.psk cadence-bench \
  ipv4.method manual ipv4.addresses 192.168.4.10/24 ipv4.gateway 192.168.4.1 \
  connection.autoconnect yes connection.autoconnect-priority 5
```

### 7. Control & Listen from Your Mobile Phone
1. **Home/Lab Wi-Fi testing:** Open `http://thomas-pi.local:8765/` (or `http://<Pi-IP>:8765/`) in Chrome or Safari on your phone.
2. **Untethered ESP32 field demo:** Join the **`Cadence-Media`** Wi-Fi AP (`cadence-bench`) on your phone and open **`http://192.168.4.10:8765/`**.
3. Tap **Start playback** (audio plays directly on your phone / Bluetooth headphones).
4. Test:
   - **Next track (Crossfade)** or **Play now** on any queued song (continuous 3.0–10.0 s adaptive crossfade + Beat/Bar-aligned exit);
   - **Offline Edge AI DJ** quick buttons or custom CN/EN mood prompts (powered offline by LAION-CLAP + Ollama `qwen2.5:1.5b`);
   - **Run Pi AI Replay (Real Capture)** to stream saved ESP32 frames through warm SigLIP-2 + YAMNet inference on the Pi;
   - **Like / Skip** on active or queued songs to observe live preference adaptation.

### 8. Run Live ESP32 Capture → Inference → Music Pipeline
When the ESP32-S3 Sense (`CadenceMedia.ino`) is powered on and the Pi is connected to `Cadence-Media`:

```bash
cd ~/Cadence
./scripts/start_pi.sh --live          # Places365 + YAMNet (4 threads)
# or:
./scripts/start_pi.sh --live --siglip # SigLIP-2 + YAMNet (4 threads)
```

---

## Part B: Quick Local Laptop / Desktop Run (Development & Testing)

1. Ensure **Node.js v18+** and **Python 3.11/3.12** are installed (zero `npm install` required).
2. Start the local server:
   ```bash
   node backend/music/server.js
   ```
3. Open `http://127.0.0.1:8765/` in Chrome or Edge.
4. Replay saved real-model inference output from a second terminal:
   ```bash
   python3 scripts/bridge_inference.py \
     --input backend/inference/cadence_inference_example_output.jsonl \
     --url http://127.0.0.1:8765 \
     --delay-ms 1500 \
     --retry-confirmed
   ```

---

## Troubleshooting

- **Phone browser has no audio after tapping Start playback:** Confirm phone is not muted, browser tab is in the foreground (mobile OS suspends Web Audio when screen locks), and `shortlist_01.mp3`–`shortlist_30.mp3` are present in `samples/local_audio/`.
- **PyTorch `SIGILL` on Raspberry Pi 4B:** Always install the official ARM64 CPU wheel (`--index-url https://download.pytorch.org/whl/cpu torch==2.7.1 torchvision==0.22.1`) rather than the CUDA server wheel from default PyPI.
- **`tensorflow_hub` missing `pkg_resources`:** Pin `setuptools==80.9.0` inside `.venv`.
- **Offline operation on `Cadence-Media` AP:** Because the ESP32 AP has no internet access, start `cadence-edge-ai.service` and `cadence-music-ai.service` once while on normal Wi-Fi so `.cadence-cache/` and Ollama `qwen2.5:1.5b` are fully cached locally before switching to `Cadence-Media`.
