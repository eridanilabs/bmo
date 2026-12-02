#!/usr/bin/env bash
# Flash the last build to the board, optionally then open the serial monitor.
# Usage: firmware/scripts/flash.sh [--monitor]
# Env: PORT (default /dev/ttyACM0)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
FW="$ROOT/firmware/xiaozhi-esp32"
PORT="${PORT:-/dev/ttyACM0}"

if [ ! -f "$FW/build/flash_args" ]; then
  echo "flash: no build found; run firmware/scripts/build.sh first" >&2
  exit 1
fi
if [ ! -w "$PORT" ]; then
  echo "flash: cannot write $PORT (in group dialout? see docs/dev-setup.md)" >&2
  exit 1
fi

# shellcheck source=../../scripts/idf-env.sh
. "$ROOT/scripts/idf-env.sh" 2>/dev/null

cd "$FW"
if [ "${1:-}" = "--monitor" ]; then
  idf.py -p "$PORT" flash monitor
else
  idf.py -p "$PORT" flash
fi
