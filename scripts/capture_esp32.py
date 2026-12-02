"""Capture live camera JPEGs and microphone WAVs from CadenceMedia.ino (ESP32-S3 Sense)
and emit validated v1 sensor_sample.schema.json JSONL lines on stdout.

Uses only the Python standard library. Designed to pipe directly into
backend/inference/cadence_inference.py.

Example (full live Hardware -> Inference -> Music pipeline):
  # Terminal 1: start music server
  node backend/music/server.js

  # Terminal 2: connect laptop to Wi-Fi "Cadence-Media" (password: cadence-bench), then run:
  python3 scripts/capture_esp32.py --media-dir samples/live_capture/run1 \\
    | python3 backend/inference/cadence_inference.py \\
        --media-root samples/live_capture/run1 \\
        --places-weights /path/to/resnet18_places365.pth.tar \\
        --audio-seconds 2.0 \\
        --post-url http://127.0.0.1:8765/context-update
"""

import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.request import ProxyHandler, Request, build_opener


NO_PROXY_OPENER = build_opener(ProxyHandler({}))


def fetch_bytes(url, timeout):
    req = Request(url, method="GET")
    with NO_PROXY_OPENER.open(req, timeout=timeout) as resp:
        if resp.status != 200:
            raise HTTPError(url, resp.status, f"HTTP {resp.status}", resp.headers, None)
        return resp.read()


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--esp-url", type=str, default="http://192.168.4.1",
                        help="Base URL of the ESP32-S3 running CadenceMedia.ino.")
    parser.add_argument("--session-id", type=str,
                        default="live-" + datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S"),
                        help="Session identifier shared across captured sensor_sample packets.")
    parser.add_argument("--media-dir", type=Path, default=Path("samples/live_capture/latest"),
                        help="Directory where captured frame-XXXX.jpg and clip-XXXX.wav files are saved.")
    parser.add_argument("--jsonl-out", type=Path, default=None,
                        help="Optional path to also save emitted sensor_sample JSONL for demo evidence.")
    parser.add_argument("--interval-ms", type=int, default=2500,
                        help="Minimum interval in milliseconds between samples (default: 2500).")
    parser.add_argument("--count", type=int, default=0,
                        help="Number of samples to capture (0 = run continuously until Ctrl+C).")
    parser.add_argument("--timeout", type=float, default=8.0,
                        help="HTTP timeout in seconds per ESP32 request (should exceed AUDIO_SECONDS).")
    parser.add_argument("--no-image", action="store_true", help="Skip /snapshot.jpg and emit image: null.")
    parser.add_argument("--no-audio", action="store_true", help="Skip /mic.wav and emit audio: null.")
    parser.add_argument("--skip-health", action="store_true", help="Skip initial /health check.")
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    base = args.esp_url.rstrip("/")
    media_dir = args.media_dir.resolve()
    media_dir.mkdir(parents=True, exist_ok=True)

    if not args.skip_health:
        try:
            health_raw = fetch_bytes(f"{base}/health", timeout=args.timeout)
            health = json.loads(health_raw.decode("utf-8"))
            print(f"[capture_esp32] Connected to {base}/health -> {health}", file=sys.stderr, flush=True)
        except Exception as exc:
            print(
                f"[capture_esp32] ERROR: Cannot reach ESP32 at {base}/health ({exc}). "
                f"Check that your laptop is joined to Wi-Fi 'Cadence-Media'.",
                file=sys.stderr,
                flush=True,
            )
            return 2

    jsonl_handle = args.jsonl_out.open("w", encoding="utf-8") if args.jsonl_out else None
    t0 = time.perf_counter()
    last_image_ms = -1
    index = 0

    try:
        while args.count == 0 or index < args.count:
            index += 1
            loop_start = time.perf_counter()
            sample_id = f"{index:04d}"

            # 1. Capture camera JPEG (/snapshot.jpg)
            image_obj = None
            if not args.no_image:
                try:
                    jpg = fetch_bytes(f"{base}/snapshot.jpg", timeout=args.timeout)
                    if jpg:
                        captured_ms = int((time.perf_counter() - t0) * 1000)
                        if captured_ms <= last_image_ms:
                            captured_ms = last_image_ms + 1
                        last_image_ms = captured_ms
                        img_name = f"frame-{sample_id}.jpg"
                        (media_dir / img_name).write_bytes(jpg)
                        image_obj = {"ref": img_name, "captured_at_ms": captured_ms}
                except (HTTPError, URLError, OSError) as exc:
                    print(f"[capture_esp32] sample {sample_id}: /snapshot.jpg failed ({exc}); emitting image=null",
                          file=sys.stderr, flush=True)

            # 2. Capture microphone WAV (/mic.wav)
            audio_obj = None
            if not args.no_audio:
                audio_start_ms = int((time.perf_counter() - t0) * 1000)
                try:
                    wav = fetch_bytes(f"{base}/mic.wav", timeout=args.timeout)
                    if wav:
                        audio_end_ms = max(audio_start_ms + 1, int((time.perf_counter() - t0) * 1000))
                        wav_name = f"clip-{sample_id}.wav"
                        (media_dir / wav_name).write_bytes(wav)
                        audio_obj = {
                            "ref": wav_name,
                            "start_at_ms": audio_start_ms,
                            "end_at_ms": audio_end_ms,
                        }
                except (HTTPError, URLError, OSError) as exc:
                    print(f"[capture_esp32] sample {sample_id}: /mic.wav failed ({exc}); emitting audio=null",
                          file=sys.stderr, flush=True)

            observed_at_ms = max(
                int((time.perf_counter() - t0) * 1000),
                image_obj["captured_at_ms"] if image_obj else 0,
                audio_obj["end_at_ms"] if audio_obj else 0,
            )

            packet = {
                "session_id": args.session_id,
                "sample_id": sample_id,
                "observed_at_ms": observed_at_ms,
                "image": image_obj,
                "audio": audio_obj,
                "imu": None,
            }
            line = json.dumps(packet, allow_nan=False)
            print(line, flush=True)
            if jsonl_handle:
                jsonl_handle.write(line + "\n")
                jsonl_handle.flush()

            if args.count == 0 or index < args.count:
                elapsed_ms = (time.perf_counter() - loop_start) * 1000.0
                wait_ms = args.interval_ms - elapsed_ms
                if wait_ms > 0:
                    time.sleep(wait_ms / 1000.0)
    except KeyboardInterrupt:
        print(f"[capture_esp32] Stopped after {index} samples.", file=sys.stderr, flush=True)
    finally:
        if jsonl_handle:
            jsonl_handle.close()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
