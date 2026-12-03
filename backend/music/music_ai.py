"""Thomas — Edge Music Intelligence Service for Raspberry Pi 4B (8 GB).

Pure Thomas ownership (Music Planning, Recommendation & Playback):
1. Multi-Segment Audio-Text Semantic Embeddings (LAION-CLAP) over the local MP3 catalog:
   - Encodes 3 structural segments per track (Intro / Verse / Chorus) into 512-D vectors
     held in RAM (N x 3 x 512 + global N x 512).
   - Precomputes a Segment-Aware Musical Transition Compatibility Matrix combining
     outgoing-chorus -> incoming-intro CLAP similarity, global CLAP similarity,
     measured BPM ratio compatibility, and spectral smoothness.
   - Supports zero-shot natural-language music search (POST /vibe-query) with
     segment-level max-pooling.
2. Local Offline Edge AI DJ (via Ollama qwen2.5:3b):
   - Translates listener natural-language vibe requests into structured music preferences
     + CLAP semantic query (100% offline, zero cloud APIs).
   - Generates concise, transparent transition explanations for the mobile UI (POST /explain).
"""

import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import subprocess
import threading
import time
from urllib.request import ProxyHandler, Request, build_opener

import numpy as np


NO_PROXY_OPENER = build_opener(ProxyHandler({}))
CLAP_MODEL_ID = "laion/clap-htsat-unfused"
SEGMENT_NAMES = ("intro", "verse", "chorus")
SEGMENT_RATIOS = (0.12, 0.45, 0.72)


def read_rss_mb():
    try:
        for line in Path("/proc/self/status").read_text(encoding="utf-8").splitlines():
            if line.startswith("VmRSS:"):
                return round(int(line.split()[1]) / 1024.0, 1)
    except OSError:
        pass
    return None


def probe_duration_s(file_path):
    try:
        out = subprocess.check_output([
            "ffprobe", "-v", "error",
            "-show_entries", "format=duration",
            "-of", "default=noprint_wrappers=1:nokey=1",
            str(file_path),
        ], stderr=subprocess.DEVNULL).decode("utf-8").strip()
        dur = float(out)
        if dur > 10.0:
            return dur
    except Exception:
        pass
    return 180.0


