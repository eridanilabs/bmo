# Turn latency

How long BMO takes to start answering, where that time goes, and what can be tuned (#61).

## Target

The delay that matters is the one the user hears: from when they **stop talking** to when BMO
**starts speaking**. The bridge logs it as `heardToAudioMs`.

| | Target | Measured (see below) |
| --- | --- | --- |
| Typical spoken answer, warm session | ≤ 3 s, aiming for ~2.5 s | median **2.6 s**, 2.3–3.1 s |
| Answer that needs a tool first | the face shows *working* within ~1.5 s | thinking face after STT (~1.4 s); speech after the preamble or the tool |

Requests that need tools (reading files, running commands) are allowed to take longer. Those turns
still show the thinking face and a status caption while Copilot works, and start speaking as soon
as Copilot writes its first sentence ([protocol-mapping.md](protocol-mapping.md#event-mapping)).

## Where the time goes

Every turn ends with one `turn: latency` log line (at `info`). Its times are milliseconds from the
moment the bridge decided the utterance had ended:

| Field | Meaning |
| --- | --- |
| `endpointMs` | How long the endpointer waited in silence before deciding the user had finished (`VAD_SILENCE_MS`; 0 for push-to-talk or the max length) |
| `transcriptMs` | STT returned (Opus decode plus whisper.cpp) |
| `firstDeltaMs` | Copilot's first text |
| `firstSentenceMs` | The first speakable sentence (or clause) was handed to TTS |
| `firstAudioMs` | That sentence started playing: synthesis plus the playback start delay |
| `questionMs` | BMO asked a yes/no permission question (later marks include the user's answer) |
| `brainDoneMs` | Copilot finished its reply |
| `endMs` | The turn ended |
| `heardToAudioMs` | `endpointMs + firstAudioMs`, the delay the user perceives |
| `outcome` | `done`, `no_speech`, `error` or `cancelled` |

Read them from a running bridge with:

```sh
journalctl --user -u bmo-bridge -o cat | jq -c 'select(.msg == "turn: latency")'   # as a service
npm run dev | jq -c 'select(.msg == "turn: latency")'                              # in a terminal
```

### Measured

Measured on the dev host (i5-10500T, CPU only), all services warm:
- whisper `base.en` for STT;
- Piper `kristin-medium` for TTS;
- Copilot `claude-sonnet-5.5`.

Four spoken prompts were sent through the fake device in realtime mode, so they went through the
same Opus and endpointer path as the board:
- a joke;
- "what is 12 times 8";
- "how many files are in this folder", which needs a tool;
- "explain the main endpoint", which gives a long first sentence.

The fixed costs are the same in every turn:

| Stage | Time | Notes |
| --- | --- | --- |
| End-of-speech wait | 800 ms | `VAD_SILENCE_MS` |
| STT | 620–660 ms | Whisper encodes 30 s windows, so this barely depends on how long you spoke |
| Copilot to first text | 0.7–1.0 s after STT | 1.7 s once, when Copilot used a tool first |
| First text to first sentence | 10–220 ms | Copilot sends its text in bursts |
| First sentence to first audio | 100–530 ms | 100 ms start delay plus ~3.4 ms of Piper per 60 ms of speech |

The perceived delay over each round of tuning (median, range):

| Round | Turns | `heardToAudioMs` |
| --- | --- | --- |
| Instrumentation only | 6 | 2.9 s, 2.4–3.6 s |
| End the text when Copilot starts a tool call | 8 | 2.7 s, 2.2–3.1 s |
| Also split a long first sentence at a clause | 9 | **2.6 s**, 2.3–3.1 s |

## What was tuned

- **End the text when a tool call starts.** Copilot streams its preamble ("Let me count the
  files.") and then the tool call's arguments. The `assistant.message` event that marks the end of
  the preamble only arrives once those arguments have finished streaming. The bridge now also
  ends the text on the first `assistant.tool_call_delta`, so the preamble is spoken while the tool
  call is still being written (`src/copilot/brain.ts`). The gap from first text to first
  sentence used to reach 0.6–0.8 s; afterwards it stayed under 0.45 s.
- **Split a long first sentence.** Piper synthesizes a whole sentence before it can be played,
  and a 150-character opening sentence (~9 s of speech) took ~0.5 s to synthesize. The
  `SentenceChunker` now splits a first sentence over 80 characters (`firstMaxChars`) at its last
  clause break (`, `, `; `, `: ` or a dash, outside inline code and links), so BMO starts with "When the bridge speaks a reply,"
  and synthesizes the rest while that clause plays. Only the first sentence of a reply is split,
  so the rest of the reply keeps its natural phrasing.

## Knobs

| Setting | Default | Effect |
| --- | --- | --- |
| `VAD_SILENCE_MS` | 800 | The biggest fixed cost. Lower it (e.g. 600) for a snappier BMO, at the risk of cutting people off mid-pause |
| Whisper model (`scripts/whisper-server.sh --model`) | `base.en` | `small.en` is ~2 s slower per turn ([speech.md](speech.md#model-choice-and-latency)); `tiny.en` is faster but less accurate |
| `COPILOT_MODEL` | Copilot's default | Time to first text depends on the model ([copilot-sdk-notes.md](copilot-sdk-notes.md#latency)) |
| `firstMaxChars` (`SentenceChunker`) | 80 | How long a first sentence can be before it's split |
| `startDelayMs` (playback) | 100 | Lead time between `tts start` and the first audio frame, for the device to switch to speaking |

What's left is mostly STT plus Copilot's time to first text, about 1.5 s together. Ideas for later,
not done:
- **Streaming STT.** Transcribe while the user is still speaking, so the transcript is ready when
  the endpointer fires. This needs a streaming recognizer instead of whisper-server.
- **Shorter silence when the sentence sounds finished.** Use a shorter `VAD_SILENCE_MS` after a
  falling pitch or a finished question.
- **An instant acknowledgement.** Play a short sound or "Hmm" as soon as the endpointer fires,
  while STT and Copilot run.
