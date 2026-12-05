"""Reusable batch-one inference adapters for the Cadence experiment."""

import csv
import os
import subprocess
import sys
from contextlib import contextmanager
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from urllib.request import urlretrieve


SCENE = ("places365", "siglip2")
AUDIO = ("yamnet", "efficientat", "panns")
# Places365 class tokens mapped to scene_energy keys in backend/music/context_map.json.
# Use one canonical output for equivalent scene aliases.
SCENE_MAP = {
    "/a/airport_terminal": "transit",
    "/a/alley": "outdoor_street",
    "/a/athletic_field/outdoor": "track",
    "/b/ballroom": "indoor_social",
    "/b/bamboo_forest": "outdoor_park",
    "/b/banquet_hall": "indoor_social",
    "/b/bar": "indoor_social",
    "/b/basketball_court/indoor": "gym",
    "/b/beach": "outdoor",
    "/b/bedchamber": "bedroom",
    "/b/bedroom": "bedroom",
    "/b/beer_hall": "indoor_social",
    "/b/botanical_garden": "outdoor_park",
    "/b/bus_interior": "transit",
    "/b/bus_station/indoor": "transit",
    "/c/cafeteria": "indoor_social",
    "/c/campsite": "outdoor",
    "/c/campus": "campus",
    "/c/childs_room": "bedroom",
    "/c/classroom": "campus",
    "/c/coast": "outdoor",
    "/c/coffee_shop": "cafe",
    "/c/conference_room": "office",
    "/c/crosswalk": "outdoor_street",
    "/d/dining_hall": "indoor_social",
    "/d/dorm_room": "bedroom",
    "/d/downtown": "downtown",
    "/f/food_court": "indoor_social",
    "/f/forest_path": "outdoor_park",
    "/f/forest/broadleaf": "outdoor_park",
    "/f/formal_garden": "outdoor_park",
    "/g/gymnasium/indoor": "gym",
    "/h/home_office": "study",
    "/h/home_theater": "quiet_indoor",
    "/h/hotel_room": "quiet_indoor",
    "/i/ice_cream_parlor": "cafe",
    "/j/japanese_garden": "outdoor_park",
    "/l/lake/natural": "outdoor",
    "/l/lecture_room": "campus",
    "/l/library/indoor": "library",
    "/l/living_room": "quiet_indoor",
    "/m/martial_arts_gym": "gym",
    "/m/mountain_path": "outdoor",
    "/o/office": "office",
    "/o/office_cubicles": "office",
    "/p/park": "outdoor_park",
    "/p/picnic_area": "outdoor_park",
    "/p/pizzeria": "indoor_social",
    "/p/playground": "outdoor_park",
    "/p/plaza": "outdoor_street",
    "/p/promenade": "outdoor_street",
    "/p/pub/indoor": "indoor_social",
    "/r/residential_neighborhood": "outdoor_street",
    "/r/restaurant": "indoor_social",
    "/r/river": "outdoor",
    "/r/roof_garden": "outdoor_park",
    "/s/schoolhouse": "campus",
    "/s/skyscraper": "downtown",
    "/s/stadium/baseball": "stadium",
    "/s/stadium/football": "stadium",
    "/s/stadium/soccer": "stadium",
    "/s/street": "outdoor_street",
    "/s/subway_station/platform": "subway",
    "/s/sushi_bar": "indoor_social",
    "/t/television_room": "quiet_indoor",
    "/t/topiary_garden": "outdoor_park",
    "/t/train_interior": "transit",
    "/t/train_station/platform": "transit",
    "/u/utility_room": "quiet_indoor",
    "/v/valley": "outdoor",
    "/w/waterfall": "outdoor",
    "/z/zen_garden": "outdoor_park",
}
AUDIO_MAP = {
    "rain": "/m/06mb1",
    "siren": "/m/03kmc9",
    "silence": "/m/028v0c",
    "speech": "/m/09x0r",
    "footsteps": "/m/07pbtc8",
    "music": "/m/04rlf",
    "quiet": "/m/028v0c",  # Alias for YAMNet Silence.
    "nature": "/t/dd00129",  # Outside, rural or natural.
    "birds": "/m/020bb7",  # Bird vocalization, bird call, bird song.
    "chatter": "/m/07rkbfh",
    "traffic": "/m/0btp2",
    "crowd": "/m/03qtwd",
}
SIGLIP = "google/siglip2-base-patch16-224"
PLACES_LABELS = "https://raw.githubusercontent.com/CSAILVision/places365/master/categories_places365.txt"
PANNS_LABELS = "https://storage.googleapis.com/us_audioset/youtube_corpus/v1/csv/class_labels_indices.csv"


