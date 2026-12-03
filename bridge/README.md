# bmo-bridge

Host service that the device talks to. It will serve the xiaozhi OTA/config endpoint and the WebSocket
protocol, run speech-to-text and text-to-speech, and drive GitHub Copilot via the Copilot SDK. See
[docs/protocol-mapping.md](../docs/protocol-mapping.md) and [docs/roadmap.md](../docs/roadmap.md).

Current state: config, logging and the HTTP endpoints below; WebSocket, speech and Copilot are next.

## Endpoints

| Method and path            | Purpose                                                                 |
| -------------------------- | ----------------------------------------------------------------------- |
| `GET /healthz`             | Liveness: `{"status":"ok","version":"..."}`                             |
| `POST` or `GET /bmo/ota/`  | Boot-time config check the firmware makes (point `CONFIG_OTA_URL` here) |
| `GET /bmo/v1/` (WebSocket) | Device session: JSON control messages and Opus audio frames             |

The OTA reply tells the device where our WebSocket is and never offers a firmware update:

```json
{
  "websocket": {
    "url": "ws://<PUBLIC_HOST>:<PORT>/bmo/v1/",
    "token": "<DEVICE_TOKEN or empty>",
    "version": 1
  },
  "server_time": { "timestamp": 1796212684416, "timezone_offset": 0 },
  "firmware": { "version": "<the device's own version>", "url": "" }
}
```

- There is no `activation` section, so the device skips cloud binding.
- `token` and `version` are always sent because the device stores these keys and would otherwise keep
  stale values.
- Requests need valid `Device-Id` (MAC) and `Client-Id` (UUID) headers (400 otherwise). With
  `ALLOWED_DEVICES` set, other devices get 403.

Try it:

```sh
curl -s -X POST http://localhost:8000/bmo/ota/ \
  -H 'Device-Id: 28:84:85:a2:4d:68' -H 'Client-Id: 4f1c2b3a-1d2e-4f5a-8b6c-7d8e9f0a1b2c' \
  -H 'Content-Type: application/json' -d '{"application":{"version":"2.6.0"}}'
```

### WebSocket handshake

The upgrade is rejected before any WebSocket traffic when:

- `Device-Id` or `Client-Id` is invalid (400).
- The device isn't in `ALLOWED_DEVICES` (403).
- `DEVICE_TOKEN` is set and `Authorization: Bearer <token>` doesn't match (401).
- `Protocol-Version` is anything other than `1` (400).

The device must send its `hello` first, within 10 s. The bridge replies with a `session_id` and
24 kHz, 60 ms Opus downlink `audio_params`. A device that reconnects replaces its previous connection.

### WebSocket messages

`src/protocol.ts` defines zod schemas for every JSON message on the device WebSocket, taken from the
firmware source:

- Device to bridge: `hello`, `listen`, `abort` and `mcp`.
- Bridge to device: `hello`, `stt`, `llm`, `tts`, `mcp`, `alert`, `system` and `custom`.

Incoming frames go through `readDeviceMessage`. Unknown message types are logged at info and
ignored. Malformed or invalid frames are logged at warn and dropped. Neither closes the connection.
Outgoing frames go through `serializeServerMessage`, which throws if a message wouldn't be valid for
the device.

### Device sessions

After the handshake, each connection gets a `DeviceSession` (`src/session.ts`). It:

- routes `listen`, `abort` and `mcp` messages to handlers;
- buffers uplink Opus frames between `listen start` and the end of the utterance (at most 60 s);
- passes each frame to an `onAudioFrame` hook for streaming consumers such as VAD.

