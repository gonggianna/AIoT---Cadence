"""Member C — Edge Music Intelligence Service for Raspberry Pi 4B (8 GB).

Pure Member C ownership (Music Planning, Recommendation & Playback):
1. Audio-Text Semantic Embeddings (LAION-CLAP) over the 30-song local MP3 catalog:
   - Encodes real audio waveforms into 512-D embeddings stored in RAM.
   - Precomputes a 30x30 Musical Transition Compatibility Matrix combining
     CLAP acoustic similarity, measured BPM ratio compatibility, and spectral smoothness.
   - Supports zero-shot natural-language music search (POST /vibe-query).
2. Local Offline Edge AI DJ (via Ollama qwen2.5:1.5b):
   - Translates listener natural-language vibe requests into structured music preferences
     + CLAP semantic query (100% offline, zero cloud APIs).
   - Generates concise, transparent transition explanations for the mobile UI (POST /explain).
"""

import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import subprocess
import time
from urllib.request import ProxyHandler, Request, build_opener

import numpy as np


NO_PROXY_OPENER = build_opener(ProxyHandler({}))
CLAP_MODEL_ID = "laion/clap-htsat-unfused"


def read_rss_mb():
    try:
        for line in Path("/proc/self/status").read_text(encoding="utf-8").splitlines():
            if line.startswith("VmRSS:"):
                return round(int(line.split()[1]) / 1024.0, 1)
    except OSError:
        pass
    return None


def decode_audio_48k(file_path, offset_s=30.0, duration_s=12.0):
    cmd = [
        "ffmpeg", "-v", "error",
        "-ss", str(offset_s), "-t", str(duration_s),
        "-i", str(file_path),
        "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1",
    ]
    out = subprocess.check_output(cmd)
    y = np.frombuffer(out, dtype=np.float32)
    if len(y) < 48000 * 2:
        cmd[2:6] = ["-t", str(duration_s)]
        out = subprocess.check_output(cmd)
        y = np.frombuffer(out, dtype=np.float32)
    return y


def bpm_compatibility(bpm_a, bpm_b):
    if not bpm_a or not bpm_b:
        return 0.72
    ratios = [bpm_a / bpm_b, bpm_a / (bpm_b * 2.0), (bpm_a * 2.0) / bpm_b]
    best_diff = min(abs(r - 1.0) for r in ratios)
    return max(0.0, min(1.0, 1.0 - best_diff / 0.35))


def centroid_compatibility(cen_a, cen_b):
    if not cen_a or not cen_b:
        return 0.75
    return max(0.0, min(1.0, 1.0 - abs(cen_a - cen_b) / 2200.0))


