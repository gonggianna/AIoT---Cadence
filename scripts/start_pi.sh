#!/usr/bin/env bash
set -euo pipefail

# Cadence Edge Launcher for Raspberry Pi 4B (8 GB)
# Starts the LAN HTTP+SSE Music Server (with 30-song RAM audio cache)
# and optionally starts the live ESP32 -> Inference -> Music pipeline.
#
# Usage:
#   ./scripts/start_pi.sh                 # Music server only (180-song default, 64 MB on-demand LRU cache)
#   ./scripts/start_pi.sh --100           # Music server with 100-song CN/EN catalog
#   ./scripts/start_pi.sh --live          # Music server + live ESP32 capture + Places365 + YAMNet
#   ./scripts/start_pi.sh --live --siglip # Music server + live ESP32 capture + SigLIP-2 + YAMNet

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

MODE="server"
SCENE_MODEL="places365"
ESP_URL="${ESP_URL:-http://192.168.4.1}"
PORT="${PORT:-8765}"
THREADS="${THREADS:-4}"

for arg in "$@"; do
  case "$arg" in
    --live) MODE="live" ;;
    --pipeline-only) MODE="pipeline" ;;
    --siglip) SCENE_MODEL="siglip2" ;;
    --100) CATALOG_MODE="shortlist_30" ;;
    --180) CATALOG_MODE="shortlist_180" ;;
  esac
done

export HOST="0.0.0.0"
export PORT="$PORT"
export CADENCE_SCENE_MODEL="${CADENCE_SCENE_MODEL:-$SCENE_MODEL}"
if [[ "$MODE" == "live" ]]; then
  export CADENCE_SCENE_MODEL="$SCENE_MODEL"
  export CADENCE_CLI_LIVE=1
fi
export CATALOG_MODE="${CATALOG_MODE:-shortlist_180}"
export CACHE_AUDIO_RAM="${CACHE_AUDIO_RAM:-1}"

if [[ "$MODE" != "pipeline" ]]; then
  echo "=== Starting Cadence Music Server on 0.0.0.0:${PORT} (RAM audio cache enabled) ==="
  node backend/music/server.js &
  SERVER_PID=$!

  cleanup() {
    echo ""
    echo "Stopping Cadence Edge services..."
    kill "$SERVER_PID" 2>/dev/null || true
  }
  trap cleanup EXIT INT TERM

  sleep 2

  if [[ "$MODE" == "server" ]]; then
    echo "Server running in standalone phone-control mode. Press Ctrl+C to stop."
    wait "$SERVER_PID"
    exit 0
  fi
fi

PYTHON_BIN="$ROOT_DIR/.venv/bin/python"
if [[ ! -x "$PYTHON_BIN" ]]; then
  PYTHON_BIN="$(command -v python3)"
fi

SESSION_DIR="${SESSION_DIR:-samples/live_capture/pi_$(date +%Y%m%d_%H%M%S)}"
CAPTURE_ARGS=()
if [[ -n "${CAPTURE_SESSION_ID:-}" ]]; then
  CAPTURE_ARGS+=(--session-id "$CAPTURE_SESSION_ID")
fi
mkdir -p "$SESSION_DIR"

echo "=== Starting Live Edge Pipeline (ESP32=$ESP_URL, scene_model=$SCENE_MODEL, threads=$THREADS) ==="
INFER_ARGS=(
  backend/inference/cadence_inference.py
  --media-root "$SESSION_DIR"
  --scene-model "$SCENE_MODEL"
  --cache .cadence-cache
  --threads "$THREADS"
  --audio-seconds 2.0
  --post-url "http://127.0.0.1:${PORT}/context-update"
)

if [[ "$SCENE_MODEL" == "places365" ]]; then
  INFER_ARGS+=(--places-weights backend/inference/resnet18_places365.pth.tar)
fi

"$PYTHON_BIN" scripts/capture_esp32.py "${CAPTURE_ARGS[@]}" \
  --esp-url "$ESP_URL" \
  --media-dir "$SESSION_DIR" \
  --jsonl-out "$SESSION_DIR/sensor_log.jsonl" \
  | "$PYTHON_BIN" "${INFER_ARGS[@]}"
