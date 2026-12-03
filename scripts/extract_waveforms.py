"""Extract compact 64-bar normalized RMS acoustic waveforms for all local MP3s.

Runs across all 4 CPU cores on Raspberry Pi 4B using ffmpeg + NumPy (zero numba).
Output JSON is loaded into RAM by server.js so the Player UI renders each song's
real acoustic loudness contour (intro, verse, chorus peaks) instead of a flat bar.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import subprocess
import time

import numpy as np


def extract_one(item):
    track_id, file_path, bars = item
    cmd = [
        "ffmpeg", "-v", "error",
        "-i", str(file_path),
        "-ac", "1", "-ar", "4000", "-f", "f32le", "pipe:1",
    ]
    out = subprocess.check_output(cmd)
    y = np.frombuffer(out, dtype=np.float32)
    if len(y) < bars:
        return track_id, [35] * bars
    usable = (len(y) // bars) * bars
    chunks = y[:usable].reshape(bars, -1)
    rms = np.sqrt(np.mean(chunks ** 2, axis=1))
    peak = float(np.percentile(rms, 98)) if np.max(rms) > 1e-6 else 1.0
    norm = np.clip(rms / max(1e-6, peak), 0.08, 1.0)
    # Apply gentle perceptual curve so quiet intros remain legible while choruses pop
    shaped = np.round((norm ** 0.8) * 100.0).astype(int)
    return track_id, [int(max(10, min(100, v))) for v in shaped.tolist()]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--catalog", type=Path, default=Path("backend/music/catalog_30_shortlist.json"))
    parser.add_argument("--audio-dir", type=Path, default=Path("samples/local_audio"))
    parser.add_argument("--output", type=Path, default=Path("evidence/track_waveforms.json"))
    parser.add_argument("--bars", type=int, default=64)
    parser.add_argument("--workers", type=int, default=4)
    args = parser.parse_args()

    catalog = json.loads(args.catalog.read_text(encoding="utf-8"))
    jobs = []
    for track in catalog:
        for ext in (".mp3", ".wav", ".m4a"):
            cand = args.audio_dir / f"{track['id']}{ext}"
            if cand.is_file():
                jobs.append((track["id"], cand, args.bars))
                break

    t0 = time.perf_counter()
    waveforms = {}
    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        for tid, env in pool.map(extract_one, jobs):
            waveforms[tid] = env
    elapsed = round(time.perf_counter() - t0, 2)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "bars": args.bars,
        "tracks": len(waveforms),
        "elapsed_s": elapsed,
        "waveforms": waveforms,
    }
    args.output.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
    print(f"[waveforms] Extracted {len(waveforms)} real {args.bars}-bar waveforms in {elapsed}s -> {args.output}")


if __name__ == "__main__":
    main()
