# Cadence inference subsystem

The standalone processor reads one v1 sensor_sample per JSONL line and writes
one validated v1 context_update per accepted line. It loads frozen Places365
ResNet-18 and YAMNet v1 once and runs without the recommender or playback.

## Setup

Use Python 3.11 or 3.12 and install the packages in requirements.txt.
Supply the official Places365 ResNet-18 checkpoint using --places-weights.
YAMNet and the Places365 label map download at first use unless already cached.
Weights, pilot images and audio, and the runtime cache are separate from this ZIP.
Supply trusted local sensor JSONL media paths.

## Run

From the directory containing this README:

    python cadence_inference.py --input cadence_inference_example.jsonl --media-root /path/to/pilot --places-weights /path/to/resnet18_places365.pth.tar --cache /path/to/cache

The example expects the original Cadence work/pilot directory. Omit --input to
read JSONL from stdin. Stdout contains context JSONL and stderr contains
diagnostics. The example output is included so you can inspect it without
downloading the models.

## Acceptance

    python cadence_inference_acceptance.py --pilot /path/to/pilot --places-weights /path/to/resnet18_places365.pth.tar --cache /path/to/cache --output acceptance_results.json

The acceptance runner uses the fixture builder in cadence_media_smoke.py.
It does not invoke that module's HTTP or playback entry point. The pilot folder
needs its original images/, audio/, and categories_places365.txt files, with a
writable parent for temporary mixed audio. The included acceptance results record
the five-case run with real checkpoints. See Cadence_Inference_Function_List.txt
for function responsibilities and workspace-specific run instructions.
