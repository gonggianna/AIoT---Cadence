# Cadence Setup & Raspberry Pi 4B (8 GB) Edge Runbook

Follow this guide to operate Cadence during **school / lab live demos** (ESP32-S3 Sense → Raspberry Pi 4B 8 GB → Mobile Browser Controller), debug over SSH from your laptop, or re-deploy the entire AIoT stack from scratch.

> **Windows vs. Linux/macOS note:** Wherever you see `python3` below, use `python` on Windows PowerShell.

---

## Part A: School / Lab Field Demo & Live Debugging Cheat Sheet

Use this section when bringing the pre-configured **Raspberry Pi 4B (`thomas-pi`)**, **Mac/laptop**, **iPhone**, and **Gianna's ESP32-S3 Sense** to class.

### 1. 30-Second Untethered Startup Order
1. **Power on ESP32-S3 Sense (`CadenceMedia.ino`) first.** Wait ~5 s until Wi-Fi AP **`Cadence-Media`** (password **`cadence-bench`**, IP **`192.168.4.1`**) appears.
2. **Power on Raspberry Pi 4B** using a **5V 3A USB-C power bank / adapter**.
   - The Pi automatically joins `Cadence-Media` with static IP **`192.168.4.10`** (`autoconnect-priority 5`).
   - All 4 `systemd` services (`ollama`, `cadence-music :8765`, `cadence-music-ai :8767`, `cadence-edge-ai :8766`) auto-start and load the 178-song catalog (with 64 MB on-demand LRU RAM cache), CLAP vectors, and sensing models within ~35–50 s.
3. **Connect your iPhone (and optional second phone / Mac) to Wi-Fi `Cadence-Media` (`cadence-bench`).**
4. **Open the Player & Dev Lab on your phone(s):**
   - **Demo Phone (Audio & Visuals):** `http://192.168.4.10:8765/` — tap **Play** to start audio.
   - **Monitor / Remote Phone (Optional, silent):** `http://192.168.4.10:8765/#dev` — opens Dev Lab directly via SSE sync without starting a second audio stream; use **Hold Auto-Switch** or **Reset Session** remotely while filming.
   - **On home/lab Ethernet or Wi-Fi:** `http://thomas-pi.local:8765/` (or `http://<Pi-IP>:8765/`)

### 2. Verify Hardware & Sensors Directly from Phone (No Laptop Needed)
1. Tap the top-right **sliders icon** (or open `#dev`) to enter **Dev Lab**.
2. Check the 3 green health LEDs (`Pi 4B Thermal & Load`, `Charles · Sensing :8766`, `Thomas · Music AI :8767`) and the 8 GB RAM bar (~50–59% used under full load / 3.2+ GB free).
3. Expand **`📡 ESP32-S3 Sensor & Live Feed Debug`** (port 80 via Pi proxy):
   - Tap **Check** to ping `GET http://192.168.4.1/health` and inspect latency + camera/mic status.
   - Tap **Activate Cadence** to start live ESP32 capture, 5-scene SigLIP 2 (`quiet_indoor`, `outdoor_park`, `campus`, `outdoor_street`, `gym`) + YAMNet inference, and context-driven recommendations. Wait for the first context update, then tap **Play** on the playback phone.
   - Tap **📄 Pipeline Log** anytime to view the live tail of `pipeline.log` directly on your phone.
   - Tap **Stop Cadence** to stop sensing and inference while leaving the site available. **Start recording** remains available for raw sensor capture when Cadence is stopped.
   - Tap **📷 Grab Snapshot** or **▶ Auto-Refresh (2s)** to view live ESP32 camera frames.
   - Tap **🎙️ Record & Play Mic** to capture `/mic.wav`, play it on your phone, and verify the peak level bar.
4. Expand **`🖥️ Raspberry Pi System Monitor & Control`** to check Wi-Fi SSID/IP, power/throttling (`0x0 · Healthy`), ARM clock/temp, 64 GB microSD space, **⚡ Preload All 178 MP3s / 64 MB LRU** cache toggle, individual service **Restart** buttons, **Free Ollama RAM**, live `journalctl` logs, and **Safe Shutdown**.

### 3. Live SSH & Command-Line Debugging from Mac / Laptop
Once your laptop is on `Cadence-Media` (or the same lab Wi-Fi):

