"""Persistent Warm Edge AI Inference Daemon for Raspberry Pi 4B (8 GB).

Keeps multimodal vision + audio models resident in RAM (SigLIP-2 + Places365 + YAMNet)
so there is zero cold-start reload delay when processing real ESP32 captures or replaying
saved sessions to the Cadence music server.
"""

import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import threading
import time
from urllib.request import ProxyHandler, Request, build_opener

from cadence_inference import (
    SIGLIP_SCENES,
    SessionState,
    load_contract,
    predict_scene,
    predict_sounds,
    update_change,
)
from cadence_models import AUDIO_MAP, PLACES_LABELS, download, load_predictor


NO_PROXY_OPENER = build_opener(ProxyHandler({}))


def read_rss_mb():
    try:
        for line in Path("/proc/self/status").read_text(encoding="utf-8").splitlines():
            if line.startswith("VmRSS:"):
                return round(int(line.split()[1]) / 1024.0, 1)
    except OSError:
        pass
    return None


class EdgeAIEngine:
    def __init__(self, args):
        self.args = args
        self.lock = threading.Lock()
        self.replay_running = False
        self.last_result = None
        self.total_inferences = 0
        self.last_latency_ms = None
        self.models_loaded = []
        self.context_validator = load_contract("context_update")

        t0 = time.perf_counter()
        print("[EdgeAI] Warming up multimodal models in RAM...", flush=True)
        audio_classes = {label: {"audioset": [mid]} for label, mid in AUDIO_MAP.items()}
        self.sound_predictor, _ = load_predictor("yamnet", audio_classes, args)
        self.models_loaded.append("yamnet_v1")

        self.places_predictor = None
        if args.places_weights and args.places_weights.is_file():
            labels_path = args.places_labels or download(PLACES_LABELS, args.cache.resolve() / "categories_places365.txt")
            native_scenes = {
                line.split()[0]: {"places365": [line.split()[0]]}
                for line in labels_path.read_text(encoding="utf-8").splitlines() if line.strip()
            }
            args.places_labels = labels_path
            self.places_predictor, _ = load_predictor("places365", native_scenes, args)
            self.models_loaded.append("places365_resnet18")

        self.siglip_predictor = None
        if args.enable_siglip:
            self.siglip_predictor, _ = load_predictor("siglip2", SIGLIP_SCENES, args)
            self.models_loaded.append("siglip2_base_patch16_224")

        self.active_scene_model = "siglip2" if self.siglip_predictor else "places365"
        self.warmup_s = round(time.perf_counter() - t0, 2)
        print(f"[EdgeAI] Ready in {self.warmup_s}s | Models: {self.models_loaded} | "
              f"Daemon RSS: {read_rss_mb()} MB", flush=True)

    def get_status(self):
        return {
            "status": "ready",
            "models_loaded": self.models_loaded,
            "active_scene_model": self.active_scene_model,
            "daemon_rss_mb": read_rss_mb(),
            "warmup_s": self.warmup_s,
            "replay_running": self.replay_running,
            "total_inferences": self.total_inferences,
            "last_latency_ms": self.last_latency_ms,
            "last_result": self.last_result,
        }

    def infer_pair(self, image_path, audio_path, session_state, session_id, sample_id, observed_at_ms, scene_model=None):
        model_name = scene_model or self.active_scene_model
        predictor = self.siglip_predictor if (model_name == "siglip2" and self.siglip_predictor) else self.places_predictor
        if predictor is None:
            model_name = "siglip2" if self.siglip_predictor else "places365"
            predictor = self.siglip_predictor or self.places_predictor

        t0 = time.perf_counter()
        threshold = 0.20 if model_name == "siglip2" else self.args.scene_threshold
        scene = None
        if image_path and image_path.is_file() and predictor is not None:
            scene = predict_scene(image_path, predictor, threshold, scene_model=model_name)
        sounds = None
        if audio_path and audio_path.is_file():
            sounds = predict_sounds(audio_path, self.sound_predictor, top_k=3)
        change = update_change(session_state, scene, observed_at_ms if image_path else None, sample_id, self.args.scene_persistence)
        latency_ms = round((time.perf_counter() - t0) * 1000.0, 1)

        packet = {
            "session_id": session_id,
            "sample_id": sample_id,
            "observed_at_ms": observed_at_ms,
            "scene": scene,
            "sound_events": sounds,
            "activity": "unknown",
            "change": change,
        }
        self.context_validator.validate(packet)
        self.total_inferences += 1
        self.last_latency_ms = latency_ms
        self.last_result = {
            "scene_model": model_name,
            "latency_ms": latency_ms,
            "scene": scene,
            "top_sound": sounds[0] if sounds else None,
            "change": change,
        }
        return packet, latency_ms

    def post_to_music_server(self, packet):
        payload = json.dumps(packet, allow_nan=False).encode("utf-8")
        req = Request(self.args.music_url, data=payload, headers={"Content-Type": "application/json"}, method="POST")
        with NO_PROXY_OPENER.open(req, timeout=5.0) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def start_replay(self, capture_dir, max_frames=8, delay_s=2.0, scene_model=None):
        with self.lock:
            if self.replay_running:
                return {"accepted": False, "error": "A replay session is already running"}
            self.replay_running = True

        def _worker():
            try:
                jpgs = sorted(capture_dir.glob("frame-*.jpg"))
                wavs = sorted(capture_dir.glob("clip-*.wav"))
                if not jpgs:
                    print(f"[EdgeAI] No frame-*.jpg found in {capture_dir}", flush=True)
                    return
                # Evenly sample across the entire captured walk so scene transitions appear
                step = max(1, len(jpgs) // max_frames)
                picked_indices = list(range(0, len(jpgs), step))[:max_frames]
                session_id = f"pi-replay-{int(time.time())}"
                state = SessionState()
                now_ms = int(time.time() * 1000)
                print(f"[EdgeAI] Starting real capture replay ({len(picked_indices)} frames from {capture_dir})", flush=True)
                for seq, idx in enumerate(picked_indices, 1):
                    img = jpgs[idx]
                    aud = wavs[idx] if idx < len(wavs) else (wavs[-1] if wavs else None)
                    packet, latency_ms = self.infer_pair(
                        img, aud, state, session_id, f"{seq:02d}", now_ms + seq * 2000, scene_model=scene_model
                    )
                    resp = self.post_to_music_server(packet)
                    print(f"[EdgeAI] frame {seq}/{len(picked_indices)} ({img.name}): "
                          f"scene={packet['scene']} change={packet['change']['state']} "
                          f"latency={latency_ms}ms -> music={resp.get('action')}", flush=True)
                    if seq < len(picked_indices):
                        time.sleep(delay_s)
            except Exception as exc:
                print(f"[EdgeAI] Replay error: {exc}", flush=True)
            finally:
                with self.lock:
                    self.replay_running = False

        threading.Thread(target=_worker, daemon=True).start()
        return {"accepted": True, "capture_dir": str(capture_dir), "max_frames": max_frames, "scene_model": scene_model or self.active_scene_model}


def make_handler(engine):
    class Handler(BaseHTTPRequestHandler):
        def _send(self, code, payload):
            body = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format, *args):
            pass

        def do_GET(self):
            if self.path == "/status":
                return self._send(200, engine.get_status())
            return self._send(404, {"error": "Not found"})

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8") if length > 0 else "{}"
            body = json.loads(raw or "{}")
            if self.path == "/replay-session":
                capture_dir = Path(body.get("capture_dir") or engine.args.default_capture_dir)
                max_frames = int(body.get("max_frames", 8))
                delay_s = float(body.get("delay_s", 2.0))
                scene_model = body.get("scene_model")
                res = engine.start_replay(capture_dir, max_frames=max_frames, delay_s=delay_s, scene_model=scene_model)
                return self._send(200 if res.get("accepted") else 409, res)
            return self._send(404, {"error": "Not found"})

    return Handler


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8766)
    parser.add_argument("--music-url", default="http://127.0.0.1:8765/context-update")
    parser.add_argument("--places-weights", type=Path, default=Path("backend/inference/resnet18_places365.pth.tar"))
    parser.add_argument("--places-labels", type=Path, default=None)
    parser.add_argument("--enable-siglip", action="store_true")
    parser.add_argument("--siglip-revision", type=str, default=None)
    parser.add_argument("--cache", type=Path, default=Path(".cadence-cache"))
    parser.add_argument("--threads", type=int, default=4)
    parser.add_argument("--audio-seconds", type=float, default=2.0)
    parser.add_argument("--scene-threshold", type=float, default=0.35)
    parser.add_argument("--scene-persistence", type=int, default=2)
    parser.add_argument("--default-capture-dir", type=Path, default=Path("samples/live_capture/session1"))
    args = parser.parse_args()
    args.device = "cpu"

    engine = EdgeAIEngine(args)
    server = ThreadingHTTPServer((args.host, args.port), make_handler(engine))
    print(f"[EdgeAI] Listening on http://{args.host}:{args.port} (POST /replay-session, GET /status)", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
