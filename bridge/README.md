# bmo-bridge

Host service that the device talks to. It will serve the xiaozhi OTA/config endpoint and the WebSocket
protocol, run speech-to-text and text-to-speech, and drive GitHub Copilot via the Copilot SDK. See
[docs/protocol-mapping.md](../docs/protocol-mapping.md) and [docs/roadmap.md](../docs/roadmap.md).

Current state: scaffold only (config, logging, `GET /healthz`).

## Requirements

Node.js `>=22.12` (pinned via [mise](../docs/dev-setup.md)). Prefix commands with `mise exec --` if mise
isn't activated in your shell.

## Usage

```sh
cd bridge
npm ci
cp .env.example .env   # optional; edit as needed
npm run dev            # watch mode with pretty logs
curl http://localhost:8000/healthz
```

| Script                            | What it does                                                             |
| --------------------------------- | ------------------------------------------------------------------------ |
| `npm run dev`                     | Run `src/main.ts` with tsx in watch mode, logs piped through pino-pretty |
| `npm run build`                   | Compile to `dist/`                                                       |
| `npm start`                       | Run the compiled `dist/main.js`                                          |
| `npm test`                        | Run vitest once (`npm run test:watch` to watch)                          |
| `npm run typecheck`               | `tsc --noEmit` over src and tests                                        |
| `npm run lint`                    | ESLint (typescript-eslint strict, type-checked)                          |
| `npm run format` / `format:check` | Prettier                                                                 |

## Configuration

Read from environment variables. On startup the bridge loads `.env` from the current directory if it
exists (or the file named by `ENV_FILE`). Invalid values make it exit with status 1 and a message.

| Variable          | Default                 | Meaning                                                                                         |
| ----------------- | ----------------------- | ----------------------------------------------------------------------------------------------- |
| `PORT`            | `8000`                  | HTTP (OTA) and WebSocket port                                                                   |
| `HOST`            | `0.0.0.0`               | Listen address                                                                                  |
| `PUBLIC_HOST`     | first LAN IPv4          | Host/IP the device uses to reach the bridge                                                     |
| `DEVICE_TOKEN`    | unset                   | Shared secret the device must present (min 16 chars). Unset means no auth (a warning is logged) |
| `COPILOT_WORKDIR` | current directory       | Directory Copilot works in                                                                      |
| `STT_URL`         | `http://127.0.0.1:8080` | whisper.cpp server                                                                              |
| `TTS_URL`         | `http://127.0.0.1:5000` | Piper server                                                                                    |
| `LOG_LEVEL`       | `info`                  | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`                                  |

The token is masked in logs.
