#!/usr/bin/env bash
# Runs Piper's HTTP server (installed by scripts/setup-piper.sh) for the bridge's TTS_URL.
#
#   scripts/piper-server.sh                                  # en_US-kristin-medium on 127.0.0.1:5000
#   scripts/piper-server.sh --voice en_US-ljspeech-medium --port 5001
#
# Extra arguments after -- are passed to piper.http_server (e.g. -- --length-scale 0.9).
set -euo pipefail

DEST="${BMO_DATA_DIR:-$HOME/.local/share/bmo}/piper"
voice="${PIPER_VOICE:-en_US-kristin-medium}"
host=127.0.0.1
port=5000
while [ $# -gt 0 ]; do
  case "$1" in
    --voice) voice="$2"; shift 2 ;;
    --host) host="$2"; shift 2 ;;
    --port) port="$2"; shift 2 ;;
    --) shift; break ;;
    -h | --help) sed -n '2,7p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1 (pass piper options after --)" >&2; exit 2 ;;
  esac
done

python="$DEST/venv/bin/python"
model="$DEST/voices/$voice.onnx"
[ -x "$python" ] || { echo "piper not installed; run scripts/setup-piper.sh" >&2; exit 1; }
[ -f "$model" ] || { echo "voice $voice not downloaded; run scripts/setup-piper.sh --voice $voice" >&2; exit 1; }

# --data-dir lets requests pick any downloaded voice by name ({"voice": "..."}).
exec "$python" -m piper.http_server --model "$model" --data-dir "$DEST/voices" \
  --host "$host" --port "$port" "$@"
