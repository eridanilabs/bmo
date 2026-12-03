# Firmware

The device firmware is based on [xiaozhi-esp32](https://github.com/78/xiaozhi-esp32). That project already
supports our exact board (`main/boards/waveshare/esp32-s3-touch-lcd-4b`), including audio, display, Wi-Fi
setup, OTA and the WebSocket voice protocol.

We keep our changes in a fork, pulled into this repo as a git submodule:

| | |
|---|---|
| Path | `firmware/xiaozhi-esp32` |
| Fork | https://github.com/eridanilabs/xiaozhi-esp32 |
| Branch | `bmo` (all BMO changes go here; `main` mirrors upstream) |
| Upstream | https://github.com/78/xiaozhi-esp32 |

## Getting the code

```bash
# Fresh clone
git clone --recurse-submodules https://github.com/eridanilabs/bmo.git

# Existing clone
git submodule update --init
```

The submodule is pinned to a specific commit. To move it to the latest commit on the fork's `bmo` branch:

```bash
git submodule update --remote firmware/xiaozhi-esp32
git add firmware/xiaozhi-esp32
git commit -m "Bump firmware submodule"
```

## Making firmware changes

1. Work inside `firmware/xiaozhi-esp32` on the `bmo` branch (or a topic branch merged into it).
2. Push to `eridanilabs/xiaozhi-esp32`.
3. In this repo, commit the updated submodule pointer in the same PR as any related bridge or docs changes.

Keep changes small and isolated (new files, a board config, `CONFIG_BMO_*` Kconfig options) so upstream
syncs stay easy.

## Building and flashing

Install the toolchain and set up serial access first ([docs/dev-setup.md](../docs/dev-setup.md)). Then
run from the repo root:

```bash
firmware/scripts/build.sh               # BMO build: en-US, "Hi ESP" wake word, OTA URL -> bridge on this host
BRIDGE_HOST=10.0.0.28 firmware/scripts/build.sh   # bridge on another host (also BRIDGE_PORT, or OTA_URL)
STOCK=1 firmware/scripts/build.sh       # unmodified upstream config (public xiaozhi cloud)
firmware/scripts/flash.sh               # PORT=/dev/ttyACM0 by default
firmware/scripts/flash.sh --monitor     # flash, then open idf.py monitor (Ctrl+] to exit)
. scripts/idf-env.sh && python firmware/scripts/bootlog.py --seconds 20   # reset and save a boot log
```

- `build.sh` wraps xiaozhi's `scripts/build.py`. That script sets the target, picks the board, and applies
  the board's `config.json` sdkconfig options (`CONFIG_USE_DEVICE_AEC=y`). Override with the `BOARD`,
  `VARIANT` and `LANGUAGE` env vars, or pass extra `build.py` args such as `--wake-word disabled`. The first
  build takes about 3–4 minutes.
- By default `build.sh` produces the **BMO build**: the board config plus
  [`sdkconfig.bmo.defaults`](sdkconfig.bmo.defaults) plus
  `CONFIG_OTA_URL="http://<BRIDGE_HOST>:<BRIDGE_PORT>/bmo/ota/"`. `BRIDGE_HOST` defaults to this machine's
  LAN IPv4 and `BRIDGE_PORT` to 8000. At boot the device asks that URL for its WebSocket config, so the
  bridge must be reachable from the device's Wi-Fi network (a guest network that isolates clients won't
  work). `build.py` only reads board configs from `main/boards/<board>/`, so `build.sh` writes a temporary
  `config.bmo.json` there, builds with `-c config.bmo.json`, and deletes it on exit. The submodule stays
  clean, with no changes to upstream's build script. Changing the URL means rebuilding and reflashing.
  A URL saved in the device's Wi-Fi portal (advanced settings) overrides the built-in one, so leave it empty.
- The BMO build also sets `CONFIG_BMO_FACE=y`. The board then uses `BmoDisplay`
  (`main/display/bmo/` in the fork): a mint screen with the BMO face instead of the stock emoji, keeping
  the status bar, with its own subtitle band. The design is in [docs/face-design.md](../docs/face-design.md). Turn it off
  with `idf.py menuconfig` (Xiaozhi Assistant → "BMO face") or by removing the line from the overlay.
