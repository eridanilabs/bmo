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

## End-of-speech detection (#85)

In `auto` and `realtime` listen modes, the device streams the mic without ever sending
`listen stop`. BMO always uses `realtime` (see [listen modes](protocol-mapping.md#listen-modes)), so
the bridge has to decide when the user has finished talking. `bridge/src/audio/vad.ts` is a small
energy VAD over decoded 16 kHz frames (60 ms):

- **Level:** each frame's RMS in dBFS.
- **Noise floor:** the quietest frame of the last 3 s (minimum statistics). Speech has gaps between
  syllables and words, so the floor tracks the background even while someone talks. The first
  frame seeds it, capped at -50 dBFS, so speech at the moment listening starts still registers.
- **Voiced:** level ≥ `VAD_MIN_DB` (-55) and ≥ floor + `VAD_MARGIN_DB` (12).
- **Start:** 180 ms of consecutive voiced frames.
- **End:** 800 ms of unvoiced frames (with 60 ms frames, the endpoint lands 0.8–0.86 s after the
  user stops), or 30 s of speech.
- **No speech:** reported once after 10 s with nothing said.

`bridge/src/endpointer.ts` applies the VAD to a `DeviceSession`. Until speech starts, it keeps only
the last 300 ms plus the onset in the utterance buffer. This keeps leading silence out of STT and
stops realtime mode's endless stream from hitting the 60 s cap. It calls `endUtterance()` at the
endpoint.

Tests (`bridge/test/vad.test.ts`) use synthetic speech: a 140 Hz voice with harmonics, a 4 Hz
syllable envelope and word gaps. It is mixed with noise from -75 to -40 dBFS and speech from -48
to -22 dBFS, and run through real Opus frames from the fake device. They check:

- endpointing within 1 s;
- no end of speech during word gaps;
- no false starts on silence or steady noise;
- the realtime buffer stays bounded.

**Known limitation:** a sudden, lasting rise in background noise (a fan switching on) looks like
speech until it has been the floor for a whole window. That gives one false utterance of about
3–4 s, which STT should return as empty text. If the board's mic level (#77) or real rooms make
this unreliable, the next step is Silero VAD via onnxruntime-node behind the same `VadEvent`
interface. Record real sessions with `RECORD_DIR` to tune the thresholds.

## Barge-in (#41)

The user can interrupt BMO three ways. All of them cancel the Copilot turn (`session.abort()`), stop
synthesis and send `tts stop` if playback had started. The firmware stays in its speaking state
until it gets `tts stop`, then goes back to listening (idle in manual mode).

- **Tap the screen** while BMO talks: the device sends `abort`. A tap while it is still listening
  (the bridge transcribing or thinking) closes the audio channel instead, which also cancels the turn.
- **Wake word** while BMO talks or listens: `abort` with `"reason":"wake_word_detected"`, then a new
  `listen start`.
- **Talk over the reply** (bridge-side, opt-in with `BARGE_IN=1`). Only in realtime mode, where the
  device's echo cancellation (AEC) keeps the mic streaming while it speaks.

While a reply plays, `Endpointer` runs a second, stricter VAD over the uplink:
`BARGE_IN_MARGIN_DB` (18) over the noise floor for `BARGE_IN_START_MS` (400 ms). The main VAD's
12 dB would count what AEC leaves of BMO's own voice as speech. When the stricter VAD fires, the
bridge aborts the turn. The main VAD then carries on already in speech, with the buffered pre-roll
and onset, so what the user said becomes the next utterance.

Barge-in is off by default until it has been tuned against the board's real echo. After every reply
in realtime mode the bridge logs what the mic heard (whether or not barge-in is on):

```
endpointer: mic during reply  {ms, maxDb, noiseFloorDb, longestVoicedMs, bargeIn}
```

`longestVoicedMs` is the longest run of frames over the barge-in threshold. If BMO talking alone keeps
it well under `BARGE_IN_START_MS`, and talking over BMO goes over it, barge-in is safe to turn on.
Otherwise, raise `BARGE_IN_MARGIN_DB`.

## Licensing

libopus is BSD-3-Clause, Copyright 2001-2011 Xiph.Org, Skype Limited, Octasic, Jean-Marc Valin,
Timothy B. Terriberry, CSIRO, Gregory Maxwell, Mark Borgerding and Erik de Castro Lopo. `@evan/opus`
bundles libopus binaries. We don't vendor or redistribute them; npm installs them as a dependency. See
the [libopus license](https://opus-codec.org/license/).
