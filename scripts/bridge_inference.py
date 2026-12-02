"""Bridge validated Cadence inference context_update JSONL streams to the music HTTP server.

Uses only the Python standard library so it works in any environment without pip installs.

Examples:
  # Replay saved inference output to the local music server:
  python scripts/bridge_inference.py --input backend/inference/cadence_inference_example_output.jsonl

  # Pipe live inference output directly into the music server:
  python backend/inference/cadence_inference.py --places-weights <path> --media-root <path> \
    | python scripts/bridge_inference.py --url http://127.0.0.1:8765
"""

import argparse
from contextlib import nullcontext
import json
from pathlib import Path
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.request import ProxyHandler, Request, build_opener


NO_PROXY_OPENER = build_opener(ProxyHandler({}))


def http_json(base_url, route, payload=None, timeout=5.0):
    url = base_url.rstrip("/") + route
    data = None if payload is None else json.dumps(payload, allow_nan=False).encode("utf-8")
    headers = {"Content-Type": "application/json"} if data is not None else {}
    method = "POST" if data is not None else "GET"
    request = Request(url, data=data, headers=headers, method=method)
    try:
        with NO_PROXY_OPENER.open(request, timeout=timeout) as response:
            return response.status, json.loads(response.read().decode("utf-8"))
    except HTTPError as error:
        raw = error.read().decode("utf-8", errors="replace")
        try:
            body = json.loads(raw)
        except json.JSONDecodeError:
            body = {"error": raw}
        return error.code, body


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path, help="Path to a context_update JSONL file (defaults to stdin).")
    parser.add_argument("--url", type=str, default="http://127.0.0.1:8765",
                        help="Base URL of the Cadence music server.")
    parser.add_argument("--delay-ms", type=int, default=0,
                        help="Optional delay in milliseconds between posted updates.")
    parser.add_argument("--reset", action="store_true",
                        help="Call POST /reset on the music server before streaming.")
    parser.add_argument("--retry-confirmed", action="store_true",
                        help="Re-send each confirmed packet once to verify (session_id, event_id) deduplication.")
    parser.add_argument("--timeout", type=float, default=5.0,
                        help="HTTP request timeout in seconds.")
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)

    try:
        health_status, health = http_json(args.url, "/health", timeout=args.timeout)
    except URLError as error:
        print(f"ERROR: Could not reach music server at {args.url}: {error}", file=sys.stderr)
        return 2
    if health_status != 200:
        print(f"ERROR: Music server health check failed ({health_status}): {health}", file=sys.stderr)
        return 2

    if args.reset:
        reset_status, reset_body = http_json(args.url, "/reset", payload={}, timeout=args.timeout)
        if reset_status != 200:
            print(f"ERROR: /reset failed ({reset_status}): {reset_body}", file=sys.stderr)
            return 2

    source = args.input.open(encoding="utf-8-sig") if args.input else nullcontext(sys.stdin)
    sent = 0
    commands_issued = 0
    duplicates_suppressed = 0
    errors = 0

    with source as stream:
        for line_no, raw_line in enumerate(stream, 1):
            text = raw_line.strip()
            if not text:
                continue
            try:
                packet = json.loads(text)
            except json.JSONDecodeError as error:
                errors += 1
                print(f"ERROR: line {line_no} invalid JSON: {error}", file=sys.stderr)
                continue

            status, reply = http_json(args.url, "/context-update", payload=packet, timeout=args.timeout)
            sent += 1
            if status != 200:
                errors += 1
                print(f"ERROR: line {line_no} rejected ({status}): {reply}", file=sys.stderr)
                continue

            cmd = reply.get("crossfade_command")
            if cmd:
                commands_issued += 1
                print(
                    f"[line {line_no}] {packet.get('session_id')}/{packet.get('sample_id')} "
                    f"state={packet.get('change', {}).get('state')} -> CROSSFADE to {cmd['to_track_id']} "
                    f"({cmd['fade_ms']} ms, event={cmd['event_id']})",
                    flush=True,
                )
            else:
                print(
                    f"[line {line_no}] {packet.get('session_id')}/{packet.get('sample_id')} "
                    f"state={packet.get('change', {}).get('state')} -> {reply.get('action')}",
                    flush=True,
                )

            if args.retry_confirmed and packet.get("change", {}).get("state") == "confirmed":
                retry_status, retry_reply = http_json(args.url, "/context-update", payload=packet, timeout=args.timeout)
                if retry_status == 200 and retry_reply.get("duplicate") and retry_reply.get("crossfade_command") is None:
                    duplicates_suppressed += 1
                else:
                    errors += 1
                    print(
                        f"ERROR: line {line_no} retry deduplication failed ({retry_status}): {retry_reply}",
                        file=sys.stderr,
                    )

            if args.delay_ms > 0:
                time.sleep(args.delay_ms / 1000.0)

    summary = {
        "server": args.url,
        "sent": sent,
        "commands_issued": commands_issued,
        "duplicates_suppressed": duplicates_suppressed,
        "errors": errors,
    }
    print(json.dumps(summary), flush=True)
    return 0 if errors == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
