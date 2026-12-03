#!/usr/bin/env bash
# Installs Piper text-to-speech (piper-tts with its HTTP server) and an English voice for the bridge.
#
#   scripts/setup-piper.sh                                  # piper-tts 1.8.0 + en_US-kristin-medium
#   scripts/setup-piper.sh --voice en_US-ljspeech-medium    # another voice (repeatable)
#
# Installs to $BMO_DATA_DIR/piper (default ~/.local/share/bmo/piper): a Python venv and voices/.
# Nothing goes into the repo. Start the server with scripts/piper-server.sh. See docs/speech.md.
set -euo pipefail

PIPER_VERSION=1.8.0
# rhasspy/piper-voices revision the voice checksums below were taken from.
VOICES_REV=670c4b326e8dfbdbbe6c14a9c5f56d4bb93dcd05

# Voices whose training data is public domain or CC0 (see docs/speech.md). Fields: path, sha256 of
# .onnx, sha256 of .onnx.json.
voice_info() {
  case "$1" in
    en_US-kristin-medium) echo "en/en_US/kristin/medium 5849957f929cbf720c258f8458692d6103fff2f0e3d3b19c8259474bb06a18d4 5681426d4aead22195de70531eeeeddb46493cfaffc5764b2ea3db73428b651c" ;;
    en_US-ljspeech-medium) echo "en/en_US/ljspeech/medium 6f52a751e2349abe7a76735eb09dc1875298c77ea2342ffd2fef79ff81b87f22 141d612cc0a95ed7efc1ca936b845c2364967f2e9217c5dbfcf69fc4d6c65860" ;;
    en_US-kathleen-low) echo "en/en_US/kathleen/low 87adf17f5326bc0782282147a8b9788406236245f0f9b0e68dacb651bc1de8b6 39ebab88416edce0f63781754651788620cb97b9bb73ddf3c01f28e29a648feb" ;;
    *) return 1 ;;
  esac
}

usage() {
  sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'
  echo
  echo "Options: --voice en_US-kristin-medium|en_US-ljspeech-medium|en_US-kathleen-low  --force"
  echo "Env: PYTHON=/path/to/python3 (3.9+ with venv; default: the repo's mise Python, then python3)"
}

voices=()
force=0
while [ $# -gt 0 ]; do
  case "$1" in
    --voice)
      [ $# -ge 2 ] || { usage >&2; exit 2; }
      voice_info "$2" >/dev/null || { echo "unknown voice: $2 (see --help)" >&2; exit 2; }
      voices+=("$2")
      shift 2
      ;;
    --force) force=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done
[ ${#voices[@]} -gt 0 ] || voices=(en_US-kristin-medium)

REPO="$(cd "$(dirname "$0")/.." && pwd)"
DEST="${BMO_DATA_DIR:-$HOME/.local/share/bmo}/piper"
VENV="$DEST/venv"

log() { echo "setup-piper: $*" >&2; }
die() { log "$*"; exit 1; }

sha256() {
  if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

fetch() {
  log "downloading $1"
  curl -fL --retry 3 --progress-bar -o "$2.part" "$1"
  local got
  got="$(sha256 "$2.part")"
  [ "$got" = "$3" ] || die "checksum mismatch for $1 (got $got, want $3)"
  mv "$2.part" "$2"
}

usable_python() {
  [ -n "$1" ] && "$1" -c 'import sys, venv, ensurepip; sys.exit(sys.version_info < (3, 9))' 2>/dev/null
}

find_python() {
  local candidates=("${PYTHON:-}")
  command -v mise >/dev/null && candidates+=("$(cd "$REPO" && mise which python3 2>/dev/null || true)")
  candidates+=("$(command -v python3 || true)")
  for p in "${candidates[@]}"; do
    if usable_python "$p"; then echo "$p"; return; fi
  done
  die "need Python 3.9+ with venv (run 'mise install' in the repo, or 'sudo apt install python3-venv', or set PYTHON)"
}

if [ "$force" = 1 ] || ! "$VENV/bin/python" -c "import piper.http_server" 2>/dev/null; then
  python="$(find_python)"
  log "creating venv with $python ($("$python" --version))"
  rm -rf "$VENV"
  "$python" -m venv "$VENV"
  log "installing piper-tts[http]==$PIPER_VERSION"
  "$VENV/bin/pip" install --quiet --disable-pip-version-check "piper-tts[http]==$PIPER_VERSION"
else
  log "piper-tts already installed ($("$VENV/bin/pip" show piper-tts 2>/dev/null | sed -n 's/^Version: //p')); --force to reinstall"
fi

mkdir -p "$DEST/voices"
for v in "${voices[@]}"; do
  read -r path onnx_sum json_sum <<<"$(voice_info "$v")"
  if [ -f "$DEST/voices/$v.onnx" ] && [ -f "$DEST/voices/$v.onnx.json" ] && [ "$force" = 0 ]; then
    log "voice $v already downloaded"
    continue
  fi
  base="https://huggingface.co/rhasspy/piper-voices/resolve/$VOICES_REV/$path/$v"
  fetch "$base.onnx" "$DEST/voices/$v.onnx" "$onnx_sum"
  fetch "$base.onnx.json" "$DEST/voices/$v.onnx.json" "$json_sum"
done

log "done. Start the server with: scripts/piper-server.sh --voice ${voices[0]}"
