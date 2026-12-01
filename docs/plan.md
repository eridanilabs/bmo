# Plan

> The concrete, issue-level breakdown of this plan lives in [roadmap.md](roadmap.md).

## Feasibility summary

**Feasible.** Key findings:

- The ESP32-S3 **cannot run Copilot itself**. The Copilot SDK drives the Copilot CLI agent runtime,
  which needs a full OS (Node/Python/Go/.NET). Quality speech-to-text and text-to-speech are also beyond
  the MCU. So the device is a thin **mic + speaker + face** terminal, and a **bridge on the host**
  does STT → Copilot → TTS.
- The purchased board (Waveshare **ESP32-S3-Touch-LCD-4B**) has everything needed: dual mics with
  an ES7210 echo-cancellation reference, an ES8311 codec with a speaker header, a 480×480 touch display,
  8 MB PSRAM, and Wi-Fi. See [hardware-and-references.md](hardware-and-references.md).
- The open-source **xiaozhi-esp32** firmware (MIT) **already supports this exact board** and implements
  the voice-terminal side (wake word, AEC, VAD, Opus, WebSocket, emotion-driven UI). Reusing it removes
  most of the hard firmware work.
- Its WebSocket protocol is documented, so we can write our own server (the bridge) and plug Copilot in.
  See [protocol-mapping.md](protocol-mapping.md).

## Architecture

```
┌──────────── ESP32-S3 (xiaozhi fork) ─────────┐        ┌──────────── Host bridge (Node/TS via mise) ───────────┐
│ Mic (ES7210, I2S) → AEC/VAD → Opus ──────────┼──WS──▶│ OTA/config endpoint (points device at bridge)          │
│                                               │        │ Opus decode → STT (whisper.cpp / faster-whisper)       │
│ Speaker (ES8311) ◀── Opus decode ◀────────────┼◀─WS──│   ↓ transcript                                         │
│ BMO face (LVGL) ◀── emotion / tts / stt msgs ◀┼◀─WS──│ Copilot SDK session (streaming events, tools, perms)   │
│ Mouth = local RMS of playback audio           │        │   ↓ text deltas → sentence chunker → TTS (Piper) → Opus│
└───────────────────────────────────────────────┘        └────────────────────────────────────────────────────────┘
```

### Components

1. **Firmware (`firmware/`)**: fork of xiaozhi-esp32.
   - Point `CONFIG_OTA_URL` at the bridge.
   - Add a BMO display theme with LVGL vector shapes: teal body-color background, oval eyes, arc mouth.
   - States: idle (blink), listening, heard, thinking/working, speaking (amplitude-driven mouth),
     questioning, confused/error.
   - Tap screen = push-to-talk / interrupt.
2. **Bridge (`bridge/`)**: Node/TypeScript service on the host.
   - HTTP OTA/config endpoint + WebSocket server implementing the xiaozhi protocol.
   - Opus decode/encode.
   - Pluggable STT (local whisper.cpp first; cloud optional).
   - Copilot SDK session with a voice-oriented system message, streaming event handling, abort support,
     and a permission handler that can ask for spoken yes/no.
   - Sentence chunker + pluggable TTS (local Piper first; cloud optional).
   - Optional: expose device MCP tools to Copilot as custom tools.

## Phases

| # | Phase | Outcome |
|---|---|---|
| 1 | **Toolchain + stock firmware.** Install ESP-IDF, build xiaozhi for `waveshare/esp32-s3-touch-lcd-4b`, flash via `/dev/ttyACM0`. | Proves display, touch, mics, speaker work. |
| 2 | **Bridge skeleton.** OTA endpoint + WebSocket `hello` handshake + echo test (send mic audio straight back as TTS). | Device talks to our server; audio round-trip verified. |
| 3 | **STT → Copilot → TTS.** Wire whisper.cpp, Copilot SDK session, sentence chunking, Piper. Send `stt`/`llm`/`tts` messages. | End-to-end voice conversation with Copilot. |
| 4 | **BMO face.** Firmware fork with custom LVGL BMO theme, state machine, amplitude-driven mouth. | BMO emotes listening / heard / working / speaking. |
| 5 | **Polish.** Spoken permission approvals, barge-in/abort, short spoken summaries, device MCP tools, wake word, Wi-Fi provisioning UX, autostart bridge as a service. | Daily-usable desk companion. |

## Open questions / decisions

- **Speaker:** confirm whether one shipped with the board (8 Ω 2 W, MX1.25 2-pin).
- **STT/TTS:** local (private, free, needs CPU/GPU) vs cloud (faster, better voices, costs, data leaves machine).
  Default plan: local whisper.cpp + Piper.
- **Wake word:** "Hey BMO" requires a custom WakeNet model (Espressif's custom wake-word process).
  Use push-to-talk or a stock wake word until then.
- **Copilot working directory / scope:** which repo(s) should the voice session operate on, and how
  to switch between them by voice.
- **Permission policy:** what to auto-approve vs. require spoken confirmation for.
- **Transport:** Wi-Fi WebSocket is the target. USB serial is possible for a tethered prototype but would
  require more firmware changes than using xiaozhi's existing WebSocket path.

## Alternative considered

Writing custom firmware from scratch with ESP-IDF and Waveshare's demos gives full control, but would
re-implement the audio pipeline, AEC, Opus, and networking that xiaozhi-esp32 already provides for this
board. Not chosen for the first iteration.