def download(url, destination):
    if not destination.is_file():
        destination.parent.mkdir(parents=True, exist_ok=True)
        from tempfile import NamedTemporaryFile

        with NamedTemporaryFile(dir=destination.parent, delete=False) as temp:
            path = Path(temp.name)
        try:
            urlretrieve(url, path)
            path.replace(destination)
        finally:
            path.unlink(missing_ok=True)
    return destination


@contextmanager
def upstream_import(root, working_directory=None):
    # The upstream research repositories use absolute local imports.
    previous = Path.cwd()
    sys.path.insert(0, str(root))
    try:
        if working_directory:
            os.chdir(working_directory)
        yield
    finally:
        os.chdir(previous)
        sys.path.pop(0)


def checkout_revision(root):
    try:
        return subprocess.check_output(
            ["git", "-C", str(root), "rev-parse", "HEAD"], text=True,
            stderr=subprocess.DEVNULL,
        ).strip()
    except (OSError, subprocess.CalledProcessError):
        return None


def audio_ids(path):
    with open(path, encoding="utf-8-sig", newline="") as handle:
        rows = sorted(csv.DictReader(handle), key=lambda row: int(row["index"]))
    if [int(row["index"]) for row in rows] != list(range(len(rows))):
        raise ValueError(f"Non-contiguous AudioSet indices in {path}")
    return [row["mid"] for row in rows]


def audio_input(path, rate, seconds):
    import librosa
    import numpy as np
    import soundfile as sf

    with sf.SoundFile(path) as source:
        samples = source.read(round(source.samplerate * seconds), dtype="float32", always_2d=True)
        if not len(samples):
            raise ValueError(f"Empty audio file: {path}")
        waveform = librosa.resample(samples.mean(axis=1), orig_sr=source.samplerate, target_sr=rate)
    length = round(rate * seconds)
    return np.pad(waveform[:length], (0, max(0, length - len(waveform))))


def image_input(path):
    from PIL import Image, ImageOps

    with Image.open(path) as image:
        return ImageOps.exif_transpose(image).convert("RGB")


