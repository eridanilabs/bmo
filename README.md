# BMO — a voice + face terminal for GitHub Copilot

Turn a Waveshare ESP32-S3 "Smart 86 Box" (ESP32-S3-Touch-LCD-4B) into a desk companion,
inspired by BMO from *Adventure Time*, that lets you talk to GitHub Copilot and hear it talk back.

## Goal

- **Voice in:** speak a request into the device's microphones.
- **Copilot does the work:** the request is sent to a Copilot agent session (via the Copilot SDK) running
  on a host computer, which can read and edit code, run commands, and so on.
- **Voice out:** Copilot's chat response is turned into speech and played on the device's speaker.
- **Expressive face:** the 480×480 screen shows a cartoon BMO-style face that reacts to what's happening:
  idle, listening, "heard you", working/thinking, and speaking (mouth animated in sync with the audio).

## How it fits together

```
ESP32-S3 device (firmware)                    Host computer (bridge)
┌──────────────────────────┐   WebSocket      ┌────────────────────────────────────────┐
│ mics → wake/VAD → Opus   ├─────────────────▶│ Opus → speech-to-text                  │
│ speaker ◀ Opus           │◀─────────────────┤ Copilot SDK session (streaming)        │
│ BMO face (LVGL)          │◀── state/emotion ┤ reply text → sentences → text-to-speech│
└──────────────────────────┘                  └────────────────────────────────────────┘
```

The microcontroller is a thin audio/display terminal. Speech recognition, Copilot, and speech synthesis
all run on the host.

## Documentation

- [docs/getting-started.md](docs/getting-started.md): **start here**, from a fresh clone to talking to
  Copilot through BMO.
- [docs/hardware-and-references.md](docs/hardware-and-references.md): the board, its pinout, and the
  xiaozhi-esp32 open-source project we plan to build on.
- [docs/protocol-mapping.md](docs/protocol-mapping.md): how the device↔server protocol maps to Copilot
  events and BMO face states.
- [firmware/README.md](firmware/README.md): the xiaozhi-esp32 fork submodule and how to sync it with upstream.
- [bridge/README.md](bridge/README.md): the host bridge service (Node/TypeScript), its scripts and configuration.
- [docs/audio.md](docs/audio.md): audio formats on the wire and the Opus library decision.
- [docs/speech.md](docs/speech.md): the local speech-to-text and text-to-speech services, setup and latency.
- [docs/latency.md](docs/latency.md): how long a turn takes end to end, where the time goes and what to tune.
- [docs/voice-prompt.md](docs/voice-prompt.md): the voice instructions given to Copilot and how they
  were evaluated.
- [docs/copilot-sdk-notes.md](docs/copilot-sdk-notes.md): Copilot SDK setup, session events, latency, abort
  and permission behaviour, from the SDK spike.
- [docs/face-design.md](docs/face-design.md): the BMO face: palette, geometry, states, emotion mapping
  and animation timings, with mockups.
- [docs/plan.md](docs/plan.md): overall architecture, implementation phases, and open questions.
- [docs/roadmap.md](docs/roadmap.md): concrete decisions, milestones, and the ordered GitHub issue breakdown
  ([issues](https://github.com/eridanilabs/bmo/issues), [milestones](https://github.com/eridanilabs/bmo/milestones),
  [project board](https://github.com/orgs/eridanilabs/projects/10)).

## Status

Prototype in progress, tracked as GitHub issues (see [docs/roadmap.md](docs/roadmap.md)). The host
side works end to end: speech-to-text, Copilot (with spoken permission questions), and
sentence-by-sentence text-to-speech, tested with the fake device. The board runs the xiaozhi-based
firmware, connects to the bridge and draws the BMO face. The face's animations and on-device tuning
(mic level, voice, barge-in) are still being worked on.

Clone with submodules: `git clone --recurse-submodules https://github.com/eridanilabs/bmo.git`.

## License

[MIT](LICENSE). See [CONTRIBUTING.md](CONTRIBUTING.md) for how work is organized and contributed.

## Third-party notices and disclaimer

- **BMO** and **Adventure Time** are trademarks and copyrighted works of Cartoon Network / Warner Bros.
  Discovery. This is an unofficial, non-commercial fan project and is not affiliated with or endorsed by
  them. The face animations in this repo are original artwork *inspired by* the character. Do not commit
  official artwork, screenshots, sound effects, or voice clips/voice clones from the show.
- **xiaozhi-esp32** (https://github.com/78/xiaozhi-esp32) is MIT-licensed, Copyright (c) 2025 Shenzhen
  Xinzhi Future Technology Co., Ltd. It is included as a git submodule at `firmware/xiaozhi-esp32`, pointing
  to our fork [eridanilabs/xiaozhi-esp32](https://github.com/eridanilabs/xiaozhi-esp32). Its LICENSE and
  copyright notice are kept in the fork. See [firmware/README.md](firmware/README.md).
- **libopus** (BSD-3-Clause, Xiph.Org Foundation and contributors) is used by the bridge through the
  [`@evan/opus`](https://github.com/evanwashere/opus) npm package (MIT). See [docs/audio.md](docs/audio.md#licensing).
- **whisper.cpp** (MIT, The ggml authors), the **Whisper** models (MIT, OpenAI) and **Silero VAD** (MIT)
  are downloaded by `scripts/setup-whisper.sh` for local speech-to-text and aren't redistributed here.
  See [docs/speech.md](docs/speech.md#licensing).
- **Piper** (`piper-tts`, GPL-3.0-or-later, Open Home Foundation) is installed by `scripts/setup-piper.sh`
  into its own venv and used as a separate HTTP server; it isn't redistributed or linked. Its voices
  are MIT, trained on public-domain/CC0 data. See [docs/speech.md](docs/speech.md#licensing-tts).
- **GitHub Copilot SDK** ([`@github/copilot-sdk`](https://github.com/github/copilot-sdk), MIT, GitHub) is an
  npm dependency of the bridge. It installs its Copilot runtime as a platform package; nothing from it
  is committed here. Using Copilot requires a GitHub account with a Copilot subscription.
- **GitHub Copilot**, **Waveshare**, and **Espressif/ESP32** are trademarks of their respective owners
  and are referenced only to describe compatibility.
