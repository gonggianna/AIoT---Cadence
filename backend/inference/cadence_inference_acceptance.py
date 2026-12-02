"""Exercise all five saved-media scenarios through the standalone JSONL CLI."""

import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import perf_counter

from cadence_inference import load_contract
from cadence_media_smoke import CADENCE_MS, media_cases
from cadence_models import SCENE_MAP


def fixtures(cases):
    packets = []
    for case, observations, _, _ in cases:
        for index, (image, audio) in enumerate(observations):
            timestamp = 5000 + index * CADENCE_MS
            packets.append({
                "session_id": case, "sample_id": f"{index + 1:02}", "observed_at_ms": timestamp,
                "image": {"ref": str(image), "captured_at_ms": timestamp} if image else None,
                "audio": {"ref": str(audio), "start_at_ms": timestamp - 5000, "end_at_ms": timestamp}
                if audio else None,
                "imu": None,
            })
    # Each round includes multiple sessions so leaked temporal state is observable.
    return sorted(packets, key=lambda packet: packet["observed_at_ms"])


def check_case(case, packets):
    name, observations, expected_scenes, expected_states = case
    scenes = [p["scene"]["label"] if p["scene"] else None for p in packets]
    states = [p["change"]["state"] for p in packets]
    confirmed = [p for p in packets if p["change"]["state"] == "confirmed"]
    expected_indices = [i for i, state in enumerate(expected_states) if state == "confirmed"]
    expected_events = [f"change-{i + 1:02}" for i in expected_indices]
    event_ids = [p["change"]["event_id"] for p in confirmed]
    delays = [
        packets[index]["observed_at_ms"] - packets[index - 1]["observed_at_ms"]
        for index, state in enumerate(states)
        if index and state == "confirmed" and states[index - 1] == "candidate"
    ]
    checks = {
        "expected_scenes": scenes == expected_scenes,
        "expected_change_states": states == expected_states,
        "confirmed_event_ids": event_ids == expected_events,
        "fixture_confirmation_delay": delays == [CADENCE_MS] * len(expected_events),
        "unknown_activity": all(p["activity"] == "unknown" for p in packets),
        "audio_availability": all((p["sound_events"] is None) == (audio is None)
                                  for p, (_, audio) in zip(packets, observations, strict=True)),
        "ranked_unique_top_three": all(
            len(sounds) == 3 and len({x["label"] for x in sounds}) == 3
            and [x["score"] for x in sounds] == sorted((x["score"] for x in sounds), reverse=True)
            for p in packets if (sounds := p["sound_events"]) is not None),
    }
    if name == "audio_overlap":
        checks["overlap_top_two"] = all(
            {x["label"] for x in p["sound_events"][:2]} == {"rain", "siren"} for p in packets[1:])
        checks["quiet_top_one"] = packets[0]["sound_events"][0]["label"] == "silence"
    if name == "missing_conflicting":
        checks["fully_missing_is_null"] = packets[1]["scene"] is None and packets[1]["sound_events"] is None
        checks["audio_survives_missing_scene"] = (
            packets[2]["scene"] is None and packets[2]["sound_events"][0]["label"] == "siren")
    if name == "aligned_playback":
        checks["aligned_sound_change"] = [p["sound_events"][0]["label"] for p in packets] == [
            "silence", "silence", "siren", "siren"]
    return {
        "case": name, "checks": checks, "confirmed_event_ids": event_ids,
        "fixture_confirmation_delays_ms": delays, "packets": packets,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("pilot", "places-weights", "cache", "output"):
        parser.add_argument(f"--{name}", type=Path, required=True)
    args = parser.parse_args()
    pilot = args.pilot.resolve()
    with TemporaryDirectory(prefix="cadence-acceptance-", dir=pilot.parent) as directory:
        cases = media_cases(pilot, Path(directory))
        inputs = fixtures(cases)
        command = [sys.executable, "-B", str(Path(__file__).with_name("cadence_inference.py")),
                   "--media-root", str(pilot), "--places-weights", str(args.places_weights.resolve()),
                   "--places-labels", str(pilot / "categories_places365.txt"), "--cache", str(args.cache.resolve())]
        start = perf_counter()
        process = subprocess.run(command, input="".join(json.dumps(p) + "\n" for p in inputs),
                                 encoding="utf-8", capture_output=True, timeout=360)
        elapsed = perf_counter() - start
    if process.returncode:
        print(process.stderr, file=sys.stderr)
        return process.returncode
    outputs = [json.loads(line) for line in process.stdout.splitlines() if line.strip()]
    contract = load_contract("context_update")
    for packet in outputs:
        contract.validate(packet)
    trace = ("session_id", "sample_id", "observed_at_ms")
    if [tuple(p[key] for key in trace) for p in inputs] != [tuple(p[key] for key in trace) for p in outputs]:
        raise ValueError("The CLI did not emit exactly one ordered output for every input")
    results = [check_case(case, [p for p in outputs if p["session_id"] == case[0]]) for case in cases]
    passed = sum(all(result["checks"].values()) for result in results)
    report = {
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "cases_passed": passed, "cases_total": len(results), "packets_validated": len(outputs),
        "cli_elapsed_seconds_including_startup": elapsed,
        "confirmation_timing_basis": "Timestamp difference in the saved fixture. Input was piped without realtime pacing.",
        "scene_mapping": SCENE_MAP, "cases": results,
    }
    args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    for result in results:
        failures = [name for name, passed_check in result["checks"].items() if not passed_check]
        print(f"{result['case']}: {', '.join(failures) if failures else 'PASS'}")
    print(f"{passed}/{len(results)} passed, {len(outputs)} validated packets, {elapsed:.1f} s including startup")
    return int(passed != len(results))


if __name__ == "__main__":
    raise SystemExit(main())
