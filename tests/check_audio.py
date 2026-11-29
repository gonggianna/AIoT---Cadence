"""Offline WAV integrity and multi-pair numerical crossfade overlap verification."""
import json
import math
import struct
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def read_pcm(path: Path):
    with wave.open(str(path), "rb") as wf:
        assert wf.getnchannels() == 1, f"Expected mono WAV: {path}"
        assert wf.getsampwidth() == 2, f"Expected 16-bit PCM WAV: {path}"
        sr = wf.getframerate()
        nframes = wf.getnframes()
        raw = wf.readframes(nframes)
    samples = struct.unpack(f"<{nframes}h", raw)
    return sr, samples


def check_overlap(track_a: Path, track_b: Path, duration_sec: int):
    sr_a, pcm_a = read_pcm(track_a)
    sr_b, pcm_b = read_pcm(track_b)
    assert sr_a == sr_b, "Sample rates must match for numerical overlap check"
    n = sr_a * duration_sec
    assert len(pcm_a) >= n and len(pcm_b) >= n, "Tracks shorter than fade duration"

    mixed = []
    for i in range(n):
        x = i / float(n - 1)
        out_gain = math.cos(x * math.pi / 2.0)
        in_gain = math.sin(x * math.pi / 2.0)
        mixed.append(pcm_a[i] * out_gain + pcm_b[i] * in_gain)

    win = int(sr_a * 0.1)  # 100 ms window
    rms_windows = []
    for start in range(0, n - win + 1, win):
        seg = mixed[start : start + win]
        rms = math.sqrt(sum(v * v for v in seg) / len(seg))
        rms_windows.append(rms)

    peak = max(abs(v) for v in mixed)
    min_rms = min(rms_windows)
    assert min_rms > 100.0, f"Detected silence gap during {duration_sec}s crossfade: min_rms={min_rms}"
    assert peak < 32767.0, f"Detected clipping during {duration_sec}s crossfade: peak={peak}"
    return {
        "pair": [track_a.stem, track_b.stem],
        "duration_seconds": duration_sec,
        "min_100ms_rms_pcm": round(min_rms, 2),
        "peak_pcm": round(peak, 2),
        "silence_gap_detected": False,
        "clipping_detected": False,
    }


def main():
    catalog = json.loads((ROOT / "backend/music/catalog.json").read_text(encoding="utf-8"))
    for t in catalog:
        p = ROOT / t["file"]
        assert p.exists(), f"Missing WAV file: {p}"
        sr, pcm = read_pcm(p)
        assert len(pcm) >= sr * 10, f"Track too short for 10s fade: {t['id']}"

    pairs = [
        ("samples/audio/track_06.wav", "samples/audio/track_07.wav"),  # ambient quiet -> ambient walking
        ("samples/audio/track_07.wav", "samples/audio/track_10.wav"),  # ambient walking -> ambient running
        ("samples/audio/track_03.wav", "samples/audio/track_05.wav"),  # electronic quiet -> electronic walking
        ("samples/audio/track_05.wav", "samples/audio/track_02.wav"),  # electronic walking -> electronic running
    ]
    checks = []
    for a, b in pairs:
        for dur in (3, 10):
            checks.append(check_overlap(ROOT / a, ROOT / b, dur))

    report = {
        "mode": "offline numerical checks, not captured playback",
        "wav_files_validated": len(catalog),
        "crossfade_checks": checks,
    }
    (ROOT / "evidence/audio_checks.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
