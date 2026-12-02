#!/usr/bin/env bash
# Build xiaozhi-esp32 for the Waveshare ESP32-S3-Touch-LCD-4B.
# Usage: firmware/scripts/build.sh [extra scripts/build.py args...]
# Env: BOARD, VARIANT, LANGUAGE override the defaults below.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
FW="$ROOT/firmware/xiaozhi-esp32"
BOARD="${BOARD:-waveshare/esp32-s3-touch-lcd-4b}"
VARIANT="${VARIANT:-esp32-s3-touch-lcd-4b}"
LANGUAGE="${LANGUAGE:-en-US}"

if [ ! -f "$FW/CMakeLists.txt" ]; then
  echo "build: $FW is empty; run 'git submodule update --init'" >&2
  exit 1
fi

# shellcheck source=../../scripts/idf-env.sh
. "$ROOT/scripts/idf-env.sh" 2>/dev/null

cd "$FW"
python scripts/build.py "$BOARD" --name "$VARIANT" --language "$LANGUAGE" "$@"
echo "build: OK -> $FW/build (merged image: build/merged-binary.bin)"
