#!/usr/bin/env bash
# Installs whisper.cpp's whisper-server, an English Whisper model and the Silero VAD model (which
# stops Whisper hallucinating words on silence and noise) for the bridge's speech-to-text.
#
#   scripts/setup-whisper.sh                    # base.en, build from source if possible
#   scripts/setup-whisper.sh --model small.en   # more accurate, ~3x slower
#   scripts/setup-whisper.sh --prebuilt         # skip the build, use upstream's Linux binaries
#
# Installs to $BMO_DATA_DIR/whisper (default ~/.local/share/bmo/whisper); nothing goes into the repo.
# Start the server with scripts/whisper-server.sh. See docs/speech.md.
set -euo pipefail

WHISPER_VERSION=1.9.6
SOURCE_SHA256=7ab15dc88022d2425ad94dcffd8abbf1b6d7018089b4e48d6b40780738e0b445
# Upstream's CI build of v1.9.6 (the tagged release itself has no binaries).
PREBUILT_TAG=b5907
PREBUILT_X64_SHA256=a6199027fe5b4239c84171d2bca4c0ff44ec86a515494d5a39b237b212d429bd
PREBUILT_ARM64_SHA256=da2e86ac058e1db0281167355428665b82c0d92e4506d186a3894bec55ceefef

VAD_MODEL=ggml-silero-v6.2.0.bin
VAD_SHA256=2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987

model_sha256() {
  case "$1" in
    tiny.en) echo 921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f ;;
    base.en) echo a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002 ;;
    small.en) echo c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d ;;
    *) return 1 ;;
  esac
}

usage() {
  sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
  echo
  echo "Options: --model tiny.en|base.en|small.en (repeatable)  --source  --prebuilt  --force"
}

models=()
method=auto
force=0
while [ $# -gt 0 ]; do
  case "$1" in
    --model)
      [ $# -ge 2 ] || { usage >&2; exit 2; }
      model_sha256 "$2" >/dev/null || { echo "unknown model: $2" >&2; exit 2; }
      models+=("$2")
      shift 2
      ;;
    --source) method=source; shift ;;
    --prebuilt) method=prebuilt; shift ;;
    --force) force=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done
[ ${#models[@]} -gt 0 ] || models=(base.en)

DEST="${BMO_DATA_DIR:-$HOME/.local/share/bmo}/whisper"
BIN="$DEST/bin"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

log() { echo "setup-whisper: $*" >&2; }
die() { log "$*"; exit 1; }

sha256() {
  if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

# fetch URL FILE SHA256
fetch() {
  log "downloading $1"
  curl -fL --retry 3 --progress-bar -o "$2.part" "$1"
  local got
  got="$(sha256 "$2.part")"
  [ "$got" = "$3" ] || die "checksum mismatch for $1 (got $got, want $3)"
  mv "$2.part" "$2"
}

# Runs the tools rather than just finding them: a version manager's shim (e.g. mise) can be on PATH
# without a version that works here.
have_toolchain() {
  cmake --version >/dev/null 2>&1 && { c++ --version >/dev/null 2>&1 || clang++ --version >/dev/null 2>&1; }
}

build_from_source() {
  have_toolchain || die "--source needs cmake and a C++ compiler (Ubuntu: sudo apt install build-essential cmake)"
  fetch "https://github.com/ggml-org/whisper.cpp/archive/refs/tags/v$WHISPER_VERSION.tar.gz" "$TMP/src.tar.gz" "$SOURCE_SHA256"
  tar xzf "$TMP/src.tar.gz" -C "$TMP"
  local src="$TMP/whisper.cpp-$WHISPER_VERSION"
  log "building whisper-server $WHISPER_VERSION (a few minutes)"
  # Static, so the install is one self-contained binary; GGML_NATIVE tunes it for this CPU.
  {
    cmake -S "$src" -B "$src/build" -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
      -DGGML_NATIVE=ON -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_EXAMPLES=ON -DWHISPER_SDL2=OFF &&
      cmake --build "$src/build" --config Release -j "$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)" \
        --target whisper-server
  } >"$TMP/build.log" 2>&1 || { tail -n 30 "$TMP/build.log" >&2; die "build failed (log above)"; }
  rm -rf "$BIN" && mkdir -p "$BIN"
  cp "$src/build/bin/whisper-server" "$BIN/"
}

install_prebuilt() {
  [ "$(uname -s)" = Linux ] || die "prebuilt binaries are Linux-only here; use --source (macOS: also 'brew install whisper-cpp')"
  local arch sum
  case "$(uname -m)" in
    x86_64) arch=x64; sum=$PREBUILT_X64_SHA256 ;;
    aarch64 | arm64) arch=arm64; sum=$PREBUILT_ARM64_SHA256 ;;
    *) die "no prebuilt binary for $(uname -m); use --source" ;;
  esac
  fetch "https://github.com/ggml-org/whisper.cpp/releases/download/$PREBUILT_TAG/whisper-bin-ubuntu-$arch.tar.gz" \
    "$TMP/bin.tar.gz" "$sum"
  tar xzf "$TMP/bin.tar.gz" -C "$TMP"
  rm -rf "$BIN" && mkdir -p "$BIN"
  cp -a "$TMP/whisper-bin-ubuntu-$arch"/whisper-server "$TMP/whisper-bin-ubuntu-$arch"/lib*.so* "$BIN/"

  # The binaries need the GCC OpenMP runtime, which minimal systems without a compiler lack.
  if LD_LIBRARY_PATH="$BIN" ldd "$BIN/whisper-server" | grep -q 'libgomp.*not found'; then
    command -v apt-get >/dev/null || die "libgomp.so.1 is missing; install your distro's libgomp package"
    log "libgomp.so.1 missing; extracting libgomp1 into $BIN (no root needed)"
    (cd "$TMP" && apt-get download libgomp1 >/dev/null)
    dpkg-deb -x "$TMP"/libgomp1_*.deb "$TMP/gomp"
    find "$TMP/gomp" -name 'libgomp.so.1*' -exec cp -a {} "$BIN/" \;
  fi
  if LD_LIBRARY_PATH="$BIN" ldd "$BIN/whisper-server" | grep 'not found' >&2; then
    die "whisper-server is missing the libraries above"
  fi
}

if [ "$force" = 1 ] || [ ! -x "$BIN/whisper-server" ]; then
  if [ "$method" = auto ]; then
    if have_toolchain; then method=source; else method=prebuilt; fi
  fi
  log "installing whisper-server ($method) into $BIN"
  case "$method" in
    source) build_from_source ;;
    prebuilt) install_prebuilt ;;
  esac
  echo "$WHISPER_VERSION $method" >"$BIN/VERSION"
else
  log "whisper-server already installed ($(cat "$BIN/VERSION" 2>/dev/null || echo unknown)); --force to reinstall"
fi

mkdir -p "$DEST/models"
for m in "${models[@]}"; do
  f="$DEST/models/ggml-$m.bin"
  if [ -f "$f" ] && [ "$force" = 0 ]; then
    log "model $m already downloaded"
    continue
  fi
  fetch "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-$m.bin" "$f" "$(model_sha256 "$m")"
done

if [ -f "$DEST/models/$VAD_MODEL" ] && [ "$force" = 0 ]; then
  log "VAD model already downloaded"
else
  fetch "https://huggingface.co/ggml-org/whisper-vad/resolve/main/$VAD_MODEL" "$DEST/models/$VAD_MODEL" "$VAD_SHA256"
fi

log "done. Start the server with: scripts/whisper-server.sh${models[0]:+ --model ${models[0]}}"