class MemberCMusicAI:
    def __init__(self, args):
        self.args = args
        self.clap_model = None
        self.clap_processor = None
        self.track_ids = []
        self.embeddings = None  # shape (N, 512), L2-normalized
        self.compat_matrix = {}
        self.catalog = json.loads(args.catalog.read_text(encoding="utf-8"))
        self.ollama_model = args.ollama_model
        self.ollama_url = args.ollama_url
        self.last_dj_note = None

        t0 = time.perf_counter()
        print("[MusicAI] Loading LAION-CLAP music embedding model into RAM...", flush=True)
        import torch
        from transformers import ClapModel, ClapProcessor

        torch.set_num_threads(args.threads)
        if hasattr(torch.backends, "mkldnn"):
            torch.backends.mkldnn.enabled = False
        self.torch = torch
        cache_dir = str(args.cache.resolve() / "hf")
        self.clap_processor = ClapProcessor.from_pretrained(CLAP_MODEL_ID, cache_dir=cache_dir)
        self.clap_model = ClapModel.from_pretrained(CLAP_MODEL_ID, cache_dir=cache_dir).eval()

        self._load_or_build_embeddings()
        self._build_compatibility_matrix()
        self._warm_ollama()
        self.warmup_s = round(time.perf_counter() - t0, 2)
        print(f"[MusicAI] Ready in {self.warmup_s}s | Tracks indexed: {len(self.track_ids)} | "
              f"RSS: {read_rss_mb()} MB", flush=True)

    def _extract_tensor(self, out):
        if hasattr(out, "pooler_output") and out.pooler_output is not None:
            return out.pooler_output
        return out

    def _embed_audio(self, waveform_48k):
        inputs = self.clap_processor(audio=waveform_48k, sampling_rate=48000, return_tensors="pt")
        with self.torch.inference_mode():
            feat = self._extract_tensor(self.clap_model.get_audio_features(**inputs))
            feat = feat / feat.norm(dim=-1, keepdim=True).clamp_min(1e-8)
        return feat[0].cpu().numpy().astype(np.float32)

    def _embed_text(self, text):
        inputs = self.clap_processor(text=[text], return_tensors="pt", padding=True)
        with self.torch.inference_mode():
            feat = self._extract_tensor(self.clap_model.get_text_features(**inputs))
            feat = feat / feat.norm(dim=-1, keepdim=True).clamp_min(1e-8)
        return feat[0].cpu().numpy().astype(np.float32)

    def _load_or_build_embeddings(self):
        cache_file = self.args.embedding_cache
        if cache_file.is_file():
            data = np.load(cache_file, allow_pickle=False)
            self.track_ids = [str(x) for x in data["track_ids"].tolist()]
            self.embeddings = data["embeddings"].astype(np.float32)
            print(f"[MusicAI] Loaded cached CLAP embeddings for {len(self.track_ids)} tracks from {cache_file}", flush=True)
            return

        ids = []
        vecs = []
        for track in self.catalog:
            tid = track["id"]
            audio_path = None
            for ext in (".mp3", ".wav", ".m4a"):
                cand = self.args.audio_dir / f"{tid}{ext}"
                if cand.is_file():
                    audio_path = cand
                    break
            if not audio_path:
                continue
            t0 = time.perf_counter()
            y = decode_audio_48k(audio_path)
            vec = self._embed_audio(y)
            ids.append(tid)
            vecs.append(vec)
            print(f"[MusicAI] CLAP embedded {tid} ({track['title']}) in {time.perf_counter() - t0:.2f}s", flush=True)

        if vecs:
            self.track_ids = ids
            self.embeddings = np.stack(vecs, axis=0)
            cache_file.parent.mkdir(parents=True, exist_ok=True)
            np.savez_compressed(cache_file, track_ids=np.array(ids), embeddings=self.embeddings)
            print(f"[MusicAI] Saved CLAP embeddings to {cache_file}", flush=True)

    def _build_compatibility_matrix(self):
        if self.embeddings is None or not len(self.track_ids):
            return
        by_id = {t["id"]: t for t in self.catalog}
        sim_mat = np.clip(self.embeddings @ self.embeddings.T, -1.0, 1.0)
        matrix = {}
        for i, id_a in enumerate(self.track_ids):
            ta = by_id.get(id_a, {})
            row = {}
            for j, id_b in enumerate(self.track_ids):
                if i == j:
                    continue
                tb = by_id.get(id_b, {})
                clap_sim = float((sim_mat[i, j] + 1.0) / 2.0)  # map [-1,1] -> [0,1]
                bpm_sim = bpm_compatibility(ta.get("measured_bpm") or ta.get("bpm"), tb.get("measured_bpm") or tb.get("bpm"))
                cen_sim = centroid_compatibility(ta.get("spectral_centroid_hz"), tb.get("spectral_centroid_hz"))
                score = round(0.55 * clap_sim + 0.25 * bpm_sim + 0.20 * cen_sim, 4)
                row[id_b] = score
            matrix[id_a] = row
        self.compat_matrix = matrix
        self.args.compat_out.parent.mkdir(parents=True, exist_ok=True)
        self.args.compat_out.write_text(json.dumps({
            "model": CLAP_MODEL_ID,
            "tracks": len(self.track_ids),
            "weights": {"clap_acoustic_similarity": 0.55, "bpm_ratio_compatibility": 0.25, "spectral_smoothness": 0.20},
            "matrix": matrix,
        }, indent=2), encoding="utf-8")
        print(f"[MusicAI] Built 30x30 Musical Transition Compatibility Matrix -> {self.args.compat_out}", flush=True)

    def _warm_ollama(self):
        try:
            payload = json.dumps({
                "model": self.ollama_model,
                "prompt": "Reply with OK.",
                "stream": False,
                "keep_alive": "60m",
                "options": {"num_predict": 4},
            }).encode("utf-8")
            req = Request(f"{self.ollama_url}/api/generate", data=payload,
                          headers={"Content-Type": "application/json"}, method="POST")
            with NO_PROXY_OPENER.open(req, timeout=45.0) as resp:
                resp.read()
            print(f"[MusicAI] Ollama {self.ollama_model} warmed and pinned in RAM (keep_alive=60m)", flush=True)
        except Exception as exc:
            print(f"[MusicAI] Ollama warmup skipped ({exc})", flush=True)

    def call_ollama(self, prompt, max_tokens=80):
        payload = json.dumps({
            "model": self.ollama_model,
            "prompt": prompt,
            "stream": False,
            "keep_alive": "60m",
            "options": {"temperature": 0.4, "num_predict": max_tokens},
        }).encode("utf-8")
        req = Request(f"{self.ollama_url}/api/generate", data=payload,
                      headers={"Content-Type": "application/json"}, method="POST")
        with NO_PROXY_OPENER.open(req, timeout=45.0) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        return (data.get("response") or "").strip()

    def search_by_vibe(self, user_prompt, language_filter=None, top_k=5):
        t0 = time.perf_counter()
        clap_query = user_prompt
        dj_note = None
        inferred_lang = language_filter
        # Use local Ollama to translate CN/EN vibe into a rich English acoustic query + short DJ note
        try:
            llm_prompt = (
                "Return compact JSON only with keys clap_query (5-8 English musical words), "
                "language (zh, en, or any), dj_note (1 short sentence under 14 words). "
                f"Request: {user_prompt}\nJSON:"
            )
            raw = self.call_ollama(llm_prompt, max_tokens=50)
            start, end = raw.find("{"), raw.rfind("}")
            if start != -1 and end != -1:
                parsed = json.loads(raw[start : end + 1])
                if parsed.get("clap_query"):
                    clap_query = str(parsed["clap_query"])
                if not inferred_lang and parsed.get("language") in ("zh", "en"):
                    inferred_lang = parsed["language"]
                if parsed.get("dj_note"):
                    dj_note = str(parsed["dj_note"])
        except Exception:
            pass

        q_vec = self._embed_text(clap_query)
        sims = self.embeddings @ q_vec
        by_id = {t["id"]: t for t in self.catalog}
        ranked = []
        for idx, tid in enumerate(self.track_ids):
            track = by_id.get(tid, {})
            score = float((sims[idx] + 1.0) / 2.0)
            if inferred_lang and track.get("language", "").lower() == inferred_lang:
                score += 0.08
            ranked.append({
                "id": tid,
                "title": track.get("title", tid),
                "artist": track.get("artist", ""),
                "language": track.get("language", ""),
                "bpm": track.get("measured_bpm") or track.get("bpm"),
                "clap_score": round(score, 4),
            })
        ranked.sort(key=lambda x: x["clap_score"], reverse=True)
        top = ranked[:top_k]
        if not dj_note and top:
            dj_note = f"Matched \"{user_prompt}\" via CLAP audio embeddings -> {top[0]['title']} ({top[0]['artist']})."
        self.last_dj_note = dj_note
        return {
            "user_prompt": user_prompt,
            "clap_query": clap_query,
            "language_hint": inferred_lang or "any",
            "dj_note": dj_note,
            "latency_ms": round((time.perf_counter() - t0) * 1000.0, 1),
            "top_matches": top,
        }

    def explain_transition(self, from_track, to_track, context_summary, compat_score):
        t0 = time.perf_counter()
        prompt = (
            "You are Cadence, an offline AI DJ on a Raspberry Pi 4B. "
            "Write ONE concise sentence (max 24 words) explaining this music transition naturally to the listener. "
            f"From: {from_track}. To: {to_track}. Context: {context_summary}. "
            f"Acoustic compatibility score: {compat_score}/1.00.\nExplanation:"
        )
        try:
            text = self.call_ollama(prompt, max_tokens=55)
        except Exception:
            text = f"Smoothly transitioning from {from_track} to {to_track} (compatibility {compat_score})."
        self.last_dj_note = text
        return {"dj_note": text, "latency_ms": round((time.perf_counter() - t0) * 1000.0, 1)}

    def get_status(self):
        return {
            "status": "ready",
            "owner": "Member C (Music Intelligence)",
            "clap_model": CLAP_MODEL_ID,
            "ollama_model": self.ollama_model,
            "tracks_indexed": len(self.track_ids),
            "music_ai_rss_mb": read_rss_mb(),
            "warmup_s": self.warmup_s,
            "last_dj_note": self.last_dj_note,
        }


