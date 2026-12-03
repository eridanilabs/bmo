# Copilot SDK notes

Findings from the SDK spike (#35), which the Copilot brain (#36–#40) builds on. The commands and numbers
below come from `bridge/scripts/copilot-spike.ts`. It was run on the dev machine (Ubuntu 26.10, x86-64,
wired network, Toronto) against `@github/copilot-sdk` 1.0.34, which bundles Copilot CLI runtime 1.0.112.

```sh
cd bridge
npx tsx scripts/copilot-spike.ts --models "What is two plus two?"     # list models, one prompt
npx tsx scripts/copilot-spike.ts --cwd /some/dir "How many files are here?" "Tell me a story."
npx tsx scripts/copilot-spike.ts --abort-after 2600 "Write a long story." "What did I just ask?"
npx tsx scripts/copilot-spike.ts --permissions reject "Create a file called note.txt."
npx tsx scripts/copilot-spike.ts --no-mcp --model claude-haiku-4.5 "Say hi."
```

Each prompt is a real Copilot request and is billed as one. The script prints every session event with
its time since the prompt was sent (`--verbose` adds every text and reasoning delta), each permission
request, and a summary line with the time to the first text delta.

## Setup

### Runtime and authentication

- **The SDK bundles its own CLI runtime.** It comes in the `@github/copilot-sdk-<platform>` optional
  dependency, so a separate Copilot CLI install isn't needed. `COPILOT_CLI_PATH` overrides it. The SDK
  checks the runtime's protocol version: SDK 1.0.34 accepts only protocol 3, and CLI 1.0.117 speaks 4.
  **A bridge started from inside a Copilot CLI terminal inherits `COPILOT_CLI_PATH`** pointing at that
  newer CLI and fails with "SDK protocol version mismatch". Unset it.
- **On Ubuntu 26.10 the runtime needs OpenSSL 3.** The distro ships OpenSSL 4
  (`libssl.so.4`). Without `libssl.so.3`, token validation fails with "native OpenSSL certificate
  parsing unavailable … install libssl.so.3". The SDK surfaces this only as "Not authenticated", and
  the real error is in `~/.copilot/logs/process-*.log`. Fix it with `sudo apt install libssl3t64`.
  Without sudo, extract the package and point `LD_LIBRARY_PATH` at it:
  `apt-get download libssl3t64 && dpkg-deb -x libssl3t64_*.deb /tmp/ssl3`, then run with
  `LD_LIBRARY_PATH=/tmp/ssl3/usr/lib/x86_64-linux-gnu`.
- **Headless Linux has no keychain**, so the CLI's stored `/login` isn't found ("Platform credential
  store initialization failed"). Pass a token as `new CopilotClient({ gitHubToken })` instead. The
  runtime does not read `GH_TOKEN` from the environment by itself. The `gh` CLI's OAuth token works:
  `GH_TOKEN=$(gh auth token)`, and the spike reads `COPILOT_GITHUB_TOKEN`, `GH_TOKEN` or
  `GITHUB_TOKEN`. `client.getAuthStatus()` then reports `{"authType":"token","login":"raykao"}`.
- `client.start()` takes about 40 ms. `createSession()` takes about 25 ms. `disconnect()` plus `stop()`
  takes about 600 ms.

### Session config we use

```ts
const session = await client.createSession({
  streaming: true,                                    // assistant.message_delta events
  workingDirectory: config.copilotWorkdir,
  systemMessage: { content: VOICE_INSTRUCTIONS },     // appended after the SDK's own sections
  onPermissionRequest,                                // see Permissions
  disabledMcpServers: ["github-mcp-server"],          // see Latency
  model,                                              // default is claude-sonnet-5.5
});
await session.send({ prompt: transcript });           // resolves once queued; the reply comes as events
```

`systemMessage.content` is appended, so the default "You are GitHub Copilot…" persona, tool
instructions and safety sections stay. The model followed short voice instructions well. With a
three-sentence limit in the system message, "tell me a two paragraph story" got three spoken
sentences, and the reasoning said "I need to keep this to three short spoken sentences, no markdown,
even though the user asked for two paragraphs." `mode: "customize"` can replace single sections such
as `tone`, if needed. The prompt we use and its evaluation are in [voice-prompt.md](voice-prompt.md).

## Events

`session.on(handler)` receives every event, and `session.on(type, handler)` receives one type. The
events in a turn, in order:

| Event | Data we use | Notes |
|---|---|---|
| `user.message` | `content` | Echo of the prompt. Arrives about 18 ms after `send()` on a warm session. |
| `assistant.turn_start` | `turnId` | One per model call. A prompt that uses tools has several: tools run between `turn_end` and the next `turn_start`. |
| `assistant.reasoning_delta` | `deltaContent` | Thinking, for models that reason. **Don't speak it.** |
| `assistant.message_start` | `messageId` | Before the first text delta of a message. |
| `assistant.message_delta` | `deltaContent` | The text to speak. Only sent with `streaming: true`. |
| `assistant.tool_call_delta` | `toolName`, `inputDelta` | The model writing tool arguments. |
| `assistant.message` | `content`, `toolRequests[]` | Complete message. Before a tool call, `content` is often `""`. |
| `tool.execution_start` | `toolName`, `arguments`, `toolTitle` | e.g. `bash` with `{command, description}`, `create` with `{path, file_text}`. `toolTitle` is a ready-made caption ("Finding files" for `glob`, "Running command…" for `bash`); the bridge shows it on the face (#40). |
| `permission.requested` / `permission.completed` | `permissionRequest` / `result.kind` | Around the `onPermissionRequest` call. |
| `tool.shell_output`, `tool.execution_partial_result` | `text`, `partialOutput` | Live tool output. |
| `tool.execution_complete` | `success`, `error` | |
| `assistant.turn_end` | `turnId` | |
| `assistant.usage`, `session.usage_info`, `session.usage_checkpoint` | tokens, cost | `totalPremiumRequests` 1 per prompt for Sonnet 5.5 including its tool calls, 0.33 for Haiku 4.5. |
| `assistant.idle`, then `session.idle` | `aborted?` | **The turn is over.** `{aborted: true}` after `abort()`. |

The full list is the `SessionEvent` union in `dist/generated/session-events.d.ts` (more than 100
types). Most are telemetry (`model.*`), session bookkeeping (`session.title_changed`,
`session.skills_loaded`, `session.mcp_*`, `pending_messages.modified`) or features we don't use.
`assistant.intent` (a short "what I'm doing" description) is defined but didn't appear in these runs.

**Streaming is bursty.** Deltas arrive in groups, often a whole sentence or the whole reply within a
few milliseconds, so time to the first sentence ≈ time to the first delta. A two-paragraph story
streamed in about 550 ms after its first delta.

**Mapping to the face (#40):**
- `user.message` → *thinking*.
- `tool.execution_start` → *working*. `toolTitle` or `arguments.description` can be shown as status
  text.
- `permission.requested` → *asking*.
- First `assistant.message_delta` → the speech pipeline takes over.
- `session.idle` → done.
- `session.error` and `tool.execution_complete {success:false}` → *sad*.

## Latency

Time from `send()` to the first text delta (claude-sonnet-5.5 unless noted):

| Case | First delta |
|---|---|
| First prompt in a session, GitHub MCP server enabled (default) | 1.9 – 2.5 s |
| First prompt, `disabledMcpServers: ["github-mcp-server"]` | **1.0 s** |
| Later prompts (warm session) | 0.56 – 0.76 s |
| Warm, model reasons first (story prompt) | 2.1 s |
| Warm, claude-haiku-4.5 | 1.3 – 1.7 s |
| Prompt that runs two shell commands before answering | 5.2 s |

- The built-in GitHub MCP server is started **lazily on the first `send()`**, not at
  `createSession()`. It adds 1.3–2.3 s to the first prompt, and waiting between creating the session
  and sending doesn't help. Disabling it gets the first prompt to about 1 s. BMO doesn't need GitHub
  tools at first, so disable it until a voice use case needs it.
- Haiku 4.5 was *slower* to the first token than Sonnet 5.5 here (1.3–1.9 s against 0.6 s warm), and
  only cheaper. Keep the default model and make it configurable (#37).
- Tool use dominates the time on real tasks: each tool round trip is another model call (0.7–1.2 s)
  plus the tool. While tools run the face needs to show *working* (#40). Copilot can speak a short
  preamble first if the voice instructions ask for one (#38).

## Abort

`session.abort()` resolves in about 5 ms. The session then emits `abort {reason: "user_initiated"}`,
`assistant.idle {aborted: true}` and `session.idle {aborted: true}`, and no more deltas arrive. The
session stays usable. After aborting a long story before its first delta, "In one sentence, what did
I just ask you for?" got "You asked me to write a…" with the first delta at 0.76 s. So the bridge can
keep one session per device and call `abort()` on the device's `abort` or barge-in (#41), without
recreating it.

## Permissions

Without `onPermissionRequest`, requests stay pending as `permission.requested` events and the turn
waits. With a handler, it's called once per tool call that needs approval, and must return
`{kind: "approve-once"}`, `{kind: "reject", feedback?}`, `{kind: "user-not-available"}`, an
`approve-for-*` scope, or `{kind: "no-result"}`.

Request shapes, as fields of `PermissionRequest` (union on `kind`):

| `kind` | Useful fields |
|---|---|
| `shell` | `fullCommandText`, `intention` (the tool call's description, e.g. "List files in current directory"), `commands[]`, `possiblePaths`, `possibleUrls`, `hasWriteFileRedirection` |
| `write` | `fileName`, `intention` ("Create file"), `diff` (unified diff), `newFileContents` |
| `read` | `path`, `intention` |
| `url` | `url`, `intention` |
| `mcp` | `serverName`, `toolName`, `toolTitle`, `args`, `readOnly` |
| also | `memory`, `custom-tool`, `hook`, `workflow`, extension kinds |

Every kind has `toolCallId` and an optional `managedApprovalRequired`, which org policy sets to force a
human decision.

Observed:
- `ls -la && file *` asked for approval. A later `cat a.txt b.txt` in the same turn didn't, because the
  runtime auto-approves some read-only commands. Don't assume one request per tool call.
- A rejected `write` with `feedback` ends that tool call with `tool.execution_complete
  {success: false}`. The result is `denied-interactively-by-user` with the feedback. The model then
  answers normally ("I couldn't create note.txt…") and the turn reaches `session.idle`. Nothing hangs.
- `intention` is a ready-made spoken summary for a voice confirmation ("BMO wants to list files in the
  current directory. Okay?"). That's #42's design.

## Implications for the bridge

- **#37 session lifecycle:**
  - One `CopilotClient` per bridge and one session per device, created on first use.
  - Set `disabledMcpServers: ["github-mcp-server"]`, `streaming: true` and `workingDirectory`.
  - Config: `COPILOT_GITHUB_TOKEN`, falling back to `GH_TOKEN`/`GITHUB_TOKEN` (passed as `gitHubToken`),
    plus `COPILOT_MODEL`.
  - Warn at startup if `COPILOT_CLI_PATH` is set, and fail clearly when `getAuthStatus()` isn't
    authenticated, pointing at the libssl and token notes above.
- **#39 streaming:**
  - `Brain.reply()` sends the prompt and yields `assistant.message_delta.deltaContent` until
    `session.idle`, ignoring reasoning deltas.
  - On the turn's `AbortSignal`, it calls `session.abort()`.
  - Text in several `assistant.message`s, before and after tools, all flows into the same
    `SentenceChunker`.
- **#40 face:** map the events as in [Events](#events) above.
- **#42 permissions:** implemented in #43 as a configurable policy (allow `read`, ask about
  `shell`/`write`/`url`, decline the rest, plus deny rules). See the bridge README's "Permissions"
  section. `managedApprovalRequired` always needs a human.
- **#44 spoken confirmation:** asks are spoken and answered by voice. Every result is returned
  attributed (`createAttributedPermissionResult(result, {outcome, source, surface})`): a spoken
  yes/no as `prompted_user`/`human_response`, policy decisions as `host_policy`, and timeouts or
  unclear answers as `unattended_fallback`.
