/**
 * Copilot SDK spike (#35): runs one or more prompts through a streaming session and logs every
 * event with its time since the prompt was sent, the time to the first text delta, and each
 * permission request. Findings are in docs/copilot-sdk-notes.md.
 *
 *   npx tsx scripts/copilot-spike.ts [--model <id>] [--cwd <dir>] [--abort-after <ms>]  # first prompt
 *       [--warm <ms>] [--no-mcp] [--permissions approve|reject|none] [--models] [--verbose]
 *       "<prompt>" ["<prompt>" ...]
 *
 * Authenticates as the Copilot CLI's logged-in user, or with COPILOT_GITHUB_TOKEN / GH_TOKEN /
 * GITHUB_TOKEN if set. Each prompt counts as a Copilot request.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
  CopilotClient,
  type PermissionRequest,
  type PermissionRequestResult,
  type SessionEvent,
} from "@github/copilot-sdk";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    model: { type: "string" },
    cwd: { type: "string", default: process.cwd() },
    "abort-after": { type: "string" },
    warm: { type: "string" },
    "no-mcp": { type: "boolean", default: false },
    permissions: { type: "string", default: "approve" },
    models: { type: "boolean", default: false },
    verbose: { type: "boolean", default: false },
  },
});

const VOICE = `You are BMO, a voice assistant. Your replies are read aloud by a text-to-speech engine on a
small device, so: answer in one to three short spoken sentences, no Markdown, no lists, no code
blocks, no URLs. Say what you did or found, not how.`;

// The logged-in user's credentials live in the OS keychain, which headless Linux usually lacks;
// a token in the environment (e.g. GH_TOKEN=$(gh auth token)) works instead.
const gitHubToken =
  process.env.COPILOT_GITHUB_TOKEN ?? process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
const client = new CopilotClient({ logLevel: "error", ...(gitHubToken ? { gitHubToken } : {}) });
const t0 = performance.now();
await client.start();
console.log(`client started in ${ms(t0)}`);
console.log("auth:", JSON.stringify(await client.getAuthStatus()));
if (values.models) {
  for (const m of await client.listModels()) console.log(`model: ${m.id}  ${m.name}`);
}

const t1 = performance.now();
const session = await client.createSession({
  streaming: true,
  workingDirectory: values.cwd,
  systemMessage: { content: VOICE },
  ...(values.model ? { model: values.model } : {}),
  // The built-in GitHub MCP server loads on the first prompt and adds 1.5–2 s to it.
  ...(values["no-mcp"] ? { disabledMcpServers: ["github-mcp-server"] } : {}),
  ...(values.permissions === "none" ? {} : { onPermissionRequest: onPermission }),
});
console.log(`session ${session.sessionId} created in ${ms(t1)}`);
if (values.warm) {
  // Gives the session time to load tools and MCP servers before the first prompt.
  await sleep(Number(values.warm));
  console.log(`waited ${values.warm} ms before the first prompt`);
}

let sentAt = 0;
let firstDelta: number | undefined;
let deltas = 0;
session.on((event: SessionEvent) => {
  const at = `+${String(Math.round(performance.now() - sentAt)).padStart(6)} ms`;
  if (event.type === "assistant.message_delta") {
    deltas++;
    if (firstDelta === undefined) {
      firstDelta = performance.now() - sentAt;
      console.log(`${at}  FIRST DELTA ${JSON.stringify(event.data.deltaContent)}`);
    } else if (values.verbose) {
      console.log(`${at}  delta ${JSON.stringify(event.data.deltaContent)}`);
    }
    return;
  }
  if (event.type === "assistant.reasoning_delta" && !values.verbose) return;
  console.log(`${at}  ${event.type}  ${summarize(event.data)}`);
});

const prompts = positionals.length ? positionals : ["What is two plus two?"];
for (const [i, prompt] of prompts.entries()) {
  firstDelta = undefined;
  deltas = 0;
  console.log(`\n>>> ${prompt}`);
  sentAt = performance.now();
  const idle = new Promise<string>((resolve) => {
    const off = session.on("session.idle", () => {
      off();
      resolve("idle");
    });
  });
  await session.send({ prompt });
  // Only the first prompt is aborted, so later ones show whether the session recovers.
  const abortAfter = values["abort-after"] && i === 0 ? Number(values["abort-after"]) : undefined;
  if (abortAfter !== undefined) {
    setTimeout(() => {
      console.log(`+${String(Math.round(performance.now() - sentAt)).padStart(6)} ms  ABORT`);
      const abortedAt = performance.now();
      void session.abort().then(() => {
        console.log(`abort() resolved in ${ms(abortedAt)}`);
      });
    }, abortAfter);
  }
  const timeout = new AbortController();
  const outcome = await Promise.race([
    idle,
    sleep(180_000, "timeout", { signal: timeout.signal }).catch(() => "timeout"),
  ]);
  timeout.abort();
  console.log(
    `<<< ${outcome} after ${ms(sentAt)}; first delta ${firstDeltaText()}, ${String(deltas)} deltas`,
  );
}

const t2 = performance.now();
await session.disconnect();
const errors = await client.stop();
console.log(`disconnect + stop took ${ms(t2)}`);
if (errors.length) console.log("stop errors:", errors);

function onPermission(request: PermissionRequest): PermissionRequestResult {
  console.log(`PERMISSION ${JSON.stringify(request)}`);
  return values.permissions === "reject"
    ? { kind: "reject", feedback: "BMO can't approve that by voice yet." }
    : { kind: "approve-once" };
}

// A function so the linter doesn't assume the event handler never assigned it.
function firstDeltaText() {
  return firstDelta === undefined ? "-" : `${String(Math.round(firstDelta))} ms`;
}

function ms(since: number) {
  return `${String(Math.round(performance.now() - since))} ms`;
}

function summarize(data: unknown) {
  const text = JSON.stringify(data);
  return text.length > 240 ? `${text.slice(0, 240)}…` : text;
}