- To check the face without the board, render it on this machine with the firmware's own LVGL and face
  code (needs one firmware build first, for `managed_components/`):

  ```bash
  . scripts/idf-env.sh   # for cmake
  cmake -S firmware/tools/face-preview -B /tmp/face-preview && cmake --build /tmp/face-preview -j
  /tmp/face-preview/face-preview /tmp/face            # every state, plus sheet.png
  /tmp/face-preview/face-preview /tmp/face neutral    # or just the ones named
  /tmp/face-preview/face-preview /tmp/face --status "Running command" thinking   # with the chip
  /tmp/face-preview/face-preview /tmp/face --alert Error sad error   # with the red alert chip
  /tmp/face-preview/face-preview /tmp/face --subtitle "Here's what I found." speaking+talk   # the band
  /tmp/face-preview/face-preview /tmp/face --transcript "What's in the README?" listening  # dimmed
  /tmp/face-preview/face-preview /tmp/face --setup --subtitle "Connect to BMO-1A2B" neutral  # Wi-Fi setup
  /tmp/face-preview/face-preview --motion /tmp/face thinking 60 7   # motion: 60 s, random seed 7
  /tmp/face-preview/face-preview --motion /tmp/face heard 5        # the heard nod over thinking
  /tmp/face-preview/face-preview --motion /tmp/face thinking:happy 3   # a change of state at 600 ms
  /tmp/face-preview/face-preview --motion /tmp/face thinking+talk 5    # lip-sync over thinking
  /tmp/face-preview/face-preview /tmp/face neutral+talk sad+talk       # talking faces, mouth open
  ```

  It writes `<state>.png` (480 × 480) for each preset in `main/display/bmo/bmo_face.cc` and a 4 × 4
  contact sheet. Compare them with the mockups in [docs/face/](../docs/face/). `--status` adds the
  status chip (in Montserrat 30, standing in for the board's Noto Sans 30), `--alert` the red one.
  `--subtitle` fills the subtitle band, `--transcript` too but dimmed (the user's words), and
  `--setup` draws the Wi-Fi setup and activation layout: a smaller face over a tall band.
  `--motion` runs a state's motion (`bmo_motion.cc`: blinks, glances and bob for `neutral`, dart and
  dots for `thinking`, mic level bars for `listening`, the "?" for `questioning`, a shake for
  `error`) on the device's 33 ms frame timer. `listening` gets a made-up mic level (quiet, then
  syllables from 0.4 to 2.4 s); `heard` plays the nod at 300 ms over `thinking`; `starting` wakes up;
  `<from>:<to>` changes state at 600 ms and adds `transition.png`; `<state>+talk` is that state's
  talking face (the device speaking), its mouth following a made-up playback level (two sentences,
  0.3–1.9 s and 2.3–3.9 s). It writes
  `<state>.csv` (lid, look, offset, dots, level, the "?", the mouth's `open` and the playback level
  per frame, and whether it was redrawn)
  and filmstrips of the first 1.4 s and of the first blink and glance (`start.png`, `blink.png`,
  `glance.png`). It prints the counts and the share of frames redrawn
  (about 16 % for `neutral`, all of them for `thinking`).
- Output goes to `firmware/xiaozhi-esp32/build/`. The full flash image is `build/merged-binary.bin`
  (written at offset 0x0).
- `bootlog.py` resets the board through the USB-Serial-JTAG port, captures its serial output, and saves it
  to `firmware/logs/` (gitignored).

### Back up and restore the factory firmware

Back up the original flash once, before the first flash:

```bash
. scripts/idf-env.sh
esptool.py --port /dev/ttyACM0 -b 921600 read_flash 0 ALL factory-backup.bin     # 16MB, about 90 s
esptool.py --port /dev/ttyACM0 -b 921600 write_flash 0 factory-backup.bin        # restore
```

Keep the backup outside the repo. It may contain device-specific data.

### Stock firmware boot (verified)

Stock xiaozhi v2.6.0 (fork `bmo` at 71add18), built with ESP-IDF v6.1.1, en-US. Boot log summary:

| Subsystem | Result |
|---|---|
| PSRAM | 8MB octal PSRAM at 80MHz; 16MB flash (QIO) |
| PMIC | AXP2101 initialised |
| Display | ST7701 RGB panel and LVGL started; backlight at 100 |
| Touch | GT911 detected (ID `911`, config v79) |
| Audio | ES8311 (playback) and ES7210 (4 mic channels, TDM) in duplex. Output codec runs at 24kHz, and 16kHz prompts are resampled. Device-side AEC build. |
| Assets | 2.9MB assets partition loaded; wake-word models loaded (`wn9_hiesp`) |
| Network | No Wi-Fi saved, so it starts the setup hotspot `Xiaozhi-<MAC>` at `http://192.168.4.1` and plays the setup prompt |

Expected harmless warnings: `Emoji not found` for some icons, `st7701_rgb ... overwritten by external
initialization sequence`, and the I2S RX master-to-slave switch for full duplex.

### Wi-Fi setup and connecting to the bridge (verified, #18)

1. Start the bridge (`cd bridge && npm run dev`), then flash the BMO build.
2. With no saved Wi-Fi, the device starts hotspot `Xiaozhi-<MAC>`. Join it, open `http://192.168.4.1`,
   and pick a **2.4 GHz** network on the same LAN as the bridge.
3. The device reboots, joins Wi-Fi and `POST`s to the bridge's `/bmo/ota/`. The bridge logs
   `ota: device checked in`, and the device logs `Current is the latest version` and `Activation done`
   with no binding code, then goes idle ("Hi, ESP").
4. It then connects to `ws://<bridge>:8000/bmo/v1/` (protocol version 1).

To forget the saved Wi-Fi and start over, erase the NVS partition. This also resets the device's
client UUID and volume:

```bash
. scripts/idf-env.sh && esptool.py --chip esp32s3 -p /dev/ttyACM0 erase_region 0x9000 0x4000
```

## Syncing with upstream

```bash
cd firmware/xiaozhi-esp32
git remote add upstream https://github.com/78/xiaozhi-esp32.git   # once
git fetch upstream
git checkout main && git merge --ff-only upstream/main && git push origin main
git checkout bmo && git merge main      # resolve conflicts, build, flash, smoke test
git push origin bmo
```

You can also update the fork's `main` with GitHub's **Sync fork** button. Then merge `main` into `bmo`
as shown above.

Note: xiaozhi requires ESP-IDF v6.0.1 or newer. We use the `release/v6.1` branch. See
[docs/dev-setup.md](../docs/dev-setup.md).

## License

xiaozhi-esp32 is MIT-licensed, Copyright (c) 2025 Shenzhen Xinzhi Future Technology Co., Ltd. Its
[LICENSE](https://github.com/eridanilabs/xiaozhi-esp32/blob/bmo/LICENSE) stays in the fork and must not be
removed or changed. Our changes in the fork are also MIT. See this repo's [LICENSE](../LICENSE).
