"""Replay public pilot media through the frozen models and archived music server."""

import argparse
from contextlib import contextmanager
from datetime import datetime
import json
import os
from pathlib import Path
import subprocess
from time import perf_counter, sleep, time
from types import SimpleNamespace
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import uuid4

from cadence_models import AUDIO_MAP, SCENE_MAP, load_predictor
CADENCE_MS = 750


def post_or_get(base, route, packet=None):
    data = None if packet is None else json.dumps(packet).encode()
    request = Request(base + route, data=data, headers={"Content-Type": "application/json"})
    try:
        with urlopen(request, timeout=3) as response:
            return response.status, json.load(response)
    except HTTPError as error:
        return error.code, json.load(error)


def wait_until(predicate, process, timeout=30):
    deadline = perf_counter() + timeout
    while perf_counter() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"Child process exited with {process.returncode}")
        if predicate():
            return
        sleep(0.1)
    raise TimeoutError("Child did not become ready")


@contextmanager
def child(command, log_path, **kwargs):
    with log_path.open("wb") as log:
        process = subprocess.Popen(command, stdout=log, stderr=subprocess.STDOUT, **kwargs)
        try:
            yield process
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()


def media_cases(pilot, root):
    import numpy as np
    import soundfile as sf

    indoor_a, indoor_b, outdoor_a, outdoor_b = [
        pilot / "images" / name for name in ("34603.jpg", "14404.jpg", "14406.jpg", "7601.jpg")
    ]
    rain = pilot / "audio/5-181766-A-10.wav"
    siren = pilot / "audio/5-117118-A-42.wav"
    rain_pcm, rate = sf.read(rain, dtype="float32")
    siren_pcm, siren_rate = sf.read(siren, dtype="float32")
    assert rate == siren_rate and rain_pcm.shape == siren_pcm.shape
    quiet, mixed = root / "quiet.wav", root / "rain_siren.wav"
    sf.write(quiet, np.zeros_like(rain_pcm), rate)
    combo = rain_pcm / np.sqrt(np.mean(rain_pcm ** 2)) + siren_pcm / np.sqrt(np.mean(siren_pcm ** 2))
    sf.write(mixed, 0.8 * combo / np.max(np.abs(combo)), rate)
    return [
        ("visual_sustained", [(indoor_a, None), (indoor_b, None), (outdoor_a, None), (outdoor_b, None)],
         ["quiet_indoor", "quiet_indoor", "outdoor_park", "outdoor_park"], ["stable", "stable", "candidate", "confirmed"]),
        ("visual_outlier", [(indoor_a, None), (outdoor_a, None), (indoor_b, None)],
         ["quiet_indoor", "outdoor_park", "quiet_indoor"], ["stable", "candidate", "stable"]),
        ("audio_overlap", [(indoor_a, quiet), (indoor_a, mixed), (indoor_a, mixed)],
         ["quiet_indoor"] * 3, ["stable"] * 3),
        ("missing_conflicting", [(indoor_a, quiet), (None, None), (None, siren), (indoor_b, siren), (indoor_a, quiet)],
         ["quiet_indoor", None, None, "quiet_indoor", "quiet_indoor"], ["stable"] * 5),
        ("aligned_playback", [(indoor_a, quiet), (indoor_b, quiet), (outdoor_a, siren), (outdoor_b, siren)],
         ["quiet_indoor", "quiet_indoor", "outdoor_park", "outdoor_park"], ["stable", "stable", "candidate", "confirmed"]),
    ]