The device only sends `listen stop` in manual (push-to-talk) mode. In `auto` and `realtime` modes the
bridge ends the utterance itself by calling `endUtterance()` (see
[listen modes](../docs/protocol-mapping.md#listen-modes)). Audio received while not listening is
dropped. Each utterance becomes a conversation turn (see [Conversation turns](#conversation-turns)).

### Conversation turns

`src/turn-state.ts` tracks each device's conversation state: `idle` → `listening` → `transcribing` →
`thinking` → `speaking` (with a detour through `confirming` while BMO waits for a yes or no, see
[Permissions](#permissions)), then back to `listening` (auto/realtime mode) or `idle` (manual mode), the
same place the firmware goes after `tts stop`. Errors and the device's `abort` end the turn the same
way. Events that don't fit the current state, such as a late transcript from an aborted turn, are
logged and ignored. `listen_start` is accepted in any state. Each utterance starts a new turn number
so async work can check that its turn is still current. The machine has no side effects; the turn
pipeline reacts to its transitions.

`src/turn.ts` (`turnHandlers`) is that pipeline, one state machine per device session:

1. The utterance is decoded and transcribed. The transcript goes to the device as
   `{"type":"stt","text":…}`, which the firmware shows as the user's line. Empty transcripts are
   dropped and BMO keeps listening.
2. The device gets `{"type":"llm","emotion":"thinking"}` and the text goes to the brain
   (`src/brain.ts`), which streams a Markdown reply, with status updates (e.g. Copilot started a
   tool) in between.
3. Each delta goes through the `SentenceChunker` into a `SpeechQueue`, so BMO starts speaking after
   the first sentence while the brain is still writing.

The face follows the reply: a status sends `thinking` again with a short caption,
`{"type":"llm","emotion":"thinking","status":"Finding files"}`, and the face stays `thinking` until
the brain writes more text, so a preamble like "Let me run the tests." is spoken with the busy
face. Otherwise a sentence starting to play switches it to `happy`. The firmware returns to
`neutral` by itself when the reply ends. Emotion names are limited to the firmware's set
(`EMOTIONS` in `src/protocol.ts`). See [docs/protocol-mapping.md](../docs/protocol-mapping.md#event-mapping).

In auto/realtime mode the endpointer is paused from the end of the utterance until the reply has
played, so BMO doesn't hear itself. While the reply plays it only listens for the user talking over
it (barge-in, `BARGE_IN=1`, see below). The device's `abort` (a tap or the wake word), barge-in, a new
`listen start` or the connection closing cancels STT, the brain (Copilot's `session.abort()`) and
playback. Playback that had started ends with `tts stop`, which puts the device back to listening. If a stage fails, the device shows an
`alert` with a sad face ("Speech-to-text isn't available", "I couldn't come up with an answer",
"Text-to-speech isn't available") and the turn ends. The bridge warns at startup if `STT_URL` or
`TTS_URL` isn't reachable.

The brain is `CopilotBrain` (`src/copilot/brain.ts`) unless `BRAIN=echo` selects `EchoBrain`, which
says back what it heard ("You said: …") and needs no Copilot setup. `CopilotBrain` sends the
transcript to the device's Copilot session and streams the reply:

- Each assistant message ends with a paragraph break as soon as it's complete, so a preamble like
  "Let me run the tests." is spoken while Copilot runs them, not held back until the summary.
- The device's `abort` (or a new utterance) aborts Copilot's work, and the next prompt waits for
  that reply to settle first.
- Only the main agent is spoken; sub-agents' messages (e.g. an explore agent's notes) are skipped.
- Each tool Copilot starts becomes a status with the runtime's title for it ("Finding files",
  "Running command"; `src/copilot/tool-status.ts`), as does an `assistant.intent`. Bookkeeping
  tools like `report_intent` are skipped.
- A Copilot error fails the turn (sad alert). So does a failed send or the runtime going away
  (`client.ping()` every 5 s during a reply), which also drop the cached session so the next turn
  reconnects and restarts the runtime.
- Permission requests go through a configurable policy (`src/copilot/permission-policy.ts`), see
  [Permissions](#permissions).

Try it with the speech servers running (and the [Copilot setup](#copilot-sessions)):

```sh
npm run dev                                                                      # then press BOOT and speak
npm run fake-device -- --wav test/fixtures/jfk-5s.wav --mode realtime --out reply.wav  # or without the board
```

Each turn ends with a `turn: latency` log line timing every stage from the end of the utterance,
plus `heardToAudioMs`, the delay the user hears between finishing speaking and BMO starting to
answer (`src/turn-timer.ts`). See [docs/latency.md](../docs/latency.md) for the targets, the
measurements and what to tune.

`test/turn.test.ts` covers the pipeline with stub services, and runs one real turn through
whisper-server and Piper when both are up.

### Permissions

Each Copilot permission request has a `kind` (`shell`, `write`, `read`, `url`, `mcp`, `memory`,
`custom-tool`, `hook`, `workflow`, `extension-*`). `PermissionPolicy` decides in this order:

1. **Deny** if a `PERMISSIONS_DENY` rule matches, or the kind is in neither `PERMISSIONS_ALLOW` nor
   `PERMISSIONS_ASK`.
2. **Ask** if organisation policy says a human must decide (`managedApprovalRequired`). This is
   never auto-approved.
3. **Allow** if the kind is in `PERMISSIONS_ALLOW` (default `read`); otherwise **ask** (default
   `shell,write,url`).

Deny rules are `kind` (the whole kind) or `kind:glob`, where `*` is any text and `?` one character.
The glob must match the whole subject:

- `shell`: the command line or any one command in it, e.g. `rm -rf build` in
  `cd /w && rm -rf build`.
- `write`, `read`: the path as given or resolved (so a symlink doesn't get around a rule).
- `url`: the URL.
- `mcp`: `server/tool`.
- `custom-tool`, `hook`: the tool name.

Other kinds have nothing to match, so they only take bare rules (`memory`), and a pattern for them
is a config error.

The defaults are `shell:sudo *,shell:rm -rf *,shell:git push*`. They are a convenience, not a
sandbox: a determined command can get around a glob, and asking is what keeps you in control.

The policy only sees requests the Copilot runtime makes. Like the Copilot CLI, the runtime runs
shell commands it can tell are read-only (e.g. `git status`, `ls`) without asking, so these work
even though `shell` is in the ask list.

`src/copilot/permissions.ts` turns the decision into the SDK's answer. Denied requests are rejected
with feedback telling Copilot not to retry and to tell the user what it wanted to do.

Requests that need a yes are asked out loud (`questionFor`): "Can I run npm test? Say yes or no.",
"Can I change app.ts?", "Can I open example.com?". Long or compound commands are described by
Copilot's stated intention instead of read out. The turn pipeline:

1. speaks whatever reply text came before the question, then the question, and ends playback with
   `tts stop`, which opens the device's mic (auto/realtime mode; in manual mode, press to answer);
2. shows the `confused` face with the caption "Yes or no?" (state `confirming`);
3. transcribes the next utterance and reads it with `parseYesNo` (`src/speech/yes-no.ts`): "no",
   "not", any "n't" ("I'd rather you didn't"), "wait", "cancel" and the like win over any yes, so "okay, but I wouldn't" is a no. "Yes",
   "yeah", "sure", "go ahead", "do it" and the like are a yes. Anything else is unclear;
4. says "Okay." and lets Copilot go ahead on a yes. A no ("Okay, I won't."), an unclear answer ("I
   didn't catch a yes, so I won't.") or no answer within `CONFIRM_TIMEOUT_MS` ("I didn't hear an
   answer, so I won't.") declines it. The timer restarts while you are still talking.

A spoken yes or no is reported to the runtime as a human response
(`createAttributedPermissionResult`), and a policy decision as the host's. An abort while BMO waits
cancels the request along with the turn.

### End-of-speech detection

`src/endpointer.ts` (`Endpointer`) ends utterances in `auto` and `realtime` modes. It decodes each
uplink frame and runs an energy VAD (`src/audio/vad.ts`):

- Speech starts after `VAD_START_MS` of voiced frames.
- It ends after `VAD_SILENCE_MS` of silence, or at `VAD_MAX_SPEECH_MS`.
- While waiting for speech, the session buffer is trimmed to the last `VAD_PREROLL_MS` (plus the
  onset), so silence never reaches STT or fills the buffer.
- After `VAD_NO_SPEECH_MS` with no speech, `onNoSpeech` fires.
- `pause()` and `resume()` discard the uplink while a turn is busy.
- Barge-in: while a reply plays in realtime mode, the turn pipeline passes `pause(onBargeIn)`. A
  stricter VAD (`BARGE_IN_MARGIN_DB`, `BARGE_IN_START_MS`) watches the mic. With `BARGE_IN=1`, the
  user talking over BMO aborts the turn, like the device's `abort`, and their speech becomes the next
  utterance. Mic levels heard during each reply are logged (`endpointer: mic during reply`) for
  tuning. See [docs/audio.md](../docs/audio.md#barge-in-41).

Manual mode is left to the device's `listen stop`. See
[docs/audio.md](../docs/audio.md#end-of-speech-detection-85) for the algorithm and tuning.

### Speech-to-text

`src/speech/stt.ts` defines a `SpeechToText` interface and `WhisperServerStt`, a client for
whisper.cpp's `whisper-server` (start it with `scripts/whisper-server.sh`; see
[docs/speech.md](../docs/speech.md)). It sends the utterance as a 16 kHz WAV to `STT_URL/inference`
and returns cleaned text: trimmed, with non-speech tags like `[BLANK_AUDIO]` or `(music)` removed, and
`""` when nothing was said. Audio under 250 ms isn't sent. Failures and timeouts (`STT_TIMEOUT_MS`)
throw `SttError`; the caller's abort signal cancels the request.

`test/stt.test.ts` also runs against a real whisper-server when one is listening on `STT_TEST_URL` (default `http://127.0.0.1:8080`), and skips
those tests otherwise.

### Text-to-speech

`src/speech/tts.ts` defines a `TextToSpeech` interface and `PiperHttpTts`, a client for Piper's HTTP
server (start it with `scripts/piper-server.sh`; see [docs/speech.md](../docs/speech.md)). It posts one
sentence to `TTS_URL/synthesize` (with `TTS_VOICE` if set) and returns the WAV's PCM, 22.05 kHz for
the bundled voices. Text with no letters or digits returns empty audio without a request, because
Piper fails on it. Failures and timeouts (`TTS_TIMEOUT_MS`) throw `TtsError`; the caller's abort
signal cancels the request. `speechToOpus()` / `synthesizeOpus()` resample to 24 kHz and encode 60 ms
Opus packets ready for `playOpus()`. `test/tts.test.ts` also runs against a real Piper server on
`TTS_TEST_URL` (default `http://127.0.0.1:5000`), and checks the round trip through whisper-server
when that is up too.

`src/speech/chunker.ts` turns streamed Markdown chat output into speakable sentences. Push each
delta into a `SentenceChunker` and it returns the sentences that delta completed, so speech can start
after the first sentence. It handles abbreviations ("e.g.", "Dr.", initials), decimals and ellipses.
Headings, list items, table rows and paragraphs each end a sentence. Fenced code blocks become one
short spoken line ("I'll skip reading out the code."), and run-on prose is split at a comma after
200 characters. A reply's first sentence is split at a clause break once it's over 80 characters
(`firstMaxChars`), so BMO starts speaking sooner ([docs/latency.md](../docs/latency.md)). `normalizeForSpeech()` strips emphasis, backticks, HTML and emoji, keeps link text,
reads bare URLs as "a link to <host>", shortens long paths to the file name and expands a few
abbreviations.

### Audio

`src/audio/` contains the Opus encoder and decoder (`@evan/opus`), a linear resampler and WAV helpers.
See [docs/audio.md](../docs/audio.md) for the formats and why this Opus library was chosen.
`OPUS_FORCE_WASM=1` forces the WASM build of libopus instead of the native one.

### Playback and loopback

`src/playback.ts` streams Opus to the device the way the firmware expects: `tts start` (plus
`sentence_start` with the text to show), a short delay so the device has entered its speaking state
(audio arriving earlier is dropped), frames paced to real time with a few frames of prebuffer (the
device queues at most 20 and drops the rest), then `tts stop` once the last frame has played. An
abort, a closed session or a failing source still ends with `tts stop`. The source can mix in
sentence marks; each one's `sentence_start` is sent when the audio before it has played, so the text on
screen follows the speech.

`src/speech-queue.ts` speaks a reply as it streams in. `SpeechQueue.push()` queues a sentence,
synthesis runs up to two sentences ahead, and every sentence plays in order inside one
`tts start` … `tts stop`. `end()` resolves once everything has played. `flush()` (for the device's
`abort`) cancels synthesis and sends `tts stop` immediately; the device then plays at most the few
frames it already has buffered. If synthesis fails, the device gets `tts stop` and `onError` fires
straight away, so the turn can stop the brain instead of finding out at `end()`. With Piper on the dev machine the first audio goes out about 125 ms
after the first sentence is pushed, 100 ms of which is the firmware's start delay.

`LOOPBACK=1` plays every utterance straight back to the device, which tests the whole audio path
(mic → end-of-speech detection → Opus → speaker) without STT or TTS. Listening pauses during
playback so the bridge doesn't hear its own echo, and the device's `abort` stops playback.

```sh
LOOPBACK=1 npm run dev                                                 # then press BOOT and speak
npm run fake-device -- --wav hello.wav --mode realtime --out echo.wav  # or without the board
```

### Fake device

`src/fake-device.ts` speaks the same OTA and WebSocket dialogue as the firmware, so the bridge can be
tested without the board. `FakeDevice` is used by the integration tests (`test/fake-device.test.ts`).
The CLI wraps it:

```sh
arecord -f S16_LE -r 16000 -c 1 -d 4 hello.wav    # or any 16-bit PCM WAV
npm run fake-device -- --wav hello.wav             # bridge at http://127.0.0.1:8000
npm run fake-device -- --help                      # all options
```

It performs the OTA check, connects with the token from the reply, sends `listen start`, streams the
WAV as 60 ms Opus frames in real time (`--fast` to skip pacing), then sends `listen stop` (manual
mode) or streams `--tail` ms of silence (`--mode auto|realtime`, for server-side end-of-speech
detection). JSON messages from the bridge are printed to stdout, one per line. When the reply ends
(a `tts stop` that isn't a question), or after `--timeout` seconds, any reply audio is saved to
`reply.wav` (`--out`).

When BMO asks a yes-or-no question (see [Permissions](#permissions)), the fake device answers with
the next `--answer` WAV, the same way it sent the first one. With none left, it waits for BMO to give
up:

```sh
npm run fake-device -- --wav make-a-file.wav --answer yes.wav
```

The fake device uses `Device-Id` `02:b0:00:00:00:01`. Add it to `ALLOWED_DEVICES` if that is set,
or pass `--device-id`.

### Copilot sessions

`src/copilot/client.ts` starts the Copilot runtime bundled with `@github/copilot-sdk` and checks it's
signed in. It ignores an inherited `COPILOT_CLI_PATH`, and if sign-in fails it explains the
setup (token, OpenSSL 3; see [docs/copilot-sdk-notes.md](../docs/copilot-sdk-notes.md#setup)).

`CopilotSessions` (`src/copilot/sessions.ts`) keeps one Copilot session per device, with the ID
`bmo-<mac>`. The first turn resumes the device's session from an earlier run or creates it, so the
conversation survives WebSocket reconnects and bridge restarts. The runtime compacts long
conversations itself. `reset(deviceId)` deletes a broken session so the next turn starts fresh.
`close()` disconnects all sessions on shutdown and keeps their history.

Every session gets the voice instructions in [`prompts/voice.md`](prompts/voice.md) appended to
Copilot's system message (`loadVoicePrompt()` in `src/copilot/voice-prompt.ts`): short spoken
answers, nothing read out that only makes sense on screen, and a spoken preamble before tool work.
See [docs/voice-prompt.md](../docs/voice-prompt.md).

### Copilot SDK spike

`scripts/copilot-spike.ts` sends prompts to Copilot through `@github/copilot-sdk` and prints every
session event with its time since the prompt, to measure latency and check behaviour. The findings
and the setup it needs (OpenSSL 3, a token, no inherited `COPILOT_CLI_PATH`) are in
[docs/copilot-sdk-notes.md](../docs/copilot-sdk-notes.md).

```sh
export COPILOT_GITHUB_TOKEN=$(gh auth token)
npm run copilot-spike -- --no-mcp "Say hi in three words." "Now say bye."
npm run copilot-spike -- --abort-after 2000 --permissions reject "Create note.txt saying hi."
```

Each prompt is a billed Copilot request.

### Session recordings

Set `RECORD_DIR` to save each session's audio for debugging. When a session closes, the bridge writes
`<time>_<mac>_<session>_uplink.wav` (16 kHz, what the device sent) and `..._downlink.wav` (24 kHz,
what the bridge played) to that directory. Frames are concatenated, so pauses between utterances are
not kept. Recordings contain whatever the microphone heard: keep them local and delete them when
done.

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

To run it (with the speech servers) as a background service, see
[Run everything as services](../docs/dev-setup.md#run-everything-as-services).

| Script                            | What it does                                                                                      |
| --------------------------------- | ------------------------------------------------------------------------------------------------- |
| `npm run dev`                     | Run `src/main.ts` with tsx in watch mode, logs piped through pino-pretty                          |
| `npm run build`                   | Compile to `dist/`                                                                                |
| `npm start`                       | Run the compiled `dist/main.js`                                                                   |
| `npm run fake-device -- --wav f`  | Play a WAV to the bridge as the board would (see [Fake device](#fake-device))                     |
| `npm run copilot-spike -- "hi"`   | Talk to Copilot through the SDK and log every event (see [Copilot SDK spike](#copilot-sdk-spike)) |
| `npm test`                        | Run vitest once (`npm run test:watch` to watch)                                                   |
| `npm run typecheck`               | `tsc --noEmit` over src and tests                                                                 |
| `npm run lint`                    | ESLint (typescript-eslint strict, type-checked)                                                   |
| `npm run format` / `format:check` | Prettier                                                                                          |

## Configuration

Read from environment variables. On startup the bridge loads `.env` from the current directory if it
exists (or the file named by `ENV_FILE`). Invalid values make it exit with status 78 (`EX_CONFIG`) and a message.

| Variable               | Default                         | Meaning                                                                                                                                                               |
| ---------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                 | `8000`                          | HTTP (OTA) and WebSocket port                                                                                                                                         |
| `HOST`                 | `0.0.0.0`                       | Listen address                                                                                                                                                        |
| `PUBLIC_HOST`          | first LAN IPv4                  | Host/IP the device uses to reach the bridge                                                                                                                           |
| `DEVICE_TOKEN`         | unset                           | Shared secret the device must present (min 16 chars). Unset means no auth (a warning is logged)                                                                       |
| `ALLOWED_DEVICES`      | unset                           | Comma-separated MACs allowed to use the OTA endpoint (and later the WebSocket). Recommended, since OTA hands out the token unauthenticated                            |
| `BRAIN`                | `copilot`                       | `copilot` answers with GitHub Copilot; `echo` repeats the transcript back (no Copilot needed)                                                                         |
| `PERMISSIONS_ALLOW`    | `read`                          | Permission kinds Copilot may use without asking (see [Permissions](#permissions)). `none`: no kinds                                                                   |
| `PERMISSIONS_ASK`      | `shell,write,url`               | Kinds that need your yes. Other kinds are declined                                                                                                                    |
| `PERMISSIONS_DENY`     | see [Permissions](#permissions) | Comma-separated `kind` or `kind:glob` rules that are always declined. `none`: no rules                                                                                |
| `COPILOT_WORKDIR`      | current directory               | Directory Copilot works in                                                                                                                                            |
| `COPILOT_GITHUB_TOKEN` | unset                           | GitHub token for Copilot, e.g. `$(gh auth token)`. Falls back to `GH_TOKEN`, then `GITHUB_TOKEN`. Unset: the Copilot CLI's logged-in user, which needs an OS keychain |
| `COPILOT_MODEL`        | Copilot's default               | Copilot model ID, e.g. `claude-sonnet-5.5`                                                                                                                            |
| `STT_URL`              | `http://127.0.0.1:8080`         | whisper.cpp server (`scripts/whisper-server.sh`)                                                                                                                      |
| `STT_TIMEOUT_MS`       | `15000`                         | Speech-to-text timeout per utterance                                                                                                                                  |
| `TTS_URL`              | `http://127.0.0.1:5000`         | Piper server                                                                                                                                                          |
| `TTS_VOICE`            | unset                           | Piper voice name, e.g. `en_US-ljspeech-medium`. Unset: the voice `piper-server.sh` was started with                                                                   |
| `TTS_TIMEOUT_MS`       | `15000`                         | Text-to-speech timeout per sentence                                                                                                                                   |
| `VAD_MIN_DB`           | `-55`                           | Frames quieter than this (dBFS) are never speech                                                                                                                      |
| `VAD_MARGIN_DB`        | `12`                            | dB above the noise floor a frame must be to count as speech                                                                                                           |
| `VAD_START_MS`         | `180`                           | Voiced time before speech counts as started                                                                                                                           |
| `VAD_SILENCE_MS`       | `800`                           | Trailing silence that ends an utterance                                                                                                                               |
| `VAD_MAX_SPEECH_MS`    | `30000`                         | Longest utterance                                                                                                                                                     |
| `VAD_NO_SPEECH_MS`     | `10000`                         | Silence before "no speech" is reported                                                                                                                                |
| `VAD_PREROLL_MS`       | `300`                           | Audio kept from before speech started                                                                                                                                 |
| `BARGE_IN`             | `0`                             | `1`: the user talking over a reply stops it (realtime mode). See [Barge-in](../docs/audio.md#barge-in-41)                                                             |
| `BARGE_IN_MARGIN_DB`   | `18`                            | dB above the noise floor that counts as talking over BMO                                                                                                              |
| `BARGE_IN_START_MS`    | `400`                           | Time talking over BMO before the reply stops                                                                                                                          |
| `CONFIRM_TIMEOUT_MS`   | `10000`                         | How long BMO waits for a yes or no to a permission question before declining                                                                                          |
| `RECORD_DIR`           | unset                           | Directory to save each session's uplink and downlink audio to as WAV (see [Session recordings](#session-recordings))                                                  |
| `LOOPBACK`             | `0`                             | `1` plays each utterance back to the device (see [Playback and loopback](#playback-and-loopback))                                                                     |
| `LOG_LEVEL`            | `info`                          | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`                                                                                                        |

The tokens are masked in logs.