def decode_audio_48k(file_path, offset_s=30.0, duration_s=10.0):
    cmd = [
        "ffmpeg", "-v", "error",
        "-ss", f"{max(0.0, offset_s):.2f}", "-t", str(duration_s),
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
        self.embeddings = None      # shape (N, 512), L2-normalized global mean
        self.seg_embeddings = None  # shape (N, 3, 512), L2-normalized [intro, verse, chorus]
        self.compat_matrix = {}
        self.catalog = json.loads(args.catalog.read_text(encoding="utf-8"))
        self.ollama_model = args.ollama_model
        self.ollama_url = args.ollama_url
        self.model_switching = False
        self.switching_to = None
        self._swap_lock = threading.Lock()
        self._swap_gen = 0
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
        seg_count = int(self.seg_embeddings.shape[1]) if self.seg_embeddings is not None else 1
        print(f"[MusicAI] Ready in {self.warmup_s}s | Tracks: {len(self.track_ids)} x {seg_count} segments "
              f"| Ollama: {self.ollama_model} | RSS: {read_rss_mb()} MB", flush=True)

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
            if "seg_embeddings" in data and len(data["track_ids"]) > 0:
                self.track_ids = [str(x) for x in data["track_ids"].tolist()]
                self.embeddings = data["embeddings"].astype(np.float32)
                self.seg_embeddings = data["seg_embeddings"].astype(np.float32)
                print(
                    f"[MusicAI] Loaded cached 3-segment CLAP embeddings for {len(self.track_ids)} tracks "
                    f"({len(self.track_ids) * self.seg_embeddings.shape[1]} vectors) from {cache_file}",
                    flush=True,
                )
                return

        ids = []
        global_vecs = []
        seg_vecs = []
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
            dur = probe_duration_s(audio_path)
            per_track_segs = []
            for ratio in SEGMENT_RATIOS:
                offset_s = max(0.0, min(dur - 11.0, dur * ratio))
                y = decode_audio_48k(audio_path, offset_s=offset_s, duration_s=10.0)
                per_track_segs.append(self._embed_audio(y))
            seg_arr = np.stack(per_track_segs, axis=0)  # (3, 512)
            mean_vec = np.mean(seg_arr, axis=0)
            mean_vec = mean_vec / max(1e-8, float(np.linalg.norm(mean_vec)))
            ids.append(tid)
            global_vecs.append(mean_vec.astype(np.float32))
            seg_vecs.append(seg_arr.astype(np.float32))
            print(
                f"[MusicAI] CLAP 3-seg embedded {tid} ({track['title']}) in {time.perf_counter() - t0:.2f}s",
                flush=True,
            )

        if global_vecs:
            self.track_ids = ids
            self.embeddings = np.stack(global_vecs, axis=0)
            self.seg_embeddings = np.stack(seg_vecs, axis=0)
            cache_file.parent.mkdir(parents=True, exist_ok=True)
            np.savez_compressed(
                cache_file,
                track_ids=np.array(ids),
                embeddings=self.embeddings,
                seg_embeddings=self.seg_embeddings,
            )
            print(f"[MusicAI] Saved 3-segment CLAP embeddings to {cache_file}", flush=True)

    def _build_compatibility_matrix(self):
        if self.embeddings is None or not len(self.track_ids):
            return
        by_id = {t["id"]: t for t in self.catalog}
        global_sim = np.clip(self.embeddings @ self.embeddings.T, -1.0, 1.0)
        if self.seg_embeddings is not None and self.seg_embeddings.shape[1] >= 3:
            # Outgoing chorus (idx 2) -> Incoming intro (idx 0) structural handoff similarity
            chorus_vecs = self.seg_embeddings[:, 2, :]
            intro_vecs = self.seg_embeddings[:, 0, :]
            handoff_sim = np.clip(chorus_vecs @ intro_vecs.T, -1.0, 1.0)
            blended_clap = 0.55 * global_sim + 0.45 * handoff_sim
        else:
            blended_clap = global_sim

        matrix = {}
        for i, id_a in enumerate(self.track_ids):
            ta = by_id.get(id_a, {})
            row = {}
            for j, id_b in enumerate(self.track_ids):
                if i == j:
                    continue
                tb = by_id.get(id_b, {})
                clap_sim = float((blended_clap[i, j] + 1.0) / 2.0)  # map [-1,1] -> [0,1]
                bpm_sim = bpm_compatibility(ta.get("measured_bpm") or ta.get("bpm"), tb.get("measured_bpm") or tb.get("bpm"))
                cen_sim = centroid_compatibility(ta.get("spectral_centroid_hz"), tb.get("spectral_centroid_hz"))
                score = round(0.55 * clap_sim + 0.25 * bpm_sim + 0.20 * cen_sim, 4)
                row[id_b] = score
            matrix[id_a] = row
        self.compat_matrix = matrix
        self.args.compat_out.parent.mkdir(parents=True, exist_ok=True)
        self.args.compat_out.write_text(json.dumps({
            "model": CLAP_MODEL_ID,
            "mode": "3-segment (intro/verse/chorus handoff)",
            "tracks": len(self.track_ids),
            "weights": {"clap_acoustic_similarity": 0.55, "bpm_ratio_compatibility": 0.25, "spectral_smoothness": 0.20},
            "matrix": matrix,
        }, indent=2), encoding="utf-8")
        print(f"[MusicAI] Built {len(self.track_ids)}x{len(self.track_ids)} Segment-Aware Transition Matrix -> {self.args.compat_out}", flush=True)

    def _warm_ollama(self, target_model=None):
        model_to_warm = target_model or self.ollama_model
        try:
            payload = json.dumps({
                "model": model_to_warm,
                "prompt": "OK",
                "stream": False,
                "keep_alive": "120m",
                "options": {"num_predict": 2, "num_ctx": 256, "num_thread": self.args.threads},
            }).encode("utf-8")
            req = Request(f"{self.ollama_url}/api/generate", data=payload,
                          headers={"Content-Type": "application/json"}, method="POST")
            with NO_PROXY_OPENER.open(req, timeout=90.0) as resp:
                resp.read()
            print(f"[MusicAI] Ollama {model_to_warm} warmed and pinned in RAM (keep_alive=120m)", flush=True)
        except Exception as exc:
            print(f"[MusicAI] Ollama warmup skipped ({exc})", flush=True)

    def call_ollama(self, prompt, max_tokens=48):
        payload = json.dumps({
            "model": self.ollama_model,
            "prompt": prompt,
            "stream": False,
            "keep_alive": "120m",
            "options": {
                "temperature": 0.35,
                "num_predict": max_tokens,
                "num_ctx": 256,
                "num_thread": self.args.threads,
            },
        }).encode("utf-8")
        req = Request(f"{self.ollama_url}/api/generate", data=payload,
                      headers={"Content-Type": "application/json"}, method="POST")
        with NO_PROXY_OPENER.open(req, timeout=45.0) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        return (data.get("response") or "").strip()

    @staticmethod
    def _has_cjk(text):
        return any("\u4e00" <= ch <= "\u9fff" for ch in (text or ""))

    @staticmethod
    def _detect_lang_hint(text):
        low = (text or "").lower()
        if any(k in low for k in ("中文", "国语", "华语", "粤语", "chinese", "mandarin", "cn ")):
            return "zh"
        if any(k in low for k in ("英文", "英语", "欧美", "english", "en ")):
            return "en"
        return None

    def _generate_dj_note_async(self, user_prompt, top_track):
        def _worker():
            if self.model_switching:
                return
            try:
                p = (
                    "Write ONE short, warm DJ sentence (max 16 words, English) introducing this song for the user's request.\n"
                    f"Request: {user_prompt}\nSong: {top_track['title']} by {top_track.get('artist', '')}\nDJ:"
                )
                note = self.call_ollama(p, max_tokens=30)
                if note:
                    self.last_dj_note = note.splitlines()[0].strip().strip('"')
            except Exception:
                pass
        threading.Thread(target=_worker, daemon=True).start()

    def search_by_vibe(self, user_prompt, language_filter=None, top_k=5):
        t0 = time.perf_counter()
        clap_query = user_prompt
        inferred_lang = language_filter or self._detect_lang_hint(user_prompt)

        # Fast path: CLAP natively understands English (0.3s instant match!).
        # For Chinese requests, ask Ollama ONLY for 5-8 English acoustic keywords (tiny 18-token burst).
        if self._has_cjk(user_prompt) and not self.model_switching:
            try:
                kw_prompt = (
                    "Translate this music mood into 5 to 8 English musical keywords only (no punctuation, no explanation).\n"
                    f"Mood: {user_prompt}\nKeywords:"
                )
                raw = self.call_ollama(kw_prompt, max_tokens=18)
                cleaned = raw.splitlines()[0].strip().strip('"\' .')
                if cleaned and not self._has_cjk(cleaned):
                    clap_query = cleaned
            except Exception:
                pass

        q_vec = self._embed_text(clap_query)
        global_sims = self.embeddings @ q_vec
        seg_sims = np.einsum("nsd,d->ns", self.seg_embeddings, q_vec) if self.seg_embeddings is not None else None
        by_id = {t["id"]: t for t in self.catalog}
        ranked = []
        for idx, tid in enumerate(self.track_ids):
            track = by_id.get(tid, {})
            g_score = float((global_sims[idx] + 1.0) / 2.0)
            matched_seg = "global"
            if seg_sims is not None:
                best_seg_idx = int(np.argmax(seg_sims[idx]))
                s_score = float((seg_sims[idx, best_seg_idx] + 1.0) / 2.0)
                score = 0.60 * g_score + 0.40 * s_score
                matched_seg = SEGMENT_NAMES[best_seg_idx]
            else:
                score = g_score
            if inferred_lang and track.get("language", "").lower() == inferred_lang:
                score += 0.08
            ranked.append({
                "id": tid,
                "title": track.get("title", tid),
                "artist": track.get("artist", ""),
                "language": track.get("language", ""),
                "bpm": track.get("measured_bpm") or track.get("bpm"),
                "matched_segment": matched_seg,
                "clap_score": round(score, 4),
            })
        ranked.sort(key=lambda x: x["clap_score"], reverse=True)
        top = ranked[:top_k]
        dj_note = (
            f"Matched \"{user_prompt}\" via 3-seg CLAP ({top[0]['matched_segment']}) → {top[0]['title']} ({top[0]['artist']})."
            if top else "No matching track found."
        )
        self.last_dj_note = dj_note
        if top:
            self._generate_dj_note_async(user_prompt, top[0])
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

    def set_ollama_model(self, model_name):
        allowed = {"qwen2.5:1.5b", "qwen2.5:3b"}
        if model_name not in allowed:
            raise ValueError(f"Unsupported model: {model_name}. Allowed: {sorted(allowed)}")
        if model_name == self.ollama_model and not self.model_switching:
            return {
                "ok": True,
                "previous_model": self.ollama_model,
                "ollama_model": self.ollama_model,
                "model_switching": False,
            }
        prev = self.ollama_model
        self.ollama_model = model_name
        self._swap_gen += 1
        my_gen = self._swap_gen
        self.model_switching = True
        self.switching_to = model_name

        def _swap():
            with self._swap_lock:
                # If a newer switch arrived while waiting for the lock, skip obsolete work
                if my_gen != self._swap_gen:
                    return
                try:
                    for other in allowed:
                        if other != model_name:
                            try:
                                unload_payload = json.dumps({
                                    "model": other,
                                    "prompt": "",
                                    "stream": False,
                                    "keep_alive": 0,
                                }).encode("utf-8")
                                req = Request(f"{self.ollama_url}/api/generate", data=unload_payload,
                                              headers={"Content-Type": "application/json"}, method="POST")
                                with NO_PROXY_OPENER.open(req, timeout=15.0) as resp:
                                    resp.read()
                            except Exception:
                                pass
                    if my_gen != self._swap_gen:
                        return
                    self._warm_ollama(model_name)
                finally:
                    if my_gen == self._swap_gen:
                        self.model_switching = False
                        self.switching_to = None

        threading.Thread(target=_swap, daemon=True).start()
        return {
            "ok": True,
            "previous_model": prev,
            "ollama_model": self.ollama_model,
            "model_switching": True,
        }

    def get_status(self):
        segs = int(self.seg_embeddings.shape[1]) if self.seg_embeddings is not None else 1
        return {
            "status": "ready",
            "owner": "Thomas (Music Intelligence)",
            "clap_model": CLAP_MODEL_ID,
            "ollama_model": self.ollama_model,
            "model_switching": self.model_switching,
            "switching_to": self.switching_to,
            "tracks_indexed": len(self.track_ids),
            "segments_per_track": segs,
            "vectors_indexed": len(self.track_ids) * segs,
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
            if self.path == "/ollama-model":
                model = str(body.get("model") or "").strip()
                try:
                    return self._send(200, engine.set_ollama_model(model))
                except ValueError as exc:
                    return self._send(400, {"error": str(exc)})
            return self._send(404, {"error": "Not found"})

    return Handler


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8767)
    parser.add_argument("--catalog", type=Path, default=Path("backend/music/catalog_30_shortlist.json"))
    parser.add_argument("--audio-dir", type=Path, default=Path("samples/local_audio"))
    parser.add_argument("--cache", type=Path, default=Path(".cadence-cache"))
    parser.add_argument("--embedding-cache", type=Path, default=Path(".cadence-cache/clap_3seg_embeddings.npz"))
    parser.add_argument("--compat-out", type=Path, default=Path("evidence/music_compatibility_matrix.json"))
    parser.add_argument("--ollama-url", default="http://127.0.0.1:11434")
    parser.add_argument("--ollama-model", default="qwen2.5:3b")
    parser.add_argument("--threads", type=int, default=4)
    args = parser.parse_args()

    engine = MemberCMusicAI(args)
    server = ThreadingHTTPServer((args.host, args.port), make_handler(engine))
    print(f"[MusicAI] Listening on http://{args.host}:{args.port}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
