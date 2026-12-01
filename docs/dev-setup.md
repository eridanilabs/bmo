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

## Firmware toolchain (ESP-IDF)

_Covered by the firmware bring-up work ([#12](https://github.com/eridanilabs/bmo/issues/12))._
