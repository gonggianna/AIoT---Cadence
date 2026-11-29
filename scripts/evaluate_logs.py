"""Summarize an exported Cadence playback log JSON file (from GET /logs or browser Export log).

Usage:
  python3 scripts/evaluate_logs.py path/to/cadence-playback-log.json
"""
import json
import sys
from pathlib import Path


def summarize(log_path: Path):
    data = json.loads(log_path.read_text(encoding="utf-8"))
    if isinstance(data, dict):
        entries = data.get("playback_logs", []) + data.get("recommender_logs", [])
    elif isinstance(data, list):
        entries = data
    else:
        raise SystemExit("Unsupported log JSON structure.")

    scheduled = [e for e in entries if e.get("action") in ("crossfade_scheduled", "crossfade_command_issued")]
    completed = [e for e in entries if e.get("action") == "crossfade_completed"]
    duplicates = [e for e in entries if e.get("outcome") == "duplicate"]
    interrupted = [e for e in entries if e.get("outcome") == "interrupted"]
    errors = [e for e in entries if e.get("outcome") == "error"]

    latencies = [e["response_latency_ms"] for e in entries if isinstance(e.get("response_latency_ms"), (int, float))]
    fade_diffs = [
        abs(e["actual_fade_ms"] - e["planned_fade_ms"])
        for e in completed
        if isinstance(e.get("actual_fade_ms"), (int, float)) and isinstance(e.get("planned_fade_ms"), (int, float))
    ]

    summary = {
        "log_file": str(log_path),
        "total_entries": len(entries),
        "crossfades_scheduled": len(scheduled),
        "crossfades_completed": len(completed),
        "duplicates_suppressed": len(duplicates),
        "interrupted_fades": len(interrupted),
        "errors": len(errors),
        "mean_response_latency_ms": round(sum(latencies) / len(latencies), 3) if latencies else None,
        "max_fade_timing_drift_ms": round(max(fade_diffs), 3) if fade_diffs else None,
    }
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    if len(sys.argv) < 2:
        raise SystemExit("Usage: python3 scripts/evaluate_logs.py <log.json>")
    summarize(Path(sys.argv[1]))
