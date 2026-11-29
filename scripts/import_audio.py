"""Inspect a local DRM-free WAV file and optionally register it in backend/music/catalog.json.

Usage:
  python3 scripts/import_audio.py path/to/song.wav --id track_11 --title "My Song" --style ambient --energy 0.45 --permission "Cleared local file"
"""
import argparse
import json
import math
import shutil
import struct
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def inspect_wav(path: Path) -> dict:
    with wave.open(str(path), "rb") as wf:
        channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        framerate = wf.getframerate()
        nframes = wf.getnframes()
        duration = nframes / float(framerate)
        raw = wf.readframes(nframes)

    if sampwidth != 2:
        return {
            "channels": channels,
            "sample_width_bytes": sampwidth,
            "sample_rate_hz": framerate,
            "duration_seconds": round(duration, 2),
            "rms_dbfs": None,
            "peak_dbfs": None,
        }

    samples = struct.unpack(f"<{nframes * channels}h", raw)
    peak = max((abs(s) for s in samples), default=0)
    mean_sq = sum(s * s for s in samples) / max(len(samples), 1)
    rms = math.sqrt(mean_sq)
    peak_dbfs = round(20 * math.log10(peak / 32768.0), 2) if peak > 0 else -96.0
    rms_dbfs = round(20 * math.log10(rms / 32768.0), 2) if rms > 0 else -96.0
    return {
        "channels": channels,
        "sample_width_bytes": sampwidth,
        "sample_rate_hz": framerate,
        "duration_seconds": round(duration, 2),
        "rms_dbfs": rms_dbfs,
        "peak_dbfs": peak_dbfs,
    }


def main():
    parser = argparse.ArgumentParser(description="Inspect and register a local DRM-free WAV track.")
    parser.add_argument("wav_path", type=Path, help="Path to local WAV file")
    parser.add_argument("--id", required=True, help="Unique track ID (e.g. track_11)")
    parser.add_argument("--title", required=True, help="Track display title")
    parser.add_argument("--style", required=True, choices=["ambient", "electronic"], help="Executable profile style bucket")
    parser.add_argument("--energy", required=True, type=float, help="Energy rating in [0.0, 1.0]")
    parser.add_argument("--bpm", type=int, default=None, help="Measured BPM (optional)")
    parser.add_argument("--permission", default="Local user-supplied file; verify demo/video permission before submission.")
    parser.add_argument("--dry-run", action="store_true", help="Inspect only without modifying catalog.json")
    args = parser.parse_args()

    if not 0.0 <= args.energy <= 1.0:
        raise SystemExit("Error: --energy must be between 0.0 and 1.0")
    if not args.wav_path.exists():
        raise SystemExit(f"Error: file not found: {args.wav_path}")

    metrics = inspect_wav(args.wav_path)
    print("Measured WAV properties:", json.dumps(metrics, indent=2))
    if args.dry_run:
        return

    dest_rel = Path("samples/audio") / f"{args.id}.wav"
    dest_abs = ROOT / dest_rel
    if args.wav_path.resolve() != dest_abs.resolve():
        shutil.copy2(args.wav_path, dest_abs)

    catalog_path = ROOT / "backend/music/catalog.json"
    catalog = json.loads(catalog_path.read_text(encoding="utf-8"))
    catalog = [t for t in catalog if t["id"] != args.id]
    catalog.append({
        "id": args.id,
        "title": args.title,
        "file": str(dest_rel).replace("\\", "/"),
        "duration_seconds": metrics["duration_seconds"],
        "style": args.style,
        "energy": round(args.energy, 3),
        "bpm": args.bpm,
        "rms_dbfs": metrics["rms_dbfs"],
        "peak_dbfs": metrics["peak_dbfs"],
        "source": f"Local WAV imported from {args.wav_path.name}",
        "permission": args.permission,
        "permission_scope": "User-imported local WAV"
    })
    catalog_path.write_text(json.dumps(catalog, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"Registered {args.id} in backend/music/catalog.json. Run scripts/bundle_demo.py to update offline data.js.")


if __name__ == "__main__":
    main()
