"""Extract measured audio features (BPM, RMS energy, spectral brightness) for local shortlist MP3s.

Uses ffmpeg + NumPy + SciPy (zero numba JIT) so it runs fast and reliably across all 4 cores
on Raspberry Pi 4B (ARM64) as well as laptops.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import subprocess
import time

import numpy as np


def decode_mp3_pcm(file_path, sr=22050, offset_s=25.0, duration_s=45.0):
    cmd = [
        "ffmpeg", "-v", "error",
        "-ss", str(offset_s), "-t", str(duration_s),
        "-i", str(file_path),
        "-ac", "1", "-ar", str(sr), "-f", "f32le", "pipe:1",
    ]
    out = subprocess.check_output(cmd)
    y = np.frombuffer(out, dtype=np.float32)
    if len(y) < sr * 3:
        cmd[2:6] = ["-t", str(duration_s)]
        out = subprocess.check_output(cmd)
        y = np.frombuffer(out, dtype=np.float32)
    return y, sr


def estimate_bpm(y, sr=22050):
    hop = max(1, sr // 50)  # 50 Hz energy envelope (20 ms frames)
    n_frames = len(y) // hop
    if n_frames < 250:
        return 100.0
    frames = y[: n_frames * hop].reshape(n_frames, hop)
    rms_env = np.sqrt(np.mean(frames ** 2, axis=1))
    flux = np.maximum(0.0, np.diff(rms_env, prepend=rms_env[0]))
    flux = flux - np.mean(flux)
    best_bpm, best_corr = 100.0, -1.0
    for bpm in range(72, 168):
        lag = max(1, round((50.0 * 60.0) / bpm))
        if lag >= len(flux):
            continue
        corr = float(np.dot(flux[:-lag], flux[lag:]))
        if corr > best_corr:
            best_corr = corr
            best_bpm = float(bpm)
    return best_bpm


def estimate_spectral_centroid(y, sr=22050, n_fft=2048, hop=1024):
    n_frames = max(1, (len(y) - n_fft) // hop)
    step = max(1, n_frames // 200)
    freqs = np.fft.rfftfreq(n_fft, d=1.0 / sr)
    window = np.hanning(n_fft).astype(np.float32)
    centroids = []
    for i in range(0, n_frames, step):
        seg = y[i * hop : i * hop + n_fft]
        if len(seg) < n_fft:
            break
        mag = np.abs(np.fft.rfft(seg * window))
        total = float(np.sum(mag))
        if total > 1e-8:
            centroids.append(float(np.sum(freqs * mag) / total))
    return float(np.mean(centroids)) if centroids else 1500.0


def analyze_one(item):
    track_id, file_path = item
    t0 = time.perf_counter()
    y, sr = decode_mp3_pcm(file_path, sr=22050, offset_s=25.0, duration_s=45.0)
    bpm = estimate_bpm(y, sr)
    rms = float(np.sqrt(np.mean(y ** 2)))
    centroid = estimate_spectral_centroid(y, sr)
    zcr = float(np.mean(np.abs(np.diff(np.signbit(y).astype(np.int8)))))
    elapsed = time.perf_counter() - t0
    return {
        "id": track_id,
        "measured_bpm": round(bpm, 1),
        "measured_rms": round(rms, 4),
        "spectral_centroid_hz": round(centroid, 1),
        "zero_crossing_rate": round(zcr, 4),
        "elapsed_s": round(elapsed, 2),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--catalog", type=Path, default=Path("backend/music/catalog_30_shortlist.json"))
    parser.add_argument("--audio-dir", type=Path, default=Path("samples/local_audio"))
    parser.add_argument("--output-report", type=Path, default=Path("evidence/measured_audio_features.json"))
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--write-catalog", action="store_true",
                        help="Write measured_bpm and measured_energy fields into catalog JSON.")
    args = parser.parse_args()

    catalog = json.loads(args.catalog.read_text(encoding="utf-8"))
    jobs = []
    for track in catalog:
        for ext in (".mp3", ".wav", ".m4a"):
            candidate = args.audio_dir / f"{track['id']}{ext}"
            if candidate.is_file():
                jobs.append((track["id"], candidate))
                break

    t_start = time.perf_counter()
    results = {}
    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        for feat in pool.map(analyze_one, jobs):
            results[feat["id"]] = feat
            print(f"[audio-dsp] {feat['id']}: BPM={feat['measured_bpm']} RMS={feat['measured_rms']} "
                  f"Centroid={feat['spectral_centroid_hz']}Hz ({feat['elapsed_s']}s)", flush=True)

    if results:
        rms_vals = [r["measured_rms"] for r in results.values()]
        cen_vals = [r["spectral_centroid_hz"] for r in results.values()]
        rms_min, rms_max = min(rms_vals), max(rms_vals)
        cen_min, cen_max = min(cen_vals), max(cen_vals)
        for r in results.values():
            rms_n = (r["measured_rms"] - rms_min) / max(1e-6, rms_max - rms_min)
            cen_n = (r["spectral_centroid_hz"] - cen_min) / max(1e-6, cen_max - cen_min)
            r["measured_energy"] = round(0.15 + 0.80 * (0.65 * rms_n + 0.35 * cen_n), 3)

    args.output_report.parent.mkdir(parents=True, exist_ok=True)
    report = {
        "tracks_analyzed": len(results),
        "total_elapsed_s": round(time.perf_counter() - t_start, 2),
        "workers": args.workers,
        "features": list(results.values()),
    }
    args.output_report.write_text(json.dumps(report, indent=2), encoding="utf-8")

    if args.write_catalog and results:
        for track in catalog:
            if track["id"] in results:
                f = results[track["id"]]
                track["measured_bpm"] = f["measured_bpm"]
                track["measured_energy"] = f["measured_energy"]
                track["spectral_centroid_hz"] = f["spectral_centroid_hz"]
                track["bpm"] = round(f["measured_bpm"])
        args.catalog.write_text(json.dumps(catalog, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"Updated {args.catalog} with measured features for {len(results)} tracks.")

    print(f"Done in {report['total_elapsed_s']}s. Report saved to {args.output_report}")


if __name__ == "__main__":
    main()
