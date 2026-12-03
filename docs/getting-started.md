# Getting started

From a fresh clone to talking to Copilot through BMO. Each step links to the detailed docs if you
need more.

The host half (steps 1–4) works without the board: the fake device plays a recorded question to
the bridge the same way the board would. Do that first, then flash the board (steps 5–7).

## What you need

- **The board:** Waveshare ESP32-S3 "Smart 86 Box" (ESP32-S3-Touch-LCD-4B), and a USB-C data cable
  ([hardware-and-references.md](hardware-and-references.md)).
- **A Linux host** on the same LAN, to run the bridge, speech-to-text and text-to-speech. Tested on
  Ubuntu 26.10 x86_64 with a 6-core CPU and no GPU.
- **A 2.4 GHz Wi-Fi network** that lets the board reach the host on port 8000. Guest networks often
  isolate clients from each other, and then the board can't connect.
- **A GitHub account with a Copilot seat**, and the [GitHub CLI](https://cli.github.com/) signed in
  (`gh auth login`).

## 1. Clone and install host tools

```sh
git clone --recurse-submodules https://github.com/eridanilabs/bmo.git
cd bmo
```

Node.js and Python are pinned with [mise](https://mise.jdx.dev/getting-started.html). Install mise,
then:

```sh
mise trust && mise install
sudo apt install build-essential cmake libssl3t64
```

- `libssl3t64` is OpenSSL 3, which the Copilot runtime needs. Ubuntu 26.10 ships OpenSSL 4.
- `build-essential` and `cmake` let `setup-whisper.sh` build whisper.cpp from source; without them it
  uses a prebuilt binary.

If mise isn't activated in your shell, put `mise exec --` in front of `node` and `npm` commands
below. More detail: [dev-setup.md](dev-setup.md#host-toolchains-mise).

## 2. Install and start the speech services

Run each server in its own terminal. Both install outside the repo, under `~/.local/share/bmo`.

```sh
scripts/setup-whisper.sh && scripts/whisper-server.sh   # speech-to-text on port 8080
scripts/setup-piper.sh && scripts/piper-server.sh       # text-to-speech on port 5000
```

The first run downloads the Whisper `base.en` model (148 MB) and the Piper `en_US-kristin-medium`
voice. More detail, other models and voices: [speech.md](speech.md).

## 3. Configure and start the bridge

```sh
cd bridge
npm ci
cp .env.example .env && chmod 600 .env
```

Edit `bridge/.env`:

```sh
DEVICE_TOKEN=<output of: openssl rand -hex 16>   # the board's password to the bridge
BRAIN=echo                                       # for now: BMO repeats what it heard
```

Start it (still in `bridge/`):

```sh
npm run dev
```

It logs `listening` on port 8000 and warns if a speech server isn't reachable. In another terminal,
check the voice loop with the fake device:

```sh
cd bridge
npm run fake-device -- --wav test/fixtures/jfk-5s.wav --mode realtime --out /tmp/reply.wav
```

It prints what the bridge sent back, including the transcript (`{"type":"stt","text":"And so my
fellow America, ask not."}`), and saves BMO's spoken reply ("You said: …") to `/tmp/reply.wav`. Play it with `aplay /tmp/reply.wav`.

## 4. Connect Copilot

Edit `bridge/.env` again:

```sh
BRAIN=copilot
COPILOT_GITHUB_TOKEN=<output of: gh auth token>
COPILOT_WORKDIR=/path/to/a/project     # the directory Copilot works in
```

Restart the bridge (Ctrl+C, then `npm run dev`); it reads `.env` only at startup. If it exits with
status 78, read the message: usually a missing token or OpenSSL 3. Then ask a question with the fake
device. Any 16-bit WAV recording works (`arecord` and `aplay` are in `alsa-utils`):

```sh
arecord -f S16_LE -r 16000 -c 1 -d 4 /tmp/q.wav      # say "What files are in this folder?"
npm run fake-device -- --wav /tmp/q.wav --mode realtime --timeout 120 --out /tmp/reply.wav && aplay /tmp/reply.wav
```

Each question is a billed Copilot request. By default Copilot can read files and run read-only
commands like `ls` or `git status` without asking. BMO asks out loud before it runs any other
command, writes a file or fetches a URL. With the fake device, record
yourself saying "yes" and pass it with `--answer yes.wav`. Change what's allowed with the `PERMISSIONS_*` settings
([bridge/README.md](../bridge/README.md#permissions)).

## 5. Build and flash the firmware

Install ESP-IDF v6.1 and get access to the serial port by following
[dev-setup.md](dev-setup.md#firmware-toolchain-esp-idf). The download is a few GB, and you need
to log out and back in after joining `dialout`. Then plug the board in and, from the repo root:

```sh
. scripts/idf-env.sh
esptool.py --port /dev/ttyACM0 -b 921600 read_flash 0 ALL ~/bmo-factory-backup.bin   # once, ~90 s
firmware/scripts/build.sh     # ~4 min the first time
firmware/scripts/flash.sh
```

The build points the board at the bridge on this machine's LAN address, port 8000. If the bridge
runs on another machine, build with `BRIDGE_HOST=<its IP> firmware/scripts/build.sh`. The address is
built in, so if it changes you need to build and flash again. The bridge separately tells the board
where to open its WebSocket, using its own first LAN address. On a host with Docker, a VPN or
several network cards, set `PUBLIC_HOST=<the IP the board can reach>` in `bridge/.env`. More detail:
[firmware/README.md](../firmware/README.md#building-and-flashing).

If `/dev/ttyACM0` doesn't appear, put the board in download mode: hold **BOOT**, tap **RESET**,
release **BOOT**.

## 6. Join Wi-Fi

With the bridge running:

1. The board starts a hotspot, `Xiaozhi-<MAC>`, and says so, with a small BMO face over the hotspot
   name and address. Join it from a phone or laptop and open `http://192.168.4.1`.
2. Pick your **2.4 GHz** network and enter its password. Leave the advanced OTA URL empty.
3. The board reboots and joins Wi-Fi. The bridge logs `ota: device checked in` with the board's
   `deviceId` (its MAC), and BMO's face appears. The board connects to the bridge
   (`ws: device connected`) the first time you talk to it.

Lock the bridge to your board: put that MAC in `bridge/.env`, restart the bridge and reboot the
board (tap **RESET**).

```sh
ALLOWED_DEVICES=28:84:85:a2:4d:68
```

## 7. Talk to BMO

Say **"Hi ESP"** (the wake word), tap the screen or press **BOOT**, then ask your question.

- The status bar says "Listening", BMO's eyes go wide and the bars under its mouth follow your voice.
  BMO decides you've finished after 0.8 s of silence, then nods with a smile to show it heard you,
  and what it heard appears, dimmed, in the band at the bottom.
- BMO shows its **thinking** face while Copilot works (eyes darting, dots under the mouth), with
  what it's doing at the top ("Running command").
- BMO speaks the reply, sentence by sentence, starting about 2.5 s after you stop talking
  ([latency.md](latency.md)). Its mouth opens and closes with the sound, and the band at the bottom
  shows the sentence it's saying.
- If Copilot wants to run a command or change a file, BMO asks, with a raised eyebrow, a "?" and
  "Yes or no?" at the top. Answer "yes" or "no".
- If something fails (speech-to-text, Copilot, the server), BMO looks sad or shows X eyes, with a
  red chip at the top and the reason in the band at the bottom.
- Tap the screen, press **BOOT** or say "Hi ESP" while BMO is talking to stop it. A tap while it's
  listening stops listening. Don't double-press **BOOT**: that turns echo cancellation off.

The conversation carries on across questions. Each board has its own Copilot session, kept across
bridge restarts.

## 8. Keep it running

Once it all works by hand, stop the terminals and install the three services, so everything starts
when you log in:

```sh
scripts/install-services.sh             # add --linger to start at boot, before anyone logs in
systemctl --user status 'bmo-*'
journalctl --user -u 'bmo-*' -f
```

See [dev-setup.md](dev-setup.md#run-everything-as-services).

## Troubleshooting

| Symptom | Likely cause and fix |
| --- | --- |
| Bridge exits with "Not authenticated" or status 78 | No `COPILOT_GITHUB_TOKEN` in `bridge/.env`, no Copilot seat, or OpenSSL 3 missing (`sudo apt install libssl3t64`) |
| "SDK protocol version mismatch" | You started the bridge from inside a Copilot CLI terminal. Run it with `env -u COPILOT_CLI_PATH npm run dev` |
| Bridge warns "server not reachable" | Start `scripts/whisper-server.sh` or `scripts/piper-server.sh`. A sad face with "Speech-to-text isn't available" means the same |
| Board never logs `ota: device checked in` | The board can't reach the host. Same LAN, not a client-isolating guest network, port 8000 open in the host firewall (`sudo ufw allow 8000/tcp`), and the build's `BRIDGE_HOST` is the host's current IP |
| Board checks in (`ota: device checked in`) but never logs `ws: device connected` when you talk | The bridge gave the board an address it can't reach. Set `PUBLIC_HOST` in `bridge/.env` to the host's LAN IP |
| Bridge logs `ota: device_not_allowed` or `ws: device_not_allowed` | The board's MAC isn't in `ALLOWED_DEVICES` |
| Bridge logs `ws: bad or missing token` | `DEVICE_TOKEN` changed after the board checked in. Reboot the board (tap **RESET**) to fetch the new one |
| Board shows the stock emoji face, or asks for a binding code | It's running stock firmware or a saved OTA URL. Rebuild without `STOCK=1`, and leave the Wi-Fi portal's OTA URL empty. To start over, erase the saved settings ([firmware/README.md](../firmware/README.md#wi-fi-setup-and-connecting-to-the-bridge-verified-18)) |
| BMO doesn't hear the wake word or mishears | Speak closer, or adjust the mic level ([audio.md](audio.md)). `RECORD_DIR=/tmp/bmo-rec` saves what the bridge heard |
| BMO cuts you off mid-sentence | Raise `VAD_SILENCE_MS` (default 800) |
| BMO talks about an old folder or conversation | Each board keeps one Copilot conversation, even after you change `COPILOT_WORKDIR`. To start over, stop the bridge and delete the board's session: `rm -rf ~/.copilot/session-state/bmo-<MAC without colons>` (e.g. `bmo-288485a24d68`) |
| BMO is slow to answer | See [latency.md](latency.md). The bridge logs a `turn: latency` line for each turn |
| Want the factory firmware back | `esptool.py --port /dev/ttyACM0 -b 921600 write_flash 0 ~/bmo-factory-backup.bin` |

For more detail, set `LOG_LEVEL=debug` in `bridge/.env`. To watch the board's own log without
reflashing it, run `. scripts/idf-env.sh && idf.py -C firmware/xiaozhi-esp32 -p /dev/ttyACM0 monitor`
(exit with Ctrl+]).
