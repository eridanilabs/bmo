# Protocol mapping: device ⇄ bridge ⇄ Copilot ⇄ BMO face

The device runs (a fork of) xiaozhi-esp32 firmware and talks to our **bridge** on the host using the
xiaozhi WebSocket protocol (`docs/websocket.md` in that repo). The bridge translates between that
protocol and a GitHub Copilot SDK session.

```
ESP32 (xiaozhi fork + BMO face)  ⇄ WebSocket (Opus audio + JSON) ⇄  Node bridge on host
                                                                    ├─ Opus decode → speech-to-text (whisper.cpp)
                                                                    ├─ Copilot SDK session (streaming)
                                                                    └─ sentence chunker → text-to-speech (Piper) → Opus encode
```

## Connection setup

1. **Boot / config:** device `POST`s to its configured OTA URL (`CONFIG_OTA_URL`, or a saved `wifi.ota_url`).
   The bridge replies with JSON including:
   ```json
   { "websocket": { "url": "ws://<host>:<port>/bmo/v1/", "token": "<token>", "version": 1 },
     "server_time": { "timestamp": 0, "timezone_offset": 0 },
     "firmware": { "version": "<current>", "url": "" } }
   ```
   Omit `activation` so the device skips the cloud-binding flow. The device writes every `websocket.*`
   key to NVS, so always send `token` (empty when auth is off) and `version`. Echo the device's own
   `application.version` as `firmware.version` so it never sees an upgrade. The OTA request carries
   `Device-Id`/`Client-Id` but no `Authorization` header, so the token is handed out unauthenticated;
   the bridge's `ALLOWED_DEVICES` MAC allowlist limits this. Implemented in `bridge/src/ota.ts` (#17).
2. **WebSocket open:** device connects with headers `Authorization: Bearer <token>`, `Protocol-Version`,
   `Device-Id` (MAC), `Client-Id` (UUID).
3. **Hello:** device sends `{"type":"hello","transport":"websocket","audio_params":{"format":"opus","sample_rate":16000,"channels":1,"frame_duration":60}, ...}`.
   Bridge replies with `{"type":"hello","transport":"websocket","session_id":"…","audio_params":{"format":"opus","sample_rate":24000,"channels":1,"frame_duration":60}}`.
   Mic audio goes up at 16 kHz; TTS audio comes down at 24 kHz.

Binary frames carry Opus audio in both directions; text frames carry JSON.

### Listen modes

`listen start` carries a `mode` that decides who ends the user's turn (`Application::GetDefaultListeningMode`):