def replay(case, predict_scene, predict_audio, base, scene_threshold, sound_threshold):
    name, observations, expected_scenes, expected_states = case
    session = f"{name}-{uuid4().hex[:8]}"
    rows, commands, retries, checks = [], [], [], {}
    active, candidate = None, None
    start = perf_counter()
    epoch_at_start = time() * 1000

    def elapsed():
        return (perf_counter() - start) * 1000

    for index, (image, audio) in enumerate(observations):
        planned = index * CADENCE_MS
        sleep(max(0, (planned - elapsed()) / 1000))
        released = elapsed()
        raw_scene = predict_scene(image) if image else {}
        best = max(raw_scene, key=raw_scene.get) if raw_scene else None
        mapped = SCENE_MAP.get(best)
        scene = {"label": mapped, "score": raw_scene[best]} if mapped and raw_scene[best] >= scene_threshold else None
        scene_done = elapsed()
        raw_audio = predict_audio(audio) if audio else None
        sounds = None if raw_audio is None else [
            {"label": label, "score": score}
            for label, score in sorted(raw_audio.items(), key=lambda item: -item[1])[:3]
        ]
        audio_done = elapsed()
        change = {"state": "stable"}
        if scene is None:
            candidate = None
        elif active is None or mapped == active:
            active, candidate = mapped, None
        elif mapped == candidate:
            active, candidate = mapped, None
            change = {"state": "confirmed", "event_id": f"change-{index}"}
        else:
            candidate = mapped
            change = {"state": "candidate"}

        packet = dict(session_id=session, sample_id=str(index), observed_at_ms=planned,
                      scene=scene, sound_events=sounds, activity="unknown", change=change)
        done = elapsed()
        sent = elapsed()
        status, response = post_or_get(base, "/context-update", packet)
        returned = elapsed()
        assert status == 200, response
        if response["crossfade_command"]:
            commands.append(response["crossfade_command"])
        rows.append(dict(payload=packet, image=image.name if image else None,
                         audio=audio.name if audio else None, native_scene=best,
                         scene_inference_ms=scene_done - released, audio_inference_ms=audio_done - scene_done,
                         released_ms=released, context_ready_ms=done, request_sent_ms=sent,
                         http_ack_ms=returned, response_action=response["action"]))
        if change["state"] == "confirmed":
            status, duplicate = post_or_get(base, "/context-update", packet)
            retries.append(status == 200 and duplicate["duplicate"] and duplicate["crossfade_command"] is None)

    checks["expected_scenes"] = [r["payload"]["scene"]["label"] if r["payload"]["scene"] else None for r in rows] == expected_scenes
    checks["expected_states"] = [r["payload"]["change"]["state"] for r in rows] == expected_states
    checks["command_count"] = len(commands) == expected_states.count("confirmed")
    checks["confirmations_deduplicated"] = len(retries) == expected_states.count("confirmed") and all(retries)
    for row in rows:
        sounds = row["payload"]["sound_events"]
        if sounds is not None:
            scores = [entry["score"] for entry in sounds]
            labels = [entry["label"] for entry in sounds]
            assert len(labels) <= 3 and len(set(labels)) == len(labels)
            assert scores == sorted(scores, reverse=True) and all(0 <= score <= 1 for score in scores)
    if name == "audio_overlap":
        ranks = rows[1]["payload"]["sound_events"]
        checks["both_sounds_ranked_in_top_two"] = {x["label"] for x in ranks[:2]} == {"rain", "siren"}
        checks["quiet_suppresses_target_events"] = all(
            x["score"] < sound_threshold for x in rows[0]["payload"]["sound_events"] if x["label"] != "silence")
    if name == "missing_conflicting":
        checks["missing_streams_held"] = rows[1]["response_action"] == "stale_stream_held"
        checks["audio_survives_missing_scene"] = rows[2]["payload"]["scene"] is None and (
            rows[2]["payload"]["sound_events"][0]["label"] == "siren")
    if name == "aligned_playback":
        checks["expected_sound_change"] = all(
            row["payload"]["sound_events"][0]["label"] == expected
            for row, expected in zip(rows, ["silence", "silence", "siren", "siren"]))
    return dict(case=name, expected_scenes=expected_scenes, expected_states=expected_states,
                checks=checks, commands=commands, samples=rows, epoch_at_start_ms=epoch_at_start)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ("project", "pilot", "cache", "places-weights", "scratch", "output"):
        parser.add_argument(f"--{arg}", required=True, type=Path)
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    root = args.scratch.resolve()
    root.mkdir(exist_ok=False, parents=True)
    pilot = args.pilot.resolve()
    project = args.project.resolve()
    options = SimpleNamespace(cache=args.cache.resolve(), device="cpu", threads=1, places_weights=args.places_weights,
                              places_labels=pilot / "categories_places365.txt", audio_seconds=5)
    scene_classes = json.loads((pilot / "scene_classes.json").read_text(encoding="utf-8"))
    context_map = json.loads((project / "backend/music/context_map.json").read_text(encoding="utf-8"))
    assert not set(SCENE_MAP.values()) - context_map["scene_energy"].keys()
    assert not AUDIO_MAP.keys() - context_map["sound_energy_nudge"].keys()
    cases = media_cases(pilot, root)
    print("Loading Places365 and YAMNet", flush=True)
    predict_scene, _ = load_predictor("places365", scene_classes, options)
    predict_audio, _ = load_predictor("yamnet", {k: {"audioset": [v]} for k, v in AUDIO_MAP.items()}, options)
    predict_scene(cases[0][1][0][0])
    predict_audio(root / "quiet.wav")
    base = f"http://127.0.0.1:{args.port}"

    def healthy():
        try:
            status, reply = post_or_get(base, "/health")
            return status == 200 and reply["contract_version"] == "v1"
        except URLError:
            return False

    def run(case):
        result = replay(case, predict_scene, predict_audio, base,
                        context_map["min_scene_score"], context_map["min_sound_score"])
        print(case[0], result["checks"], flush=True)
        return result

    with child(["node", "backend/music/server.js"], root / "server.log", cwd=project,
               env={**os.environ, "PORT": str(args.port), "HOST": "127.0.0.1"}) as server:
        wait_until(healthy, server)
        outcomes = []
        for case in cases[:-1]:
            assert post_or_get(base, "/reset", {})[0] == 200
            outcomes.append(run(case))
        valid = outcomes[2]["samples"][1]["payload"]
        invalid = {**valid, "sound_events": [valid["sound_events"][0]] * 2}
        status, rejected = post_or_get(base, "/context-update", invalid)
        assert status == 400 and rejected["error"].startswith("Duplicate sound_events label:")
        assert post_or_get(base, "/reset", {})[0] == 200
        probe = Path(__file__).with_name("cadence_playback_probe.js")
        playback = None
        playback_error = None
        with child(["node", str(probe), base, str(root)], root / "browser.log") as browser:
            try:
                wait_until((root / "player-ready").is_file, browser, 45)
                outcomes.append(run(cases[-1]))
                if browser.wait(timeout=50):
                    raise RuntimeError("Playback probe failed after replay")
                playback = json.loads((root / "playback-result.json").read_text())
            except (RuntimeError, TimeoutError, subprocess.TimeoutExpired) as error:
                playback_error = f"{error}. See {root / 'browser.log'}."
                if len(outcomes) == 4:
                    outcomes.append(run(cases[-1]))
        status_logs, log_data = post_or_get(base, "/logs")
        assert status_logs == 200
        issued = next(entry for entry in log_data["recommender_logs"]
                      if entry["action"] == "crossfade_command_issued" and
                      entry["session_id"] == outcomes[-1]["samples"][0]["payload"]["session_id"])

    if playback is not None:
        final = outcomes[-1]
        first_changed, confirmation = final["samples"][2:4]
        estimated_start = playback["estimatedStartEpochMs"] - final["epoch_at_start_ms"]
        issued_ms = datetime.fromisoformat(issued["timestamp_utc"]).timestamp() * 1000 - final["epoch_at_start_ms"]
        playback["command_issued"] = issued
        playback["timings_ms"] = dict(
            release_to_confirmation=confirmation["context_ready_ms"] - first_changed["released_ms"],
            confirmation_to_server_command_log=issued_ms - confirmation["context_ready_ms"],
            confirmation_to_http_ack=confirmation["http_ack_ms"] - confirmation["context_ready_ms"],
            server_command_log_to_estimated_graph_fade_start=estimated_start - issued_ms,
            command_receipt_to_scheduling=next(
                x["response_latency_ms"] for x in playback["playbackLogs"] if x["action"] == "crossfade_scheduled"),
            release_to_estimated_graph_fade_start=estimated_start - first_changed["released_ms"],
            fade_envelope=1000 * playback["clock"]["duration"])
        final["checks"]["single_browser_fade"] = [x["action"] for x in playback["playbackLogs"]] == [
            "crossfade_scheduled", "crossfade_completed"]
        final["checks"]["continuous_captured_mix"] = (
            playback["overlapBlocks"] > 0 and playback["rmsFloor"] > 0.001 and
            playback["maxCaptureSpacingMs"] <= 1.1 * playback["blockDurationMs"])
        final["checks"]["fade_duration_matches_command"] = (
            playback["timings_ms"]["fade_envelope"] == final["commands"][0]["fade_ms"])
    else:
        outcomes[-1]["checks"]["browser_playback_verified"] = False
    result = dict(cadence_ms=CADENCE_MS, scene_threshold=context_map["min_scene_score"],
                  sound_reference_threshold=context_map["min_sound_score"], scene_mapping=SCENE_MAP,
                  sound_mapping=AUDIO_MAP, rejected_duplicate_label={"http": status, **rejected},
                  cases=outcomes, playback=playback, playback_error=playback_error)
    args.output.write_text(json.dumps(result, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    return 0 if all(all(case["checks"].values()) for case in outcomes) else 1


if __name__ == "__main__":
    raise SystemExit(main())
