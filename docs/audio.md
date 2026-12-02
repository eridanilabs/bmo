# Audio formats and codec

## Formats on the wire

| Direction | Codec | Sample rate | Channels | Frame | Set by |
|---|---|---|---|---|---|
| Uplink (device mic → bridge) | Opus | 16 kHz | mono | 60 ms (960 samples) | Firmware, in its `hello` |
| Downlink (bridge TTS → device speaker) | Opus | 24 kHz | mono | 60 ms (1440 samples) | Bridge, in its `hello` (`DOWNLINK_AUDIO` in `bridge/src/device-socket.ts`) |

Protocol version 1 sends each Opus packet as one raw binary WebSocket frame with no header.

Inside the bridge, audio is 16-bit signed little-endian mono PCM (`Int16Array`):

- **STT:** whisper.cpp wants 16 kHz, so decoded uplink audio goes straight to STT with no resampling.
- **TTS:** Piper voices output 22.05 kHz (or 16 kHz). `resampleLinear` converts to 24 kHz, then
  `OpusEncoder.push()` cuts the audio into 60 ms packets. `flush()` pads the last packet with silence.

Modules are in `bridge/src/audio/`:

- `opus.ts`: `OpusDecoder` and `OpusEncoder`.
- `resample.ts`: linear resampler.
- `wav.ts`: 16-bit PCM WAV read/write, for STT/TTS HTTP adapters and debug captures.

## Decision: Opus library (#23)

**Chosen: [`@evan/opus`](https://github.com/evanwashere/opus) 1.0.3 (MIT), pinned exactly.**

It ships prebuilt native libopus for linux, macOS and Windows on x64 and arm64. Other platforms fall back
to a bundled WASM build automatically; set `OPUS_FORCE_WASM=1` to force the fallback. CI runs the audio
tests on both backends.

Candidates, evaluated 2026-12 on Node 22 / x64 Linux (glibc 2.44). Times are per 60 ms frame.

| Library | Install | Encode 16k / 24k | Decode | Problems found |
|---|---|---|---|---|
| `@discordjs/opus` 0.11 (native) | ❌ No prebuilt binary for this glibc; building from source needs `g++`/`make`, which aren't on this host (and would also have to be on CI) | – | – | Install failure |
| `opusscript` 0.1.1 (WASM) | ✅ | 1.3 / 0.5 ms | 0.08 ms | **Breaks after about 160 live encoder/decoder instances.** WASM memory grows and older instances fail with "detached ArrayBuffer" |
| `@evan/opus` 1.0.3 (native) | ✅ | 0.55 / 0.24 ms | 0.04 ms | Returns views of a shared output buffer (we copy) |
| `@evan/opus` 1.0.3 (WASM fallback) | ✅ | 1.2 / 0.55 ms | 0.08 ms | Handles memory growth (2,000 instances OK). Decodes an empty packet as packet-loss concealment instead of erroring (we reject empty packets) |

Every option is more than 40× faster than real time, so speed wasn't the deciding factor. The deciding
factors were install without a toolchain (rules out `@discordjs/opus`) and correctness under many
sessions (rules out `opusscript`).

Both remaining packages are lightly maintained; `@evan/opus` was last published in 2024. The wrapper in
`opus.ts` is small, so switching libraries only means changing that one file.

## Licensing

libopus is BSD-3-Clause, Copyright 2001-2011 Xiph.Org, Skype Limited, Octasic, Jean-Marc Valin,
Timothy B. Terriberry, CSIRO, Gregory Maxwell, Mark Borgerding and Erik de Castro Lopo. `@evan/opus`
bundles libopus binaries. We don't vendor or redistribute them; npm installs them as a dependency. See
the [libopus license](https://opus-codec.org/license/).
