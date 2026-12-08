"""Bundle playable catalog, 30-song shortlist metadata, profiles, context map, sample events, and audio into backend/music/data.js.

IMPORTANT: Never regenerates or overwrites audio files.
"""
import base64
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def bundle():
    catalog = json.loads((ROOT / "backend/music/catalog.json").read_text(encoding="utf-8"))
    shortlist_30 = json.loads((ROOT / "backend/music/catalog_30_shortlist.json").read_text(encoding="utf-8"))
    full_180_path = ROOT / "backend/music/catalog_180_full.json"
    shortlist_180 = json.loads(full_180_path.read_text(encoding="utf-8")) if full_180_path.exists() else shortlist_30
    profiles = json.loads((ROOT / "backend/music/profiles.json").read_text(encoding="utf-8"))
    context_map = json.loads((ROOT / "backend/music/context_map.json").read_text(encoding="utf-8"))

    events = {}
    for event_file in sorted((ROOT / "samples/events").glob("*.json")):
        events[event_file.stem] = json.loads(event_file.read_text(encoding="utf-8"))

    audio = {}
    for track in catalog:
        audio_path = ROOT / track["file"]
        if not audio_path.exists():
            raise FileNotFoundError(f"Missing audio file for {track['id']}: {audio_path}")
        audio[track["id"]] = base64.b64encode(audio_path.read_bytes()).decode("ascii")

    payload = {
        "catalog": catalog,
        "shortlist_30": shortlist_30,
        "shortlist_180": shortlist_180,
        "profiles": profiles,
        "context_map": context_map,
        "events": events,
        "audio": audio,
    }
    out_path = ROOT / "backend/music/data.js"
    out_path.write_text(
        "const DEMO = " + json.dumps(payload, ensure_ascii=True) + ";\n",
        encoding="utf-8",
    )
    print(f"Bundled {len(catalog)} playable tracks + {len(shortlist_30)} shortlist entries + {len(shortlist_180)} full-catalog entries into {out_path.relative_to(ROOT)}.")


if __name__ == "__main__":
    bundle()