```bash
# 1. SSH into Raspberry Pi (password: 123456)
ssh thomasx@192.168.4.10          # on ESP32 Cadence-Media AP
# ssh thomasx@thomas-pi.local     # on normal home/lab Wi-Fi

# 2. Check all 4 auto-start services
systemctl is-active cadence-music cadence-music-ai cadence-edge-ai ollama

# 3. Tail live logs for any service (Ctrl+C to exit)
journalctl -u cadence-music -f
journalctl -u cadence-music-ai -f
journalctl -u cadence-edge-ai -f

# 4. Quick HTTP health & telemetry checks on the Pi
curl -s http://127.0.0.1:8765/health
curl -s http://127.0.0.1:8765/system-metrics
curl -s http://127.0.0.1:8765/pi-details
curl -s http://127.0.0.1:8765/music-ai-status
curl -s http://127.0.0.1:8765/edge-ai-status
curl -s http://127.0.0.1:8765/esp32/health

# 5. Start the live ESP32 -> Inference -> Music loop (run inside SSH on Pi)
cd ~/Cadence
./scripts/start_pi.sh --live          # Places365 + YAMNet (4 threads)
# or:
./scripts/start_pi.sh --live --siglip # SigLIP-2 + YAMNet (4 threads)
```

### 4. Editing Code at School & Hot-Deploying to the Pi (Mac → Pi)
If you edit files on your Mac while connected to `Cadence-Media` (no internet required):

```bash
# Copy UI / browser player changes (instant on browser refresh, no restart needed)
scp index.html thomasx@192.168.4.10:~/Cadence/index.html
scp backend/music/player.js thomasx@192.168.4.10:~/Cadence/backend/music/player.js

# Copy Node server / recommender changes + restart music server (~2s)
scp backend/music/server.js backend/music/core.js backend/music/recommender.js \
    thomasx@192.168.4.10:~/Cadence/backend/music/
ssh thomasx@192.168.4.10 "sudo systemctl restart cadence-music.service"

# Copy Music AI changes + restart CLAP/Ollama daemon (~22s warm reload from cache)
scp backend/music/music_ai.py thomasx@192.168.4.10:~/Cadence/backend/music/music_ai.py
ssh thomasx@192.168.4.10 "sudo systemctl restart cadence-music-ai.service"

# Or if Pi has internet access, pull directly on the Pi:
ssh thomasx@192.168.4.10 "cd ~/Cadence && git pull && sudo systemctl restart cadence-music.service"
```

### 5. Safe Power-Off Before Unplugging USB-C
- **From phone:** Open **Dev Lab** → scroll to the bottom → tap **⏻ Safe Shutdown Raspberry Pi…** → confirm in the Liquid Glass modal.
- **From SSH:** `sudo shutdown -h now` (or `sudo reboot`).
- Always wait until the Pi's **green ACT LED stays off for 5 seconds** before unplugging USB-C power to protect the 64 GB microSD card.

---

## Part B: Full Raspberry Pi 4B (8 GB) Setup From Scratch

### 1. OS, Power & Thermal Prerequisites
- **Board:** Raspberry Pi 4B (8 GB RAM) with **5V 3A (15W) USB-C power supply** (never use a 15V fixed adapter or low-power laptop USB-A port).
- **Storage:** 64 GB microSD card flashed with **Raspberry Pi OS (64-bit / ARM64)**.
- **Cooling (recommended):** Official Pi 4 heatsink + case fan. Enable temperature-controlled fan in `/boot/firmware/config.txt`:
  ```ini
  dtoverlay=gpio-fan,gpiopin=14,temp=60000
  ```

### 2. Install System Dependencies, Node.js, `uv`, and Ollama (`qwen2.5:3b` + `1.5b`)
SSH into the Raspberry Pi (`ssh thomasx@thomas-pi.local`):

