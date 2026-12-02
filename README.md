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

- [docs/hardware-and-references.md](docs/hardware-and-references.md): the board, its pinout, and the
  xiaozhi-esp32 open-source project we plan to build on.
- [docs/protocol-mapping.md](docs/protocol-mapping.md): how the device↔server protocol maps to Copilot
  events and BMO face states.
- [docs/plan.md](docs/plan.md): overall architecture, implementation phases, and open questions.
- [docs/roadmap.md](docs/roadmap.md): concrete decisions, milestones, and the ordered GitHub issue breakdown
  ([issues](https://github.com/eridanilabs/bmo/issues), [milestones](https://github.com/eridanilabs/bmo/milestones),
  [project board](https://github.com/orgs/eridanilabs/projects/10)).

## Status

Planning complete. Work is tracked as GitHub issues (see [docs/roadmap.md](docs/roadmap.md)). No firmware or bridge code yet.

## License

[MIT](LICENSE). See [CONTRIBUTING.md](CONTRIBUTING.md) for how work is organized and contributed.

## Third-party notices and disclaimer

- **BMO** and **Adventure Time** are trademarks and copyrighted works of Cartoon Network / Warner Bros.
  Discovery. This is an unofficial, non-commercial fan project and is not affiliated with or endorsed by
  them. The face animations in this repo are original artwork *inspired by* the character. Do not commit
  official artwork, screenshots, sound effects, or voice clips/voice clones from the show.
- **xiaozhi-esp32** (https://github.com/78/xiaozhi-esp32) is MIT-licensed. This repo currently only
  references it. When firmware derived from it is added, its MIT license and copyright notice must be kept
  with that code.
- **GitHub Copilot**, **Waveshare**, and **Espressif/ESP32** are trademarks of their respective owners
  and are referenced only to describe compatibility.
