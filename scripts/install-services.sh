#!/usr/bin/env bash
# Installs systemd user services that start the bridge, whisper-server and Piper automatically.
#
#   scripts/install-services.sh              # build the bridge, install and start the units
#   scripts/install-services.sh --linger     # also start them at boot, before you log in
#   scripts/install-services.sh --no-start   # install and enable, but don't start now
#   scripts/install-services.sh --print      # show the unit files instead of installing
#   scripts/install-services.sh --uninstall  # stop, disable and remove the units
#
# Units: bmo-whisper, bmo-piper and bmo-bridge (which wants the other two). They run from this
# checkout, so re-run the script after moving it. Logs: journalctl --user -u 'bmo-*' -f
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
units=(bmo-whisper bmo-piper bmo-bridge)

mode=install
start=1
linger=0
while [ $# -gt 0 ]; do
  case "$1" in
    --no-start) start=0; shift ;;
    --linger) linger=1; shift ;;
    --print) mode=print; shift ;;
    --uninstall) mode=uninstall; shift ;;
    -h | --help) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

if [ "$mode" = uninstall ]; then
  systemctl --user disable --now "${units[@]/%/.service}" 2>/dev/null || true
  for u in "${units[@]}"; do rm -f "$unit_dir/$u.service"; done
  systemctl --user daemon-reload
  echo "removed ${units[*]}"
  exit 0
fi

# Node comes from mise when it's installed (so the unit follows mise.toml's pin), else from PATH.
if mise="$(command -v mise)"; then
  node=("$mise" exec -- node)
  npm=("$mise" exec -- npm)
elif node_bin="$(command -v node)"; then
  node=("$node_bin")
  npm=("$(dirname "$node_bin")/npm")
else
  echo "node not found; install it with mise (see docs/dev-setup.md)" >&2
  exit 1
fi

unit_whisper() {
  cat <<EOF
[Unit]
Description=BMO speech-to-text (whisper-server)
Documentation=file://$repo/docs/speech.md

[Service]
ExecStart=$repo/scripts/whisper-server.sh
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
}

unit_piper() {
  cat <<EOF
[Unit]
Description=BMO text-to-speech (Piper)
Documentation=file://$repo/docs/speech.md

[Service]
ExecStart=$repo/scripts/piper-server.sh
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
}

unit_bridge() {
  cat <<EOF
[Unit]
Description=BMO bridge (device <-> GitHub Copilot)
Documentation=file://$repo/bridge/README.md
Wants=bmo-whisper.service bmo-piper.service
After=bmo-whisper.service bmo-piper.service

[Service]
# Settings and secrets come from bridge/.env (see bridge/README.md#configuration).
WorkingDirectory=$repo/bridge
ExecStart=${node[*]} dist/main.js
Restart=on-failure
RestartSec=5
# 78: bad configuration or no Copilot sign-in. Restarting won't help; fix bridge/.env and restart.
RestartPreventExitStatus=78

[Install]
WantedBy=default.target
EOF
}

if [ "$mode" = print ]; then
  for u in "${units[@]}"; do
    echo "# $unit_dir/$u.service"
    "unit_${u#bmo-}"
    echo
  done
  exit 0
fi

# Fail early on missing pieces rather than leaving units that restart forever.
DATA="${BMO_DATA_DIR:-$HOME/.local/share/bmo}"
[ -x "$DATA/whisper/bin/whisper-server" ] || { echo "whisper-server not installed; run scripts/setup-whisper.sh" >&2; exit 1; }
[ -x "$DATA/piper/venv/bin/python" ] || { echo "piper not installed; run scripts/setup-piper.sh" >&2; exit 1; }

echo "building the bridge..."
(
  cd "$repo/bridge"
  [ -d node_modules ] || "${npm[@]}" ci --no-audit --no-fund
  "${npm[@]}" run build --silent
)

env_file="$repo/bridge/.env"
if ! grep -Eq '^[[:space:]]*BRAIN=echo' "$env_file" 2>/dev/null &&
  ! grep -Eq '^[[:space:]]*(COPILOT_GITHUB_TOKEN|GH_TOKEN)=.' "$env_file" 2>/dev/null; then
  echo "note: $env_file has no COPILOT_GITHUB_TOKEN. A service can't use your shell's token or a"
  echo "      keychain login, so add one (e.g. the output of 'gh auth token') and chmod 600 the file."
fi

mkdir -p "$unit_dir"
for u in "${units[@]}"; do
  "unit_${u#bmo-}" >"$unit_dir/$u.service"
done
systemctl --user daemon-reload
if [ "$start" = 1 ]; then
  systemctl --user enable --now "${units[@]/%/.service}"
  # Restart so a re-install picks up a rebuilt bridge.
  systemctl --user restart bmo-bridge.service
else
  systemctl --user enable "${units[@]/%/.service}"
fi

if [ "$linger" = 1 ]; then
  loginctl enable-linger "$USER"
fi

echo "installed ${units[*]} in $unit_dir"
echo "status: systemctl --user status 'bmo-*'    logs: journalctl --user -u 'bmo-*' -f"