def load_predictor(name, classes, options):
    """Return (predict(path) -> {Cadence label: score}, model metadata)."""
    cache = options.cache.resolve()
    metadata = {"device": options.device}
    if name == "yamnet":
        if options.device == "cuda":
            raise ValueError("This YAMNet adapter uses TensorFlow CPU. Use CPU for a shared-device comparison.")
        os.environ.setdefault("TFHUB_CACHE_DIR", str(cache / "tfhub"))
        import tensorflow as tf
        import tensorflow_hub as hub

        tf.config.set_visible_devices([], "GPU")
        tf.config.threading.set_intra_op_parallelism_threads(options.threads)
        tf.config.threading.set_inter_op_parallelism_threads(1)
        url = "https://tfhub.dev/google/yamnet/1"
        model = hub.load(url)
        native_ids = audio_ids(os.fsdecode(model.class_map_path().numpy()))
        metadata.update(checkpoint=url, runtime=tf.__version__, sample_rate=16000, pooling="frame_mean")

        def infer(path):
            scores, _, _ = model(audio_input(path, 16000, options.audio_seconds))
            return tf.reduce_mean(scores, axis=0).numpy()
    else:
        import torch

        if options.device == "cuda" and not torch.cuda.is_available():
            raise ValueError("CUDA requested but unavailable in PyTorch")
        torch.set_num_threads(options.threads)
        device = torch.device(options.device)
        metadata["runtime"] = torch.__version__
        if device.type == "cuda":
            metadata["gpu"] = torch.cuda.get_device_name(device)

        if name == "places365":
            from torchvision import transforms
            from torchvision.models import resnet18

            weights = options.places_weights
            if weights is None:
                raise ValueError("Provide the official ResNet-18 checkpoint with --places-weights")
            model = resnet18(num_classes=365)
            checkpoint = torch.load(weights, map_location="cpu", weights_only=True)
            model.load_state_dict({key.removeprefix("module."): value for key, value in checkpoint["state_dict"].items()})
            model.to(device).eval()
            labels_path = options.places_labels or download(PLACES_LABELS, cache / "categories_places365.txt")
            rows = [line.split() for line in labels_path.read_text(encoding="utf-8").splitlines() if line.strip()]
            native_ids = [label for label, _ in sorted(rows, key=lambda row: int(row[1]))]
            if sorted(int(index) for _, index in rows) != list(range(365)):
                raise ValueError("Expected 365 contiguous Places365 class indices")
            transform = transforms.Compose([
                transforms.Resize((256, 256)), transforms.CenterCrop(224),
                transforms.ToTensor(), transforms.Normalize(
                    [0.485, 0.456, 0.406], [0.229, 0.224, 0.225]
                ),
            ])
            metadata["checkpoint"] = str(weights.resolve())

            @torch.inference_mode()
            def infer(path):
                image = transform(image_input(path)).unsqueeze(0).to(device)
                return model(image)[0].softmax(dim=0).cpu().numpy()

        elif name == "siglip2":
            from transformers import AutoModel, AutoProcessor
            from torch.nn.functional import normalize

            model = AutoModel.from_pretrained(SIGLIP, revision=options.siglip_revision, cache_dir=cache / "hf").to(device).eval()
            processor = AutoProcessor.from_pretrained(SIGLIP, revision=options.siglip_revision, cache_dir=cache / "hf")
            native_ids = list(classes)
            prompts = [f"a photo of {spec['siglip_text'].lower()}." for spec in classes.values()]
            tokens = processor.tokenizer(
                prompts, padding="max_length", max_length=64, truncation=True, return_tensors="pt"
            ).to(device)
            with torch.inference_mode():
                raw_text = model.get_text_features(**tokens)
                text_features = normalize(raw_text.pooler_output if hasattr(raw_text, "pooler_output") else raw_text, dim=-1)
            metadata.update(checkpoint=SIGLIP, revision=getattr(model.config, "_commit_hash", None), prompts=prompts)

            @torch.inference_mode()
            def infer(path):
                pixels = processor(images=image_input(path), return_tensors="pt").to(device)
                raw_img = model.get_image_features(**pixels)
                image_features = normalize(raw_img.pooler_output if hasattr(raw_img, "pooler_output") else raw_img, dim=-1)
                logits = (image_features @ text_features.T) * model.logit_scale.exp() + model.logit_bias
                return logits[0].sigmoid().cpu().numpy()

        else:
            if name == "efficientat":
                root = options.efficientat_repo.resolve()
                if not (root / "models/mn/model.py").is_file():
                    raise ValueError("Provide the EfficientAT checkout with --efficientat-repo")
                with upstream_import(root, root):
                    from models.mn.model import get_model
                    from models.preprocess import AugmentMelSTFT

                    model = get_model(width_mult=1.0, pretrained_name="mn10_as")
                mel = AugmentMelSTFT().to(device).eval()
                native_ids = audio_ids(root / "metadata/class_labels_indices.csv")
                metadata.update(checkpoint="mn10_as", source_revision=checkout_revision(root))

                def forward(waveform):
                    logits, _ = model(mel(waveform).unsqueeze(1))
                    return logits.sigmoid()
            else:
                root = options.panns_repo.resolve()
                source = root / "pytorch/models.py"
                if not source.is_file():
                    raise ValueError("Provide the audioset_tagging_cnn checkout with --panns-repo")
                with upstream_import(source.parent):
                    spec = spec_from_file_location("cadence_panns_models", source)
                    module = module_from_spec(spec)
                    spec.loader.exec_module(module)
                native_ids = audio_ids(options.panns_labels or download(PANNS_LABELS, cache / "panns_labels.csv"))
                if len(native_ids) != 527:
                    raise ValueError("Expected 527 PANNs class IDs")
                model = module.Cnn14(32000, 1024, 320, 64, 50, 14000, 527)
                weights = options.panns_weights or download(
                    "https://zenodo.org/records/3987831/files/Cnn14_mAP%3D0.431.pth?download=1",
                    cache / "Cnn14_mAP=0.431.pth",
                )
                model.load_state_dict(torch.load(weights, weights_only=True, map_location="cpu")["model"])
                metadata.update(checkpoint=str(weights.resolve()), source_revision=checkout_revision(root))

                def forward(waveform):
                    return model(waveform)["clipwise_output"]

            model.to(device).eval()
            metadata["sample_rate"] = 32000

            @torch.inference_mode()
            def infer(path):
                waveform = torch.from_numpy(audio_input(path, 32000, options.audio_seconds)).unsqueeze(0).to(device)
                return forward(waveform)[0].cpu().numpy()

    columns = {key: index for index, key in enumerate(native_ids)}
    mapping = {}
    for label, spec in classes.items():
        ids = [label] if name == "siglip2" else spec["places365" if name == "places365" else "audioset"]
        missing = set(ids) - columns.keys()
        if missing:
            raise ValueError(f"{name} lacks IDs {sorted(missing)} for {label!r}. Use common supported classes.")
        mapping[label] = [columns[key] for key in ids]

    def predict(path):
        scores = infer(path)
        if scores.shape != (len(native_ids),):
            raise ValueError(f"{name} returned {scores.shape}, expected {(len(native_ids),)}")
        return {label: max(float(scores[index]) for index in indices) for label, indices in mapping.items()}

    return predict, metadata
