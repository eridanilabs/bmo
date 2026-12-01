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
firmware/scripts/build.sh               # waveshare/esp32-s3-touch-lcd-4b, en-US, "Hi ESP" wake word
firmware/scripts/flash.sh               # PORT=/dev/ttyACM0 by default
firmware/scripts/flash.sh --monitor     # flash, then open idf.py monitor (Ctrl+] to exit)
. scripts/idf-env.sh && python firmware/scripts/bootlog.py --seconds 20   # reset and save a boot log
```

- `build.sh` wraps xiaozhi's `scripts/build.py`. That script sets the target, picks the board, and applies
  the board's `config.json` sdkconfig options (`CONFIG_USE_DEVICE_AEC=y`). Override with the `BOARD`,
  `VARIANT` and `LANGUAGE` env vars, or pass extra `build.py` args such as `--wake-word disabled`. The first
  build takes about 3–4 minutes.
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
