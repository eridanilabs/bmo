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

## Event mapping

| Trigger | Bridge action | BMO face |
|---|---|---|
| Device sends `{"type":"listen","state":"start"}` (touch / button / wake word) | Start buffering incoming Opus frames | **Listening**: eyes wide, mic-level pulse |
| Device sends `{"type":"listen","state":"detect","text":"<wake word>"}` | Note the wake event; optionally play a chirp | Brief **perk-up** |
| Device sends `listen` `stop`, or bridge-side VAD detects end of speech | Decode Opus → PCM → STT. Send `{"type":"stt","text":"…"}` | **"Heard you"**: quick happy nod, transcript shown as subtitle |
| Transcript sent to Copilot (`session.send`) | Send `{"type":"llm","emotion":"thinking"}` | **Thinking / working**: eyes dart side to side, "…" |
| Copilot tool-call start / progress events | Re-send `thinking` (optionally a short status string as subtitle) | Working animation continues; optional tool name caption |
| Copilot streams assistant text deltas | Buffer into sentences. On the first sentence send `{"type":"tts","state":"start"}` | Switch to **Speaking** |
| Each completed sentence | Send `{"type":"tts","state":"sentence_start","text":"…"}`, then TTS → Opus binary frames | **Speaking**: mouth driven by playback amplitude, subtitle shows sentence |
| Copilot turn finished (idle event) and audio drained | Send `{"type":"tts","state":"stop"}` (+ optional `llm` emotion like `happy`) | Return to **Idle** (blinking) or **Listening** if in continuous mode |
| Copilot permission request (run command, write file, …) | Speak "Should I run X?" and open a listen window; map "yes"/"no" to the permission callback | **Questioning** face (raised brow, "?") |
| Device sends `{"type":"abort"}` (tap screen / barge-in) | Cancel the in-flight Copilot turn, stop TTS stream | Back to **Listening** |
| Error (STT failed, Copilot error, disconnect) | Send `{"type":"alert","status":"…","message":"…","emotion":"sad"}` | **Confused / sad** face with short message |

## Design notes

- **Mouth sync is computed on the device.** The firmware already decodes the TTS Opus stream to PCM.
  It computes an RMS envelope per frame and maps it to mouth openness, so no extra protocol messages
  are needed.
- **Emotions:** the firmware ships a fixed vocabulary of emotion names (e.g. `neutral`, `happy`, `sad`,
  `thinking`, `surprised`, `confused`…). The bridge only sends names from that set, and our BMO theme
  supplies an animation for each.
- **Spoken-friendly answers:** the Copilot session gets a system message asking for short, conversational
  replies, with code summarized rather than read aloud. The full text is still available on the host
  (logs or optional terminal mirror).
- **Device MCP tools:** device-side MCP tools (volume, brightness, …) arrive via `{"type":"mcp", ...}`
  JSON-RPC. The bridge can register them as Copilot SDK custom tools ("BMO, turn your volume down").
- **Latency:** sentence-level streaming TTS means playback starts before Copilot has finished the
  whole reply.
