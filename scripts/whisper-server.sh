#!/usr/bin/env bash
# Runs whisper-server (installed by scripts/setup-whisper.sh) for the bridge's STT_URL.
#
#   scripts/whisper-server.sh                     # base.en on 127.0.0.1:8080
#   scripts/whisper-server.sh --model small.en --port 8081
#   scripts/whisper-server.sh --no-vad            # don't filter non-speech (not recommended)
#
# Extra arguments after -- are passed to whisper-server (e.g. -- --threads 8).
set -euo pipefail

DEST="${BMO_DATA_DIR:-$HOME/.local/share/bmo}/whisper"
model="${WHISPER_MODEL:-base.en}"
host=127.0.0.1
port=8080
vad=1
while [ $# -gt 0 ]; do
  case "$1" in
    --model) model="$2"; shift 2 ;;
    --host) host="$2"; shift 2 ;;
    --port) port="$2"; shift 2 ;;
    --no-vad) vad=0; shift ;;
    --) shift; break ;;
    -h | --help) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1 (pass whisper-server options after --)" >&2; exit 2 ;;
  esac
done

server="$DEST/bin/whisper-server"
model_file="$DEST/models/ggml-$model.bin"
[ -x "$server" ] || { echo "whisper-server not installed; run scripts/setup-whisper.sh" >&2; exit 1; }
[ -f "$model_file" ] || { echo "model $model not downloaded; run scripts/setup-whisper.sh --model $model" >&2; exit 1; }

# Silero VAD drops non-speech before decoding: without it Whisper turns silence into words ("you").
vad_args=()
if [ "$vad" = 1 ]; then
  vad_model="$DEST/models/ggml-silero-v6.2.0.bin"
  [ -f "$vad_model" ] || { echo "VAD model missing; run scripts/setup-whisper.sh (or pass --no-vad)" >&2; exit 1; }
  vad_args=(--vad --vad-model "$vad_model")
fi

# Encoding is compute-bound; past ~8 threads gains are small and it competes with the bridge.
cores="$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)"
threads=$((cores > 8 ? 8 : cores))

export LD_LIBRARY_PATH="$DEST/bin${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
exec "$server" --model "$model_file" --host "$host" --port "$port" --threads "$threads" \
  --language en --no-timestamps "${vad_args[@]}" "$@"
