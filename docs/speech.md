# Speech services

The bridge runs speech-to-text (STT) and text-to-speech (TTS) as separate local HTTP services. Audio
stays on your machine, and either service can be swapped out (cloud providers are tracked in #67).

| Service | Engine | Default URL | Bridge setting |
| --- | --- | --- | --- |
| STT | [whisper.cpp](https://github.com/ggml-org/whisper.cpp) `whisper-server` | `http://127.0.0.1:8080` | `STT_URL` |
| TTS | [Piper](https://github.com/OHF-Voice/piper1-gpl) HTTP server | `http://127.0.0.1:5000` | `TTS_URL` |

Engines and models are installed under `$BMO_DATA_DIR` (default `~/.local/share/bmo`), never in the
repo.

## Speech-to-text: whisper.cpp

```sh
scripts/setup-whisper.sh           # whisper-server 1.9.6, the base.en model (148 MB) and Silero VAD (1 MB)
scripts/whisper-server.sh          # serves STT_URL=http://127.0.0.1:8080
```

`setup-whisper.sh` builds `whisper-server` from the pinned v1.9.6 source when `cmake` and a C++
compiler are available (Ubuntu: `sudo apt install build-essential cmake`, or put cmake on PATH with
`mise exec cmake@4 -- scripts/setup-whisper.sh`). Without them it falls back to upstream's prebuilt
Linux binaries (x64/arm64). On a machine without a compiler those binaries need the GCC OpenMP
runtime, so the script extracts `libgomp1` next to them with `apt-get download`, which needs no root.
`--source` or `--prebuilt` forces one path. On macOS, use `--source`. Downloads are checked against
pinned SHA-256 sums.

`whisper-server.sh` takes `--model`, `--host`, `--port` and `--no-vad`, and passes anything after `--`
to `whisper-server`. It uses up to 8 threads, English, no timestamps, and Silero VAD.

### Non-speech and the VAD

Whisper always tries to produce words. Without a VAD, 3 s of digital silence came back as `" you"`
and white noise as `" (water spraying)"`. `no_speech_prob` in `verbose_json` doesn't help: it was
0.01 for that silence and 0.84 for real speech. So `whisper-server.sh` enables whisper.cpp's built-in
Silero VAD (`ggml-silero-v6.2.0.bin`), which drops non-speech before decoding:

| Input (3 s unless noted) | No VAD | With VAD |
| --- | --- | --- |
| Digital silence | `you` | `""` in 13 ms |
| White noise | `(water spraying)` | `""` in 14 ms |
| 140 Hz hum / a single clap | not tested | `""` in 13 ms |
| 5 s speech | 0.61 s | 0.64 s, same text |
| 11 s speech at -37 and -47 dBFS RMS (the board's mic is about -40) | not tested | full, correct text |

The bridge's own end-of-speech detection ([audio.md](audio.md#end-of-speech-detection-85)) decides
*when* to send audio. This VAD is a second check that what was sent was speech. The STT adapter (#27)
still trims the result and drops bracketed tags like `[BLANK_AUDIO]` or `(music)`, in case a server
runs with `--no-vad`.

### HTTP API

```sh
curl 127.0.0.1:8080/inference -F file=@clip.wav -F response_format=json -F temperature=0.0
# {"text":" And so my fellow Americans ask not\n"}
```

The input is a 16 kHz mono 16-bit WAV, which is exactly what the bridge decodes from the device's
uplink, so there's no resampling ([audio.md](audio.md)). The text has a leading space and a trailing
newline; non-speech gives `{"text":""}`.

### Bridge adapter

`WhisperServerStt` (`bridge/src/speech/stt.ts`, #27) is the bridge's client; see
[bridge/README.md](../bridge/README.md#speech-to-text). Measured end to end with the fake device
(`npm run fake-device -- --wav test/fixtures/jfk-5s.wav`, so the audio goes through the device's Opus
encoding), base.en took 0.63-0.66 s and returned "And so my fellow America, ask not.". The Opus round
trip cost one word ending ("Americans"), a reminder that recognition quality also depends on the
device's mic level (#77).

### Model choice and latency

Measured with whisper.cpp 1.9.6 on an Intel i5-10500T (6 cores / 12 threads, AVX2, no GPU), 8
threads, warm server, VAD off. The figures are the median over 5 runs of HTTP round-trip time for a 5 s speech
clip (the first 5 s of whisper.cpp's `samples/jfk.wav`):

| Model | Size | Prebuilt | Source build | Output on the 11 s clip |
| --- | --- | --- | --- | --- |
| `base.en` (default) | 148 MB | **0.61 s** | **0.59 s** | `And so my fellow Americans ask not what your country can do for you, ask what you can do for your country.` |
| `small.en` | 488 MB | 2.34 s | 2.73 s | `And so, my fellow Americans, ask not what your country can do for you. Ask what you can do for your country.` |

`base.en` is the default. Short commands are where latency matters most, and its words were right;
`small.en` mostly adds punctuation and handles names and jargon better. To try it, run
`scripts/setup-whisper.sh --model small.en` and then `scripts/whisper-server.sh --model small.en`.
`tiny.en` is also available, for slow machines.

Whisper processes audio in 30 s windows, so latency depends much more on the model than on clip
length. The bridge's end-of-speech detection keeps utterances short and trims leading silence
([audio.md](audio.md#end-of-speech-detection-85)).

### Licensing

whisper.cpp is MIT (Copyright (c) 2023-2026 The ggml authors). The Whisper model weights are MIT
(OpenAI), converted to ggml format by the whisper.cpp project and downloaded from
[huggingface.co/ggerganov/whisper.cpp](https://huggingface.co/ggerganov/whisper.cpp). The Silero VAD
model is MIT (Silero Team), converted by ggml-org
([huggingface.co/ggml-org/whisper-vad](https://huggingface.co/ggml-org/whisper-vad)). None of these
are redistributed by this repo.

## Text-to-speech: Piper

```sh
scripts/setup-piper.sh             # piper-tts 1.8.0 in a venv + the en_US-kristin-medium voice (64 MB)
scripts/piper-server.sh            # serves TTS_URL=http://127.0.0.1:5000
```

`setup-piper.sh` creates a Python venv under `$BMO_DATA_DIR/piper` (from `$PYTHON`, the repo's mise
Python, or `python3`; it needs `venv`, which Ubuntu's system Python lacks without `python3-venv`),
installs `piper-tts[http]`, and downloads voices from a pinned
[rhasspy/piper-voices](https://huggingface.co/rhasspy/piper-voices) revision with SHA-256 checks.
`--voice` adds more voices. `piper-server.sh` takes `--voice`, `--host` and `--port`, and passes
anything after `--` to Piper (e.g. `-- --length-scale 0.9` for faster speech).

From the command line:

```sh
echo "Hello from BMO." | ~/.local/share/bmo/piper/venv/bin/python -m piper \
  -m ~/.local/share/bmo/piper/voices/en_US-kristin-medium.onnx -f hello.wav
```

### HTTP API

```sh
curl -X POST 127.0.0.1:5000/synthesize -H 'Content-Type: application/json' \
  -d '{"text":"Okay! I found three failing tests."}' -o reply.wav
```

The request is JSON: `text`, plus optional `voice` (any voice in the data dir), `length_scale`,
`noise_scale` and `noise_w_scale`. The response is a whole 22.05 kHz mono 16-bit WAV, labeled
`text/html` (a Flask quirk). Empty text returns HTTP 500. `GET /voices` lists the installed voices.
The bridge's client is `PiperHttpTts` (`bridge/src/speech/tts.ts`, #29; see
[bridge/README.md](../bridge/README.md#text-to-speech)). It skips text with nothing to pronounce
instead of triggering that 500, then resamples to the device's 24 kHz and encodes 60 ms Opus frames.
Replies are split into sentences as they stream in (`SentenceChunker`, #30) and synthesized one at a
time, so speech starts after the first sentence instead of the whole reply.

### Voice choice

BMO needs an original voice. **Do not clone or imitate the show's voice actor** (see the
[README](../README.md#third-party-notices-and-disclaimer)). We only offer Piper voices trained on
public-domain or CC0 recordings:

| Voice | Dataset (license) | Notes |
| --- | --- | --- |
| `en_US-kristin-medium` (default) | LibriVox audiobooks (public domain) | US English female, 22.05 kHz, output about -16 dBFS RMS |
| `en_US-ljspeech-medium` | LJ Speech (public domain) | US English female, 22.05 kHz, about 2 dB quieter |
| `en_US-kathleen-low` | Kathleen dataset (CC0) | US English female, 16 kHz, lowest quality, fastest |

Each voice's test sentence round-tripped through whisper `base.en` word for word. Nobody has judged
the voices by ear yet; pick by listening on the device (#45) and set it with `TTS_VOICE`. A higher, more playful BMO voice
(pitch shift and a faster `length_scale`) is left for the M4 face and personality work.

### Latency

Same machine as above (i5-10500T, CPU only, warm), for "Okay! I found three failing tests in the
bridge. Want me to fix them?" (4.6 s of audio). Medians of 5 runs:

| | `kristin-medium` | `ljspeech-medium` | `kathleen-low` |
| --- | --- | --- | --- |
| In-process, first audio chunk | **24 ms** | 24 ms | 18 ms |
| In-process, whole sentence | 128 ms | 150 ms | 105 ms |
| HTTP `/synthesize`, whole WAV | **136 ms** | not tested | not tested |
| HTTP, "On it!" | 24 ms | not tested | not tested |

That is about 35× faster than real time, so TTS adds little to a turn. With sentence-by-sentence
synthesis, the time to the first spoken word is mostly STT and Copilot. See
[latency.md](latency.md) for whole-turn measurements.

### Licensing (TTS)

`piper-tts` (Open Home Foundation's [piper1-gpl](https://github.com/OHF-Voice/piper1-gpl), the
successor to the archived MIT `rhasspy/piper`) is **GPL-3.0-or-later** and bundles espeak-ng
(GPL-3.0). The setup script installs it from PyPI into a separate venv, and the bridge only talks to
it over HTTP as a separate program. Nothing from Piper is copied into, linked with or redistributed
by this repo, so the MIT license of this repo is unaffected. If you ever bundle Piper with BMO (e.g.
a Docker image), that bundle has to meet the GPL's terms. The voice models are MIT
(rhasspy/piper-voices), and their training data licenses are in the table above.

