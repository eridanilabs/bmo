# Roadmap: concrete plan to a working prototype

This turns [plan.md](plan.md) into concrete, ordered work. Every item below is filed as a GitHub issue
in `eridanilabs/bmo` and linked with **sub-issues** (epic → story → task) and **blocked-by**
dependencies. The [work breakdown](#work-breakdown-github-issues) table at the end lists issue numbers in
development-loop order.

## Technical decisions (v1)

| Area | Decision | Why |
|---|---|---|
| Firmware base | Fork `78/xiaozhi-esp32` → `eridanilabs/xiaozhi-esp32`. Include it as a git submodule at `firmware/xiaozhi-esp32`, with our changes on a `bmo` branch | Keeps MIT license and history intact, and makes upstream merges easy |
| Firmware SDK | ESP-IDF `release/v6.1` (xiaozhi requires ≥ v6.0.1; 5.x unsupported) | Upstream requirement |
| Board target | `waveshare/esp32-s3-touch-lcd-4b`, device AEC enabled | Exact match for our hardware |
| Bridge runtime | Node.js 22 (via mise), TypeScript (ESM), `tsx` for dev, `vitest` for tests | Copilot SDK requires Node ^20.19 or ≥ 22.12 |
| Bridge transport | xiaozhi WebSocket protocol (`ws` library) + HTTP OTA/config endpoint | Unmodified firmware networking can talk to us |
| Audio codec | Opus, 60 ms frames; mic up at 16 kHz, TTS down at 24 kHz. Library chosen by spike: `@discordjs/opus` (native) vs `opusscript` (WASM) | Matches firmware defaults |
| Speech-to-text | Local `whisper.cpp` `whisper-server` (HTTP), English model (`base.en` → `small.en` if accuracy needs it) | Private, free, no cloud dependency |
| Text-to-speech | Local Piper with an English voice, resampled to 24 kHz | Fast on CPU, decent quality |
| Copilot | `@github/copilot-sdk`. One session per device, `streaming: true`, voice-style `systemMessage` (append), configurable `workingDirectory`, custom `onPermissionRequest` | Official SDK; supports streaming, abort, and permission hooks |
| BMO face | A new `BmoDisplay` (LVGL vector shapes) in the fork, selected by a Kconfig option. Mouth driven by the RMS of the decoded playback audio | Original artwork; no image assets needed; no protocol changes |
| Character IP | Original "inspired by" art only. No official artwork, sounds, voice clips, or voice cloning | See README disclaimer |

## Milestones

| Milestone | Exit criteria |
|---|---|
| **M0 · Foundations** | License, repo hygiene, and toolchain config in place |
| **M1 · Hardware bring-up** | Stock xiaozhi firmware built from our fork runs on the board; display, touch, mics, and speaker verified |
| **M2 · Audio loopback** | Device connects to *our* bridge (OTA + WebSocket); what you say is played back to you |
| **M3 · Talk to Copilot** | Ask Copilot a question by voice and hear a spoken answer (stock face). Abort and spoken permission approvals work |
| **M4 · BMO prototype** | BMO face shows idle / listening / heard / thinking / speaking (lip-synced) / questioning / error. Bridge runs as a service. Acceptance demo passes |
| **Backlog · Post-prototype** | Wake word "Hey BMO", device MCP tools for Copilot, repo switching, cloud speech providers, etc. |

## Epics

1. **Project foundations**: license, contributing/dev-loop conventions, templates, toolchain config.
2. **Firmware bring-up**: fork + submodule, ESP-IDF, build/flash, hardware smoke test, point device at bridge.
3. **Bridge foundation**: Node/TS scaffold, CI, OTA endpoint, WebSocket protocol, Opus, fake-device tooling, loopback.
4. **Speech pipeline**: whisper.cpp STT, Piper TTS, text normalization + sentence chunking, turn pipeline.
5. **Copilot integration**: SDK spike, Copilot "brain", event→face-state mapping, abort, voice permissions.
6. **BMO face**: design spec, `BmoDisplay`, face renderer, state animations, lip-sync mouth, subtitles, touch.
7. **Prototype integration**: service install, latency tuning, getting-started guide, acceptance demo.
8. **Post-prototype backlog**: future enhancements (not part of the prototype loop).

```mermaid
flowchart LR
  E1[Foundations] --> E2[Firmware bring-up]
  E1 --> E3[Bridge foundation]
  E2 --> E3L[Loopback M2]
  E3 --> E3L
  E3 --> E4[Speech pipeline]
  E3L --> E4
  E3 --> E5[Copilot integration]
  E4 --> E5
  E2 --> E6[BMO face]
  E5 --> E6T[Touch abort]
  E6 --> E7[Prototype M4]
  E5 --> E7
  E7 --> E8[Backlog]
```

## Labels

| Label | Meaning |
|---|---|
| `type:epic` / `type:story` / `type:task` / `type:spike` | Hierarchy level / research spike (GitHub issue type is also set: Feature for epic/story, Task for task) |
| `area:infra` `area:firmware` `area:bridge` `area:speech` `area:copilot` `area:face` `area:docs` | Component |
| `priority:P0` / `P1` / `P2` | P0 = required for prototype, P1 = prototype polish, P2 = post-prototype |
| `needs-human` | Needs physical interaction with the device or an owner decision. The dev loop pauses for the owner |

## Project board

Work is tracked in the org project **[BMO prototype](https://github.com/orgs/eridanilabs/projects/10)** (linked to this repo).

| Field | Values / meaning |
|---|---|
| Status | `Todo` (not started, may be blocked) → `Ready` (all blockers closed) → `In Progress` → `In Review` (PR open) → `Done`; `Waiting on human` when the owner is needed |
| Loop order | Sequence number for the development loop (leaf issues only, 1–48) |
| Kind | Epic / Story / Task |
| Priority | P0 / P1 / P2 (mirrors `priority:*` labels) |
| Needs human | Yes / No (mirrors `needs-human` label) |

Views: **Dev loop** (open leaf issues sorted by Loop order), **Board** (by Status), **By milestone**, **Epics**
(with sub-issue progress), **Needs human**, **All items**.

## Development loop (proposed)

1. Pick the lowest **Loop order** item in the *Dev loop* view whose blockers are all closed (Status `Ready`).
2. Set Status `In Progress`. Branch `issue-<n>-<slug>`. Implement with tests where applicable. Update docs touched by the change.
3. Open a PR with `Closes #<n>` and set Status `In Review`. CI must be green. Squash-merge (closing the issue moves it to `Done`).
4. For `needs-human` issues, set Status `Waiting on human` and hand off to the owner with exact steps. Resume when they confirm.
5. Move newly unblocked issues to `Ready`. When all children of a story or epic are closed, close the parent too.

## Work breakdown (GitHub issues)

<!-- WBS:START -->
**Epics**

- #1 Epic: Project foundations
- #2 Epic: Firmware bring-up
- #3 Epic: Bridge foundation
- #4 Epic: Speech pipeline
- #5 Epic: Copilot integration
- #6 Epic: BMO face
- #7 Epic: Prototype integration
- #8 Epic: Post-prototype backlog

**Container stories** (closed when their tasks close)

- #19 WebSocket server implementing the xiaozhi protocol (parent #3)
- #31 Turn pipeline: listen → STT → brain → TTS → device (parent #4)
- #36 CopilotBrain: session manager with streaming to speech (parent #5)
- #42 Spoken permission approvals (parent #5)
- #48 Face renderer with idle animation (parent #6)
- #51 State animations (parent #6)
- #55 Lip-sync: mouth driven by playback amplitude (parent #6)

**Leaf issues in development-loop order** (🧑 = `needs-human`)

| # | Issue | Title | Kind | Parent | Milestone | Blocked by |
|---|---|---|---|---|---|---|
| 1 | #9 🧑 | Repo hygiene: LICENSE, contributing guide, templates, ignore files | story | #1 | M0 · Foundations | — |
| 2 | #10 | Toolchain config with mise (Node 22, Python) | story | #1 | M0 · Foundations | — |
| 3 | #11 | Fork xiaozhi-esp32 and add it as a submodule at firmware/xiaozhi-esp32 | story | #2 | M1 · Hardware bring-up | #9 |
| 4 | #12 | Install ESP-IDF release/v6.1 toolchain and serial access | story | #2 | M1 · Hardware bring-up | — |
| 5 | #13 | Build and flash stock firmware for esp32-s3-touch-lcd-4b | story | #2 | M1 · Hardware bring-up | #11, #12 |
| 6 | #14 🧑 | Hardware smoke test: display, touch, mics, speaker | story | #2 | M1 · Hardware bring-up | #13 |
| 7 | #15 | Scaffold bridge/ (Node + TypeScript, config, logging, tests) | story | #3 | M2 · Audio loopback | #10 |
| 8 | #16 | CI: GitHub Actions for bridge lint, typecheck and tests | story | #3 | M2 · Audio loopback | #15 |
| 9 | #17 | OTA/config HTTP endpoint | story | #3 | M2 · Audio loopback | #15 |
| 10 | #18 | Firmware config overlay pointing the device at the bridge | story | #2 | M2 · Audio loopback | #13, #17 |
| 11 | #20 | Protocol types and message validation | task | #19 | M2 · Audio loopback | #15 |
| 12 | #21 | WebSocket server with token auth and hello handshake | task | #19 | M2 · Audio loopback | #20 |
| 13 | #22 | Device session and message router | task | #19 | M2 · Audio loopback | #21 |
| 14 | #23 | Opus codec module (spike + implementation) | story | #3 | M2 · Audio loopback | #15 |
| 15 | #24 | Fake-device CLI and session recorder for hardware-free testing | story | #3 | M2 · Audio loopback | #22, #23 |
| 15.5 | #85 | Server-side VAD / end-of-speech detection for auto and realtime listen modes | task | #31 | M2 · Audio loopback | #22, #23 |
| 16 | #25 🧑 | Audio loopback on real hardware (M2 exit) | story | #3 | M2 · Audio loopback | #18, #22, #23, #85 |
| 17 | #26 | Set up whisper.cpp server for local speech-to-text | story | #4 | M3 · Talk to Copilot | #10 |
| 18 | #27 | STT adapter in the bridge | story | #4 | M3 · Talk to Copilot | #26, #15 |
| 19 | #28 | Set up Piper for local text-to-speech | story | #4 | M3 · Talk to Copilot | #10 |
| 20 | #29 | TTS adapter in the bridge | story | #4 | M3 · Talk to Copilot | #28, #23 |
| 21 | #30 | Speech text normalizer and streaming sentence chunker | story | #4 | M3 · Talk to Copilot | #15 |
| 22 | #32 | Turn state machine (idle/listening/transcribing/thinking/speaking) | task | #31 | M3 · Talk to Copilot | #22 |
| 23 | #33 | TTS playback queue with real-time pacing | task | #31 | M3 · Talk to Copilot | #32, #29 |
| 24 | #34 | Echo brain and end-to-end wiring | task | #31 | M3 · Talk to Copilot | #33, #27, #30, #25, #85 |
| 25 | #35 | Spike: Copilot SDK in the bridge | story | #5 | M3 · Talk to Copilot | #15 |
| 26 | #37 | Copilot session lifecycle per device | task | #36 | M3 · Talk to Copilot | #35 |
| 27 | #38 | Voice-oriented system message | task | #36 | M3 · Talk to Copilot | #37 |
| 28 | #39 | Stream assistant deltas into the chunker and turn pipeline | task | #36 | M3 · Talk to Copilot | #37, #34 |
| 29 | #40 | Map Copilot events to device state and face emotions | story | #5 | M3 · Talk to Copilot | #39 |
| 30 | #41 | Abort / barge-in handling | story | #5 | M3 · Talk to Copilot | #40 |
| 31 | #43 | Permission policy configuration | task | #42 | M3 · Talk to Copilot | #37 |
| 32 | #44 | Spoken confirmation flow (questioning face, yes/no) | task | #42 | M3 · Talk to Copilot | #43, #40 |
| 33 | #45 🧑 | M3 verification: talk to Copilot on the real device | story | #5 | M3 · Talk to Copilot | #41, #44 |
| 34 | #46 | BMO face design spec | story | #6 | M4 · BMO prototype | #11 |
| 35 | #47 | BmoDisplay class and Kconfig switch in the firmware fork | story | #6 | M4 · BMO prototype | #46, #13 |
| 36 | #49 | Static face geometry (background, eyes, mouth) | task | #48 | M4 · BMO prototype | #47 |
| 37 | #50 | Idle blink and subtle motion | task | #48 | M4 · BMO prototype | #49 |
| 38 | #52 | Listening and "heard you" animations | task | #51 | M4 · BMO prototype | #50 |
| 39 | #53 | Thinking / working animation | task | #51 | M4 · BMO prototype | #50 |
| 40 | #54 | Questioning, sad/confused and error faces | task | #51 | M4 · BMO prototype | #50 |
| 41 | #56 | Playback RMS tap in the audio service | task | #55 | M4 · BMO prototype | #47 |
| 42 | #57 | Mouth animation from audio level | task | #55 | M4 · BMO prototype | #56, #49 |
| 43 | #58 | Subtitles styled for BMO | story | #6 | M4 · BMO prototype | #49 |
| 44 | #59 | Touch: tap to talk and tap to interrupt | story | #6 | M4 · BMO prototype | #47, #41 |
| 45 | #60 | Run the bridge as a systemd user service | story | #7 | M4 · BMO prototype | #40 |
| 46 | #61 | Latency instrumentation and tuning | story | #7 | M4 · BMO prototype | #40 |
| 46.5 | #77 🧑 | Tune mic input gain and playback level | task | #7 | M4 · BMO prototype | #25 |
| 47 | #62 | Getting-started guide | story | #7 | M4 · BMO prototype | #45, #59 |
| 48 | #63 🧑 | Prototype acceptance demo (M4 exit) | story | #7 | M4 · BMO prototype | #45, #52, #53, #54, #57, #58, #59, #60, #62 |
| backlog | #64 | Custom "Hey BMO" wake word | story | #8 | Backlog · Post-prototype | #63 |
| backlog | #65 | Expose device MCP tools (volume, brightness, …) to Copilot | story | #8 | Backlog · Post-prototype | #63 |
| backlog | #66 | Switch working repository / session by voice | story | #8 | Backlog · Post-prototype | #63 |
| backlog | #67 | Optional cloud STT/TTS providers | story | #8 | Backlog · Post-prototype | #63 |
| backlog | #68 | Original BMO-style character voice | story | #8 | Backlog · Post-prototype | #63 |
| backlog | #69 | On-screen pages for long text / code snippets | story | #8 | Backlog · Post-prototype | #63 |
| backlog | #70 | Untethered use: battery and Wi-Fi provisioning UX | story | #8 | Backlog · Post-prototype | #63 |
<!-- WBS:END -->
