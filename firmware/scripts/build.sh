#!/usr/bin/env bash
# Build xiaozhi-esp32 for the Waveshare ESP32-S3-Touch-LCD-4B.
# Usage: firmware/scripts/build.sh [extra scripts/build.py args...]
#
# By default this builds the BMO configuration: the board's config plus firmware/sdkconfig.bmo.defaults
# plus CONFIG_OTA_URL pointing at the bridge, so the device gets its WebSocket config from us.
#
# Env:
#   BOARD, VARIANT, LANGUAGE  override the defaults below
#   BRIDGE_HOST               host/IP the device uses to reach the bridge (default: this machine's LAN IPv4)
#   BRIDGE_PORT               bridge port (default: 8000)
#   OTA_URL                   full OTA URL; overrides BRIDGE_HOST/BRIDGE_PORT
#   STOCK=1                   build the unmodified upstream config (public xiaozhi cloud)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
FW="$ROOT/firmware/xiaozhi-esp32"
BOARD="${BOARD:-waveshare/esp32-s3-touch-lcd-4b}"
VARIANT="${VARIANT:-esp32-s3-touch-lcd-4b}"
LANGUAGE="${LANGUAGE:-en-US}"
OVERLAY="$ROOT/firmware/sdkconfig.bmo.defaults"

if [ ! -f "$FW/CMakeLists.txt" ]; then
  echo "build: $FW is empty; run 'git submodule update --init'" >&2
  exit 1
fi

lan_ip() {
  ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -1
}

# shellcheck source=../../scripts/idf-env.sh
. "$ROOT/scripts/idf-env.sh" 2>/dev/null

cd "$FW"
config_args=()
if [ "${STOCK:-0}" = "1" ]; then
  echo "build: STOCK=1, using the upstream config (OTA URL: public xiaozhi cloud)"
else
  if [ -z "${OTA_URL:-}" ]; then
    host="${BRIDGE_HOST:-$(lan_ip)}"
    if [ -z "$host" ]; then
      echo "build: could not detect a LAN IP; set BRIDGE_HOST or OTA_URL" >&2
      exit 1
    fi
    OTA_URL="http://${host}:${BRIDGE_PORT:-8000}/bmo/ota/"
  fi
  case "$OTA_URL" in
    http://*/ | https://*/) ;;
    *) echo "build: OTA_URL must start with http(s):// and end with '/': $OTA_URL" >&2; exit 1 ;;
  esac

  # build.py only reads board configs from main/boards/<board>/, so write a temporary variant config
  # there (removed on exit, keeping the submodule clean).
  board_dir="main/boards/$BOARD"
  bmo_cfg="config.bmo.json"
  trap 'rm -f "$FW/$board_dir/$bmo_cfg"' EXIT
  python - "$board_dir/config.json" "$board_dir/$bmo_cfg" "$VARIANT" "$OVERLAY" "$OTA_URL" <<'EOF'
import json, sys
src, dst, variant, overlay, ota_url = sys.argv[1:]
cfg = json.load(open(src, encoding="utf-8"))
extra = [
    line.strip()
    for line in open(overlay, encoding="utf-8")
    if line.strip().startswith("CONFIG_")
]
extra.append(f'CONFIG_OTA_URL="{ota_url}"')
builds = [b for b in cfg["builds"] if b["name"] == variant]
if not builds:
    sys.exit(f"build: variant {variant!r} not found in {src}")
for b in builds:
    b["sdkconfig_append"] = b.get("sdkconfig_append", []) + extra
cfg["builds"] = builds
json.dump(cfg, open(dst, "w", encoding="utf-8"), indent=2)
print("build: BMO overlay:", *extra, sep="\n  ")
EOF
  config_args=(-c "$bmo_cfg")
fi

python scripts/build.py "$BOARD" --name "$VARIANT" --language "$LANGUAGE" "${config_args[@]}" "$@"
grep -E '^CONFIG_OTA_URL=' sdkconfig || true
echo "build: OK -> $FW/build (merged image: build/merged-binary.bin)"