def make_handler(engine):
    class Handler(BaseHTTPRequestHandler):
        def _send(self, code, payload):
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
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
            if self.path == "/compatibility-matrix":
                return self._send(200, {"matrix": engine.compat_matrix})
            return self._send(404, {"error": "Not found"})

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8") if length > 0 else "{}"
            body = json.loads(raw or "{}")
            if self.path == "/vibe-query":
                prompt = str(body.get("prompt") or "").strip()
                if not prompt:
                    return self._send(400, {"error": "Missing prompt"})
                res = engine.search_by_vibe(prompt, language_filter=body.get("language"), top_k=int(body.get("top_k", 5)))
                return self._send(200, res)
            if self.path == "/explain":
                res = engine.explain_transition(
                    body.get("from_track", "current track"),
                    body.get("to_track", "next track"),
                    body.get("context", "context update"),
                    body.get("compat_score", "0.80"),
                )
                return self._send(200, res)
            return self._send(404, {"error": "Not found"})

    return Handler


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8767)
    parser.add_argument("--catalog", type=Path, default=Path("backend/music/catalog_30_shortlist.json"))
    parser.add_argument("--audio-dir", type=Path, default=Path("samples/local_audio"))
    parser.add_argument("--cache", type=Path, default=Path(".cadence-cache"))
    parser.add_argument("--embedding-cache", type=Path, default=Path(".cadence-cache/clap_30_embeddings.npz"))
    parser.add_argument("--compat-out", type=Path, default=Path("evidence/music_compatibility_matrix.json"))
    parser.add_argument("--ollama-url", default="http://127.0.0.1:11434")
    parser.add_argument("--ollama-model", default="qwen2.5:1.5b")
    parser.add_argument("--threads", type=int, default=4)
    args = parser.parse_args()

    engine = MemberCMusicAI(args)
    server = ThreadingHTTPServer((args.host, args.port), make_handler(engine))
    print(f"[MusicAI] Listening on http://{args.host}:{args.port}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
