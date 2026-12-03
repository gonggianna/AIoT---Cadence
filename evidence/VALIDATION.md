# Cadence Member C Validation Summary (Weeks 1–5 · Raspberry Pi 4B Edge)

This document separates **automated and Raspberry Pi 4B hardware verification executed in this build** from **final field-demo filming checks**.

---

## 1. Automated Software & Contract Checks (8/8 PASS on Windows & Raspberry Pi 4B ARM64)

1. **Contract & Ranking Unit Tests (`tests/test_core.js`):** Validates strict `context_update.schema.json` and `crossfade_command.schema.json` rules, Places365/YAMNet energy mapping, contrasting two-profile rankings, context-energy mismatch guard, continuous/classic fade selection, and constant-power cosine/sine envelopes.
2. **Recommender State Machine Tests (`tests/test_recommender.js`):** Verifies 0 crossfades on stable/candidate sequences, exact 1 crossfade per confirmed `(session_id, event_id)` pair under duplicate retries, cross-session isolation, Like/Skip online learning, and dual-catalog (`playable_10` / `shortlist_30`) switching.
3. **Simulated Browser Player Tests (`tests/test_player.js`):** Exercises `backend/music/player.js` with a fake DOM and AudioContext clock for playback start, 3 s / 10 s crossfade overlap, playback-layer deduplication, and stop cancellation.
4. **Live Localhost HTTP + SSE Integration Test (`tests/test_http_integration.js`):** Starts `backend/music/server.js`, connects a live SSE subscriber, replays ordered fixtures, verifies HTTP 400 on malformed payloads, and checks `/feedback`, `/catalog-mode`, `/compare`, `/playback-ack`, and `/logs`.
5. **Inference-to-Music Integration Test (`tests/test_inference_to_music_integration.js`):** Verifies schema contracts, `SCENE_MAP`/`AUDIO_MAP` coverage, and live JSONL → HTTP → SSE crossfade & deduplication.
6. **3-Stage Hardware-to-Music E2E Test (`tests/test_esp32_to_music_e2e.js`):** Simulates `CadenceMedia.ino` → `capture_esp32.py` (including camera dropout) → persistence filter → bridge → live SSE crossfade.
7. **Week 4 Reliability Evaluation (`tests/run_week4_eval.js`):** Writes `evidence/week4_evaluation_report.json` and `evidence/WEEK4_EVALUATION.md` (0 false-positive fades across 10 stable runs; 20/20 confirmed transitions with 10/10 duplicate retries suppressed; contrasting User A vs. User B tracks).
8. **Offline Numerical Audio Checks (`tests/check_audio.py`):** Validates all 10 WAV files and 4 contrasting pairs at 3 s and 10 s overlap for zero silence gaps and zero PCM clipping (`evidence/audio_checks.json`).

---

## 2. Live Raspberry Pi 4B (8 GB) Hardware Verification Executed (`thomas-pi`)

- **Edge Node Specs Verified:** Raspberry Pi 4B 8 GB (`aarch64`, 7.6 GiB RAM, 64 GB microSD with 48 GB free), Node.js `v20.19.2`, Python `3.12.16` (`.venv`), `torch 2.7.1+cpu`, `tensorflow 2.19.1`, `ollama qwen2.5:1.5b`.
- **30-Song Local MP3 RAM Cache (`cadence-music.service`):** All 30 shortlist MP3s bound and preloaded into RAM (**173.3 MB**, `X-Cadence-Cache: RAM`), served over LAN to mobile phone browser.
- **4-Core Acoustic DSP Extraction (`evidence/measured_audio_features.json`):** Measured real BPM, RMS energy, and spectral centroid across all 30 local MP3s on Pi 4B in **13.11 s**.
- **LAION-CLAP 30-Song Embedding & Compatibility Matrix (`evidence/music_compatibility_matrix.json`):** Encoded all 30 local MP3 waveforms into 512-D CLAP vectors on Pi 4B (~1.3 s/track), built the 30×30 transition compatibility matrix, and verified live offline `/vibe-request` semantic retrieval (e.g. `"warm relaxing Chinese acoustic folk for an evening walk"` → Top-5: *小幸运*, *旅行的意义*, *稻香*, *Let Her Go*, *Count on Me*).
- **Continuous Adaptive Crossfade Verified Live:** Verified `POST /next-track` under `FADE_MODE=adaptive` dynamically computing intermediate crossfade durations (e.g. `9300 ms`) from energy contrast + CLAP compatibility.
- **5-Model Co-Residency & Memory Headroom Verified:** With Member A's warm sensing daemon (`yamnet_v1` + `places365_resnet18` + `siglip2_base_patch16_224`, 1.74 GB RSS) and Member C's music stack (`cadence-music` + `LAION-CLAP` + `Ollama qwen2.5:1.5b`) running simultaneously, total Pi RAM usage was **3.04 GB / 7.8 GB (38.9%)** at **63.3°C**, preserving **4.78 GB free headroom** for Member A.

---

## 3. Remaining Field-Demo & Delivery Items

- Live end-to-end outdoor/indoor walkthrough with Member B's physical ESP32-S3 Sense (`Cadence-Media` AP) + Pi 4B + phone browser.
- Recording and exporting final two-user sequential demo sessions (`cadence-live-recording.webm` + `cadence-playback-log.json`) and assembling the final presentation video.
