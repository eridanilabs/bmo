# Speech services

The bridge runs speech-to-text (STT) and text-to-speech (TTS) as separate local HTTP services. Audio
stays on your machine, and either service can be swapped out (cloud providers are tracked in #67).

| Service | Engine | Default URL | Bridge setting |
| --- | --- | --- | --- |
| STT | [whisper.cpp](https://github.com/ggml-org/whisper.cpp) `whisper-server` | `http://127.0.0.1:8080` | `STT_URL` |
| TTS | Piper (#28) | `http://127.0.0.1:5000` | `TTS_URL` |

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