```bash
sudo apt-get update
sudo apt-get install -y nodejs libsndfile1 ffmpeg curl
node -v   # v20+

# Install uv (fast Python 3.12 virtualenv manager)
curl -LsSf https://astral.sh/uv/install.sh | sh
source ~/.local/bin/env

# Install Ollama & pull both offline AI DJ models (live-switchable in Dev Lab)
curl -fsSL https://ollama.com/install.sh | sh
sudo systemctl enable --now ollama
ollama pull qwen2.5:3b      # ~1.9 GB (default, smarter CN/EN reasoning)
ollama pull qwen2.5:1.5b    # ~986 MB (faster / lower-RAM fallback)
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

### 4. Bind Local MP3s, Extract Acoustic Features & 64-Bar Waveforms
Place your local audio files in `~/Cadence/samples/local_audio/` named `shortlist_01.mp3` .. `shortlist_100.mp3` (gitignored, never committed), then run 4-core acoustic DSP and waveform extraction:

```bash
cd ~/Cadence
.venv/bin/python scripts/analyze_audio_features.py --workers 4 --write-catalog
.venv/bin/python scripts/extract_waveforms.py --workers 4
```

- `analyze_audio_features.py` measures real BPM, RMS energy, and spectral centroid across all 98 local MP3s in ~35 s → `evidence/measured_audio_features.json`.
- `extract_waveforms.py` builds 64-bar normalized loudness envelopes for the Player waveform scrubber → `evidence/track_waveforms.json`.

### 5. Enable Auto-Start Edge Services (`systemd`) & Passwordless Mobile Controls
Four `systemd` services keep the entire AIoT stack warm in the 8 GB RAM on boot:

1. **`ollama.service` (`:11434`):** Local LLM runtime for offline AI DJ (`qwen2.5:3b` / `qwen2.5:1.5b`).
2. **`cadence-music.service` (`:8765`, Thomas):** Runs `node backend/music/server.js` with `HOST=0.0.0.0`, `CATALOG_MODE=shortlist_180` (via systemd drop-in `/etc/systemd/system/cadence-music.service.d/catalog180.conf`), `AUDIO_CACHE_MAX_MB=64` (on-demand LRU RAM cache, live-toggleable to preload all 178 MP3s), and `FADE_MODE=adaptive`.
3. **`cadence-music-ai.service` (`:8767`, Thomas):** Runs `backend/music/music_ai.py --threads 4` with `HF_HUB_DISABLE_XET=1` and `ATEN_CPU_CAPABILITY=default`. Encodes **3 segments per track (Intro / Verse / Chorus = 294 LAION-CLAP vectors)** into `.cadence-cache/clap_3seg_embeddings.npz`, builds the segment-aware `evidence/music_compatibility_matrix.json`, and warms Ollama `qwen2.5:3b` (`~22 s` subsequent boot from cache).
4. **`cadence-edge-ai.service` (`:8766`, Charles):** Runs `backend/inference/edge_daemon.py --enable-siglip --threads 4` to keep YAMNet v1, Places365 ResNet-18, and SigLIP-2 warm in RAM.

To allow the mobile Dev Lab UI to restart services, reboot, or safely shut down the Pi without a password prompt, add least-privilege `sudoers` rules in `/etc/sudoers.d/cadence-controls` (`chmod 440`, owned by `root:root`):

```text
thomasx ALL=(ALL) NOPASSWD: /usr/sbin/shutdown -h now, /usr/sbin/reboot, /usr/bin/systemctl restart cadence-music.service, /usr/bin/systemctl restart cadence-music-ai.service, /usr/bin/systemctl restart cadence-edge-ai.service, /usr/bin/systemctl restart ollama.service
```

### 6. Configure ESP32 `Cadence-Media` Wi-Fi Profile (Static IP `192.168.4.10`)
```bash
sudo nmcli con add type wifi ifname wlan0 con-name Cadence-Media ssid Cadence-Media \
  wifi-sec.key-mgmt wpa-psk wifi-sec.psk cadence-bench \
  ipv4.method manual ipv4.addresses 192.168.4.10/24 ipv4.gateway 192.168.4.1 \
  connection.autoconnect yes connection.autoconnect-priority 5
```

---

## Part C: Quick Local Laptop / Desktop Run (Development & Testing)

1. Ensure **Node.js v18+** and **Python 3.11/3.12** are installed (zero `npm install` required).
2. Start the local server:
   ```bash
   node backend/music/server.js
   ```
3. Open `http://127.0.0.1:8765/` in Chrome, Safari, or Edge.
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

- **Phone browser has no audio after tapping Play:** Confirm phone is not muted, browser tab is in the foreground (mobile OS suspends Web Audio when screen locks), and MP3s are present in `samples/local_audio/`.
- **Cannot reach `http://192.168.4.10:8765/` at school:** Verify both phone and Pi are joined to `Cadence-Media` (password `cadence-bench`). Wait ~30 s after powering the Pi for Wi-Fi association + RAM audio caching to complete.
- **ESP32 Debug Drawer says "ESP32 unreachable":** Ensure Gianna's ESP32-S3 is powered on and serving on `http://192.168.4.1` (port 80). If its IP changed, edit the URL box at the top of the ESP32 drawer and tap **Check**.
- **PyTorch `SIGILL` on Raspberry Pi 4B:** Always install the official ARM64 CPU wheel (`--index-url https://download.pytorch.org/whl/cpu torch==2.7.1 torchvision==0.22.1`) rather than the CUDA server wheel from default PyPI.
- **`tensorflow_hub` missing `pkg_resources`:** Pin `setuptools==80.9.0` inside `.venv`.
- **Offline operation on `Cadence-Media` AP:** Because the ESP32 AP has no internet access, start `cadence-edge-ai.service` and `cadence-music-ai.service` once while on normal Wi-Fi so `.cadence-cache/` (HF weights + `clap_3seg_embeddings.npz`) and Ollama `qwen2.5:3b` / `1.5b` are fully cached locally before switching to `Cadence-Media`.
