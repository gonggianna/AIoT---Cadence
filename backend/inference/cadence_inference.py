"""Standalone Cadence inference. Read sensor JSONL and write context JSONL."""

import argparse
from contextlib import nullcontext, redirect_stdout
from dataclasses import dataclass
import json
import math
from pathlib import Path
import sys
from urllib.error import HTTPError, URLError
from urllib.request import ProxyHandler, Request, build_opener

from jsonschema import Draft202012Validator, ValidationError
from soundfile import LibsndfileError

from cadence_models import AUDIO_MAP, SCENE_MAP, load_predictor


SCHEMA_DIR = Path(__file__).resolve().parent


@dataclass
class SessionState:
    active: str | None = None
    candidate: str | None = None
    count: int = 0
    last_image_ms: int | None = None


SIGLIP_SCENES = {
    "quiet_indoor": {"siglip_text": "a quiet indoor room, bedroom, library, or study desk"},
    "outdoor_park": {"siglip_text": "an outdoor park, forest path, trees, or green garden"},
    "outdoor_street": {"siglip_text": "an outdoor city street, sidewalk, crosswalk, or plaza"},
    "campus": {"siglip_text": "a university campus courtyard, quad, or pedestrian path between academic buildings"},
    "gym": {"siglip_text": "a fitness gym, weight room, treadmill, or outdoor running track"},
}


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path, help="JSONL input file. Defaults to stdin.")
    parser.add_argument("--media-root", type=Path, default=Path.cwd())
    parser.add_argument("--scene-model", choices=("places365", "siglip2"), default="places365",
                        help="Scene recognition backbone (places365 default; siglip2 for zero-shot multi-scene on 8GB Pi).")
    parser.add_argument("--places-weights", type=Path, default=None)
    parser.add_argument("--places-labels", type=Path)
    parser.add_argument("--siglip-revision", type=str, default=None)
    parser.add_argument("--cache", type=Path, default=Path(".cadence-cache"))
    parser.add_argument("--threads", type=int, default=1)
    parser.add_argument("--audio-seconds", type=float, default=5.0)
    parser.add_argument("--scene-threshold", type=float,
                        help="Override the default cutoff (0.45 for Places365, none for SigLIP 2).")
    parser.add_argument("--scene-persistence", type=int, default=2)
    parser.add_argument("--top-k", type=int, default=3)
    parser.add_argument("--post-url", type=str, default=None,
                        help="Optional HTTP endpoint to POST each validated context_update (e.g. http://127.0.0.1:8765/context-update).")
    parser.add_argument("--post-timeout", type=float, default=3.0,
                        help="Timeout in seconds for optional --post-url requests.")
    args = parser.parse_args(argv)
    if args.scene_model == "places365" and args.places_weights is None:
        parser.error("--places-weights is required when --scene-model=places365")
    if args.scene_threshold is None:
        args.scene_threshold = 0.0 if args.scene_model == "siglip2" else 0.45
    if not 0 <= args.scene_threshold <= 1:
        parser.error("--scene-threshold must be between 0 and 1")
    if args.threads < 1 or args.scene_persistence < 1 or args.top_k < 1:
        parser.error("Threads, scene persistence, and top-k must be positive")
    if args.audio_seconds < 1 or not math.isfinite(args.audio_seconds):
        parser.error("--audio-seconds must be finite and at least 1")
    args.device = "cpu"
    return args


def load_contract(name):
    schema = json.loads((SCHEMA_DIR / f"{name}.schema.json").read_text(encoding="utf-8"))
    Draft202012Validator.check_schema(schema)
    return Draft202012Validator(schema)


def load_models(args):
    audio_classes = {label: {"audioset": [mid]} for label, mid in AUDIO_MAP.items()}
    if getattr(args, "scene_model", "places365") == "siglip2":
        scene_predictor, _ = load_predictor("siglip2", SIGLIP_SCENES, args)
    else:
        # Keep all native scene classes in the comparison before applying the demo mapping.
        from cadence_models import PLACES_LABELS, download

        labels_path = args.places_labels or download(PLACES_LABELS, args.cache.resolve() / "categories_places365.txt")
        native_scenes = {
            line.split()[0]: {"places365": [line.split()[0]]}
            for line in labels_path.read_text(encoding="utf-8").splitlines() if line.strip()
        }
        args.places_labels = labels_path
        scene_predictor, _ = load_predictor("places365", native_scenes, args)
    sound_predictor, _ = load_predictor("yamnet", audio_classes, args)
    return scene_predictor, sound_predictor


def resolve_media(media_root, ref):
    return media_root / ref


def predict_scene(path, predict, threshold, scene_model="places365"):
    scene, _ = evaluate_scene(path, predict, threshold, scene_model)
    return scene


def evaluate_scene(path, predict, threshold, scene_model):
    scores = predict(path)
    if not scores:
        return None, {"reasons": ["no_prediction"]}
    native = max(scores, key=scores.get)
    score = scores[native]
    label = native if scene_model == "siglip2" else SCENE_MAP.get(native)
    reasons = []
    if label is None:
        reasons.append("unmapped_label")
    if not math.isfinite(score):
        reasons.append("invalid_score")
    elif score < threshold:
        reasons.append("below_threshold")
    if reasons:
        return None, {
            "native_label": native,
            "score": float(score) if math.isfinite(score) else None,
            "reasons": reasons,
        }
    return {"label": label, "score": score}, None


def predict_sounds(path, predict, top_k):
    scores = predict(path)
    # Prefer silence when both names carry the same YAMNet class.
    if "silence" in scores:
        scores = {label: score for label, score in scores.items() if label != "quiet"}
    ranked = sorted(scores.items(), key=lambda pair: pair[1], reverse=True)
    return [{"label": label, "score": score} for label, score in ranked[:top_k]]


