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