| Mode | When the device uses it | Who ends the utterance |
|---|---|---|
| `manual` | Push-to-talk (`HandleStartListeningEvent`) | Device sends `listen stop` on release |
| `auto` | Wake word or tap, firmware built without AEC | Bridge (server-side VAD, #85). The device never sends `stop` |
| `realtime` | Wake word or tap, device-side AEC on (our BMO build: `CONFIG_USE_DEVICE_AEC=y`) | Bridge (VAD, #85). The device keeps streaming the mic even while TTS plays, which allows barge-in |

`bridge/src/session.ts` (`DeviceSession`, #22) buffers uplink Opus per utterance. It hands the buffer
to the pipeline on `listen stop` or when the bridge calls `endUtterance()`.

The ESP32-S3-Touch-LCD-4B has no push-to-talk. Its only button (BOOT) calls `ToggleChatState`, which
listens in the default mode, so in practice BMO always uses `realtime`. Every turn is therefore
ended by the bridge's endpointer (`bridge/src/endpointer.ts`, #85). See
[audio.md](audio.md#end-of-speech-detection-85).

## Event mapping

| Trigger | Bridge action | BMO face |
|---|---|---|
| Device sends `{"type":"listen","state":"start"}` (touch / button / wake word) | Start buffering incoming Opus frames | **Listening**: eyes wide, mic-level pulse |
| Device sends `{"type":"listen","state":"detect","text":"<wake word>"}` | Note the wake event; optionally play a chirp | Brief **perk-up** |
| Device sends `listen` `stop`, or bridge-side VAD detects end of speech | Decode Opus → PCM → STT. Send `{"type":"stt","text":"…"}` | **"Heard you"**: quick happy nod, transcript shown as subtitle |
| Transcript sent to Copilot (`session.send`) | Send `{"type":"llm","emotion":"thinking"}` | **Thinking / working**: eyes dart side to side, "…" |
| Copilot starts a tool (`tool.execution_start`) or states its intent (`assistant.intent`) | Send `{"type":"llm","emotion":"thinking","status":"Finding files"}`: the runtime's `toolTitle`, trimmed to one short line (`status` is a BMO extension: the BMO firmware shows it in the status chip, stock firmware ignores it). Sentence breaks pending before it are spoken now | **Thinking / working** until Copilot writes more text, even while a preamble ("Let me check.") plays; status caption |
| Copilot streams assistant text deltas | Buffer into sentences. On the first sentence send `{"type":"tts","state":"start"}` | Switch to **Speaking** |
| Each completed sentence | Send `{"type":"tts","state":"sentence_start","text":"…"}`, then TTS → Opus binary frames. If the face is `thinking` and Copilot isn't working on a tool, send `{"type":"llm","emotion":"happy"}` | **Speaking**: mouth driven by playback amplitude, subtitle shows sentence |
| Copilot turn finished (idle event) and audio drained | Send `{"type":"tts","state":"stop"}`. No closing emotion: the firmware sets `neutral` itself on entering listening or idle | Return to **Idle** (blinking) or **Listening** if in continuous mode |
| Copilot permission request (run command, write file, …) | The permission policy (`PERMISSIONS_*`) allows it (reads), declines it (deny rules, unlisted kinds), or asks: speak "Can I run X? Say yes or no.", send `tts stop` to open the mic, map the next utterance's yes/no (or a timeout, a no) to the permission callback, then acknowledge ("Okay." / "Okay, I won't.") | **Questioning** face: `llm` emotion `confused` with status "Yes or no?" |
| Device sends `{"type":"abort"}` (tap while speaking; wake word, with `"reason":"wake_word_detected"`), or the user talks over the reply (bridge-side barge-in, realtime mode, `BARGE_IN=1`) | Cancel the in-flight Copilot turn (`session.abort()`), stop synthesis and send `{"type":"tts","state":"stop"}` if playback had started. After barge-in, what the user said becomes the next utterance | Back to **Listening** (idle in manual mode). The firmware stays in speaking until `tts stop` |
| Error (STT failed, Copilot error, disconnect) | Send `{"type":"alert","status":"…","message":"…","emotion":"sad"}` | **Sad** face, the status in a red chip, the message as text |

## Design notes

- **Mouth sync is computed on the device.** The firmware already decodes the TTS Opus stream to PCM.
  It computes an RMS envelope per frame and maps it to mouth openness, so no extra protocol messages
  are needed.
- **Emotions:** the firmware ships a fixed vocabulary of 21 emotion names (`noto_emoji` in
  xiaozhi-fonts: `neutral`, `happy`, `laughing`, `funny`, `sad`, `angry`, `crying`, `loving`,
  `embarrassed`, `surprised`, `shocked`, `thinking`, `winking`, `cool`, `relaxed`, `delicious`,
  `kissy`, `confident`, `sleepy`, `silly`, `confused`); any other name shows nothing. The bridge's
  `llm` and `alert` schemas only accept these (`EMOTIONS` in `bridge/src/protocol.ts`), and the BMO
  face maps each to one of its states (`confused` → questioning; see the Emotion mapping in
  [face-design.md](face-design.md)). The device's speaking state doesn't change the emotion, so
  the bridge switches from `thinking` to `happy` itself when BMO starts talking.
- **Spoken-friendly answers:** the Copilot session gets a system message asking for short, conversational
  replies, with code summarized rather than read aloud. The full text is still available on the host
  (logs or optional terminal mirror).
- **Device MCP tools:** device-side MCP tools (volume, brightness, …) arrive via `{"type":"mcp", ...}`
  JSON-RPC. The bridge can register them as Copilot SDK custom tools ("BMO, turn your volume down").
- **Latency:** sentence-level streaming TTS means playback starts before Copilot has finished the
  whole reply.
