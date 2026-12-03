# Development setup

## Host toolchains (mise)

Host tools are pinned in [`mise.toml`](../mise.toml) and managed with [mise](https://mise.jdx.dev/).

| Tool | Version | Why |
|---|---|---|
| Node.js | 22 (LTS line) | Bridge service; `@github/copilot-sdk` requires Node `^20.19.0` or `>=22.12.0` |
| Python | 3.12 | Helper scripts and ESP-IDF tooling |

### First-time setup

1. Install mise: https://mise.jdx.dev/getting-started.html
2. From the repo root, trust the config and install the pinned tools:

   ```sh
   mise trust
   mise install
   ```

3. Check the versions:

   ```sh
   mise exec -- node --version     # v22.x
   mise exec -- python --version   # Python 3.12.x
   ```

### Running commands

- If mise is activated in your shell (`eval "$(mise activate bash)"` or `zsh`), the pinned versions apply
  automatically inside this repo, so you can run `node`, `npm`, and `python` directly.
- Otherwise, prefix commands with `mise exec --`:

  ```sh
  mise exec -- npm test
  mise exec -- python scripts/some-script.py
  ```

The pins in `mise.toml` override any global mise defaults (for example a global `node = "latest"`)
while you're inside the repo.

### Bridge

```sh
cd bridge && mise exec -- npm ci && mise exec -- npm run dev
```

See [bridge/README.md](../bridge/README.md) for scripts and configuration.

### Copilot SDK

The bridge talks to Copilot through `@github/copilot-sdk`, which bundles its own Copilot CLI runtime.
See [copilot-sdk-notes.md](copilot-sdk-notes.md#setup) for details.

- **Ubuntu 26.10 ships OpenSSL 4.** The runtime needs OpenSSL 3, so install
  `sudo apt install libssl3t64`. Without it, authentication fails with "Not authenticated".
- **Authentication:** a headless machine has no keychain for the CLI's `/login`, so give the bridge
  a token: `export COPILOT_GITHUB_TOKEN=$(gh auth token)`. The account needs a Copilot seat.
- **Running from inside a Copilot CLI terminal:** unset `COPILOT_CLI_PATH` first
  (`env -u COPILOT_CLI_PATH …`). Otherwise the SDK uses that CLI and fails with "SDK protocol version
  mismatch".

### Speech services

The bridge needs a local STT server and a local TTS server. Install and run them with the scripts in
`scripts/`; see [speech.md](speech.md):

```sh
sudo apt install build-essential cmake   # optional: build whisper.cpp from source
scripts/setup-whisper.sh && scripts/whisper-server.sh   # speech-to-text, port 8080
scripts/setup-piper.sh && scripts/piper-server.sh       # text-to-speech, port 5000 (another terminal)
```

### Run everything as services

Once the bridge works by hand, `scripts/install-services.sh` sets up three systemd user services
that start when you log in: `bmo-whisper`, `bmo-piper` and `bmo-bridge`. The script builds the
bridge, installs the units in `~/.config/systemd/user/` and starts them. The units run from this
checkout. Run the script again after pulling (to rebuild and restart the bridge) or after moving the
checkout.

```sh
scripts/install-services.sh             # install, enable and start
scripts/install-services.sh --linger    # also start at boot, before anyone logs in
scripts/install-services.sh --print     # show the unit files only
scripts/install-services.sh --uninstall # stop and remove them
```

- **Settings** come from `bridge/.env`, the same file `npm run dev` reads. A service can't see your
  shell's environment or a keychain login, so put `COPILOT_GITHUB_TOKEN=…` there (and
  `chmod 600 bridge/.env`). For a different Whisper model or Piper voice, add an override:
  `systemctl --user edit bmo-whisper`, then `[Service]` and `Environment=WHISPER_MODEL=small.en`
  (`PIPER_VOICE=…` for `bmo-piper`).
- **Node** runs through `mise exec` when mise is installed, so the unit follows `mise.toml`.
- **Restarts:** each service restarts 5 s after a crash. The bridge doesn't restart when it exits
  with status 78, which means bad configuration or no Copilot sign-in. Fix `bridge/.env`, then
  `systemctl --user restart bmo-bridge`.
- **Status:** `systemctl --user status 'bmo-*'`.
- **Logs** go to the journal:

  ```sh
  journalctl --user -u 'bmo-*' -f                                # all three, live
  journalctl --user -u bmo-bridge -b                             # bridge, since boot
  journalctl --user -u bmo-bridge -o cat -f | (cd bridge && npx pino-pretty)  # readable bridge logs
  ```

## Firmware toolchain (ESP-IDF)

The firmware ([firmware/README.md](../firmware/README.md)) is built with ESP-IDF. xiaozhi-esp32 requires
**ESP-IDF v6.0.1 or newer** (5.x is not supported). We use the **`release/v6.1`** branch, tested with
v6.1.1. Install it with Espressif's script and keep its Python env on the mise Python 3.12.

### System packages (Ubuntu/Debian)

```sh
sudo apt install git wget flex bison gperf ccache libffi-dev libssl-dev dfu-util libusb-1.0-0
```

You don't need `python3-venv`, `cmake`, or `ninja` from apt. The steps below use mise's Python and
ESP-IDF's own cmake and ninja.

### Install ESP-IDF

```sh
mkdir -p ~/esp && cd ~/esp
git clone -b release/v6.1 --depth 1 --recursive --shallow-submodules --jobs 8 \
  https://github.com/espressif/esp-idf.git
cd esp-idf

# Use mise's Python 3.12. The system python3 may lack venv or be too new.
mise exec python@3.12 -- ./install.sh esp32s3
mise exec python@3.12 -- python3 tools/idf_tools.py install cmake ninja
```

This puts the toolchains in `~/.espressif/tools` and the Python env in
`~/.espressif/python_env/idf6.1_py3.12_env`.

### Activate in a shell

Source the helper script from the repo root:

```sh
. scripts/idf-env.sh
idf.py --version     # ESP-IDF v6.1.x
```

`scripts/idf-env.sh` sets `IDF_PATH` (default `~/esp/esp-idf`) and `IDF_PYTHON_ENV_PATH` (default the
py3.12 env above), then sources ESP-IDF's `export.sh`. Pinning `IDF_PYTHON_ENV_PATH` matters. Without it,
`export.sh` looks for an env matching whatever `python3` is on `PATH` (for example the system 3.14) and fails.
Override either variable if you installed somewhere else.

`idf.py` may print "Git version unavailable" because a shallow clone has no tags. This is harmless.

### Serial port access

The board shows up as `/dev/ttyACM0` (USB `303a:1001`, native USB-Serial/JTAG). The port is owned by group
`dialout`. Add yourself to that group once:

```sh
sudo usermod -aG dialout "$USER"
```

Log out and back in, or run `newgrp dialout` in the current shell. Then check:

```sh
id -nG | grep -w dialout
test -r /dev/ttyACM0 -a -w /dev/ttyACM0 && echo "serial OK"
```

If the port isn't there, hold **BOOT**, tap **RESET** and release **BOOT** to enter download mode.