def update_change(state, scene, image_time, sample_id, persistence):
    """Confirm a change after distinct image timestamps support a new scene."""
    if scene is None:
        state.candidate, state.count = None, 0
        return {"state": "stable"}
    if state.last_image_ms is not None and image_time <= state.last_image_ms:
        return {"state": "candidate" if state.candidate else "stable"}
    state.last_image_ms = image_time
    label = scene["label"]
    if state.active is None or label == state.active:
        state.active, state.candidate, state.count = label, None, 0
        return {"state": "stable"}
    if label == state.candidate:
        state.count += 1
    else:
        state.candidate, state.count = label, 1
    if state.count < persistence:
        return {"state": "candidate"}
    state.active, state.candidate, state.count = label, None, 0
    return {"state": "confirmed", "event_id": f"change-{sample_id}"}


def infer_media(stream, predict, media_root, diagnostics, stream_name):
    if stream is None:
        return None
    try:
        return predict(resolve_media(media_root, stream["ref"]))
    except (OSError, LibsndfileError) as error:
        print(f"{stream_name}: {stream['ref']!r}: {error}", file=diagnostics)
        return None


def infer_live_scene(packet, predict, args, diagnostics):
    image = packet["image"]
    model = getattr(args, "scene_model", "places365")
    scene = None
    if image is None:
        rejection = {"reasons": ["missing_image"]}
    else:
        try:
            scene, rejection = evaluate_scene(
                resolve_media(args.media_root, image["ref"]), predict, args.scene_threshold, model
            )
        except OSError as error:
            rejection = {"reasons": ["image_read_error"], "error": str(error)}
    if rejection is not None:
        details = {
            "session_id": packet["session_id"],
            "sample_id": packet["sample_id"],
            "scene": None,
            "model": model,
            "image_ref": image["ref"] if image else None,
            "native_label": None,
            "score": None,
            "threshold": args.scene_threshold,
            **rejection,
        }
        print(f"[scene] {json.dumps(details)}", file=diagnostics, flush=True)
    return scene


def make_context(packet, state, predictors, args, diagnostics):
    scene_model, audio_model = predictors
    image, audio = packet["image"], packet["audio"]
    scene = infer_live_scene(packet, scene_model, args, diagnostics)
    sounds = infer_media(audio, lambda path: predict_sounds(path, audio_model, args.top_k),
                         args.media_root, diagnostics, "audio")
    change = update_change(state, scene, image["captured_at_ms"] if image else None,
                           packet["sample_id"], args.scene_persistence)
    return {
        "session_id": packet["session_id"], "sample_id": packet["sample_id"],
        "observed_at_ms": packet["observed_at_ms"], "scene": scene,
        "sound_events": sounds, "activity": "unknown", "change": change,
    }


def reject_constant(value):
    raise ValueError(f"Invalid JSON number {value}")


NO_PROXY_OPENER = build_opener(ProxyHandler({}))


def post_context_update(url, context, timeout, diagnostics):
    payload = json.dumps(context, allow_nan=False).encode("utf-8")
    request = Request(url, data=payload, headers={"Content-Type": "application/json"}, method="POST")
    try:
        with NO_PROXY_OPENER.open(request, timeout=timeout) as response:
            body = json.loads(response.read().decode("utf-8"))
            cmd = body.get("crossfade_command")
            summary = f"fade->{cmd['to_track_id']} ({cmd['fade_ms']}ms)" if cmd else body.get("action", "ok")
            print(f"POST {url} [{response.status}] sample={context['sample_id']} -> {summary}", file=diagnostics)
            return True
    except HTTPError as error:
        detail = error.read().decode("utf-8", errors="replace")
        print(f"POST {url} failed [{error.code}] sample={context['sample_id']}: {detail}", file=diagnostics)
        return False
    except URLError as error:
        print(f"POST {url} connection error sample={context['sample_id']}: {error}", file=diagnostics)
        return False


def run_stream(source, output, diagnostics, contracts, predictors, args):
    sensor_schema, context_schema = contracts
    sessions = {}
    rejected = 0
    post_url = getattr(args, "post_url", None)
    post_timeout = getattr(args, "post_timeout", 3.0)
    for number, line in enumerate(source, 1):
        if not line.strip():
            continue
        try:
            packet = json.loads(line, parse_constant=reject_constant)
            sensor_schema.validate(packet)
            audio = packet["audio"]
            if audio and audio["start_at_ms"] >= audio["end_at_ms"]:
                raise ValueError("audio.start_at_ms must be before audio.end_at_ms")
        except (ValueError, ValidationError) as error:
            rejected += 1
            print(f"line {number} rejected: {getattr(error, 'message', str(error))}", file=diagnostics)
            continue
        state = sessions.setdefault(packet["session_id"], SessionState())
        context = make_context(packet, state, predictors, args, diagnostics)
        context_schema.validate(context)
        print(json.dumps(context, allow_nan=False), file=output, flush=True)
        if post_url:
            if not post_context_update(post_url, context, post_timeout, diagnostics):
                rejected += 1
    return int(rejected > 0)


def main(argv=None):
    args = parse_args(argv)
    contract_pair = load_contract("sensor_sample"), load_contract("context_update")
    source = args.input.open(encoding="utf-8-sig") if args.input else nullcontext(sys.stdin)
    with source as stream:
        output = sys.stdout
        # Upstream library progress must never corrupt the JSONL stream.
        with redirect_stdout(sys.stderr):
            models = load_models(args)
            return run_stream(stream, output, sys.stderr, contract_pair, models, args)


if __name__ == "__main__":
    raise SystemExit(main())
