import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import type { BrainOutput } from "../src/brain.js";
import { CopilotBrain, type CopilotBrainOptions, CopilotError } from "../src/copilot/brain.js";
import { createLogger } from "../src/logger.js";
import { caption, MAX_STATUS_LENGTH } from "../src/copilot/tool-status.js";
import { FakeCopilotSession } from "./copilot-fakes.js";

const logger = createLogger("silent");
const DEVICE = "02:b0:00:00:00:01";

function brainWith(
  fake: FakeCopilotSession,
  settleTimeoutMs?: number,
  extra: Partial<CopilotBrainOptions> = {},
) {
  const sessions = { get: vi.fn(() => Promise.resolve(fake.session)), drop: vi.fn() };
  const brain = new CopilotBrain({
    sessions,
    logger,
    ...(settleTimeoutMs === undefined ? {} : { settleTimeoutMs }),
    ...extra,
  });
  return { brain, sessions };
}

/** The reply's text; statuses are skipped. */
async function collect(stream: AsyncIterable<BrainOutput>): Promise<string> {
  let text = "";
  for await (const piece of stream) if (typeof piece === "string") text += piece;
  return text;
}

async function all(stream: AsyncIterable<BrainOutput>): Promise<BrainOutput[]> {
  const out: BrainOutput[] = [];
  for await (const piece of stream) out.push(piece);
  return out;
}

describe("CopilotBrain", () => {
  it("sends the transcript and streams the reply until the session goes idle", async () => {
    const fake = new FakeCopilotSession();
    fake.onSend = () => {
      fake.emit("assistant.reasoning_delta", { deltaContent: "Thinking about it" });
      fake.reply("Two plus two ", "is four.");
    };
    const { brain, sessions } = brainWith(fake);
    const signal = new AbortController().signal;
    expect(await collect(brain.reply("what is two plus two", { signal, deviceId: DEVICE }))).toBe(
      "Two plus two is four.\n\n",
    );
    expect(sessions.get).toHaveBeenCalledWith(DEVICE);
    expect(fake.sent).toEqual(["what is two plus two"]);
    expect(fake.aborts).toBe(0);
  });

  it("yields text as it arrives, before the reply is complete", async () => {
    const fake = new FakeCopilotSession();
    fake.onSend = () => {
      fake.delta("First sentence. ");
    };
    const { brain } = brainWith(fake);
    const stream = brain.reply("hi", { signal: new AbortController().signal, deviceId: DEVICE });
    const it = stream[Symbol.asyncIterator]();
    expect(await it.next()).toEqual({ done: false, value: "First sentence. " });
    fake.reply("Second.");
    expect(await it.next()).toEqual({ done: false, value: "Second.\n\n" });
    expect((await it.next()).done).toBe(true);
  });

  it("ends each assistant message with a paragraph break as soon as it's complete", async () => {
    const fake = new FakeCopilotSession();
    fake.onSend = () => {
      fake.delta("Sure, let me run the tests.");
      fake.message("Sure, let me run the tests.");
      fake.emit("tool.execution_start", { toolName: "bash", arguments: {} });
      fake.message(); // a tool-only message: no text, no extra break
      fake.reply("They all pass.");
    };
    const { brain } = brainWith(fake);
    const text = await collect(
      brain.reply("run the tests", { signal: new AbortController().signal, deviceId: DEVICE }),
    );
    expect(text).toBe("Sure, let me run the tests.\n\nThey all pass.\n\n");
  });

  it("ends the text as soon as Copilot starts writing a tool call", async () => {
    const fake = new FakeCopilotSession();
    fake.onSend = () => {
      fake.delta("Let me count them.");
      fake.emit("assistant.tool_call_delta", {
        toolCallId: "t",
        toolName: "bash",
        inputDelta: "{",
      });
    };
    const { brain } = brainWith(fake);
    const stream = brain.reply("hi", { signal: new AbortController().signal, deviceId: DEVICE });
    const it = stream[Symbol.asyncIterator]();
    expect(await it.next()).toEqual({ done: false, value: "Let me count them.\n\n" });
    fake.emit("assistant.tool_call_delta", { toolCallId: "t", toolName: "bash", inputDelta: "}" });
    fake.reply("Twelve.");
    expect(await it.next()).toEqual({ done: false, value: "Twelve.\n\n" });
    expect((await it.next()).done).toBe(true);
  });

  it("reports each tool and intent as a status, in order with the text", async () => {
    const fake = new FakeCopilotSession();
    fake.onSend = () => {
      fake.delta("Let me check.");
      fake.message("Let me check.");
      fake.emit("assistant.intent", { intent: "Exploring the codebase" });
      fake.emit("tool.execution_start", { toolName: "report_intent", toolTitle: "Report intent" });
      fake.emit("tool.execution_start", { toolName: "glob", toolTitle: "Finding files" });
      fake.emit("tool.execution_start", { toolName: "bash", toolTitle: "Running command…" });
      fake.emit("tool.execution_start", { toolName: "mystery" });
      fake.reply("Found it.");
    };
    const { brain } = brainWith(fake);
    expect(
      await all(brain.reply("hi", { signal: new AbortController().signal, deviceId: DEVICE })),
    ).toEqual([
      "Let me check.\n\n",
      { status: "Exploring the codebase" },
      { status: "Finding files" },
      { status: "Running command" },
      { status: "Working" },
      "Found it.\n\n",
    ]);
  });

  it("aborts Copilot when the turn is cancelled, and the next reply waits for it to stop", async () => {
    const fake = new FakeCopilotSession();
    fake.idleAfterAbortMs = 30;
    fake.onSend = (prompt) => {
      if (prompt === "long story") fake.delta("Once upon a time");
      else fake.reply("Sure.");
    };
    const { brain } = brainWith(fake);
    const controller = new AbortController();
    const pieces: BrainOutput[] = [];
    for await (const piece of brain.reply("long story", {
      signal: controller.signal,
      deviceId: DEVICE,
    })) {
      pieces.push(piece);
      controller.abort();
    }
    expect(pieces).toEqual(["Once upon a time"]);
    expect(fake.aborts).toBe(1);

    const next = await collect(
      brain.reply("something else", { signal: new AbortController().signal, deviceId: DEVICE }),
    );
    expect(next).toBe("Sure.\n\n");
    expect(fake.log).toEqual([
      "send:long story",
      "abort",
      "idle:aborted",
      "send:something else",
      "idle",
    ]);
  });

  it("aborts Copilot when the caller stops reading early", async () => {
    const fake = new FakeCopilotSession();
    fake.onSend = () => {
      fake.delta("Partial");
    };
    const { brain } = brainWith(fake);
    const it = brain
      .reply("hi", { signal: new AbortController().signal, deviceId: DEVICE })
      [Symbol.asyncIterator]();
    expect(await it.next()).toEqual({ done: false, value: "Partial" });
    await it.return?.();
    expect(fake.aborts).toBe(1);
  });

  it("puts a question to the user into the reply and waits for the answer", async () => {
    const fake = new FakeCopilotSession();
    const { brain } = brainWith(fake);
    let answered: Promise<string> | undefined;
    fake.onSend = () => {
      fake.delta("Let me run the tests.");
      fake.message("Let me run the tests.");
      // The runtime calls the permission handler, which asks, and waits before going on.
      answered = brain.ask(fake.sessionId, "Can I run npm test?").then((answer) => {
        fake.reply(`You said ${answer}.`);
        return answer;
      });
    };
    const signal = new AbortController().signal;
    const seen: string[] = [];
    for await (const piece of brain.reply("test it", { signal, deviceId: DEVICE })) {
      if (typeof piece === "string") seen.push(piece);
      else if ("question" in piece) {
        seen.push(`? ${piece.question}`);
        piece.answer("yes");
        piece.answer("no"); // Only the first answer counts.
      }
    }
    expect(await answered).toBe("yes");
    expect(seen).toEqual([
      "Let me run the tests.\n\n",
      "? Can I run npm test?",
      "You said yes.\n\n",
    ]);
  });

  it("answers questions cancelled when the reply ends first, or there's no reply", async () => {
    const fake = new FakeCopilotSession();
    const { brain } = brainWith(fake);
    expect(await brain.ask(fake.sessionId, "Can I?")).toBe("cancelled");

    let answered: Promise<string> | undefined;
    fake.onSend = () => {
      answered = brain.ask(fake.sessionId, "Can I run npm test?");
    };
    const controller = new AbortController();
    for await (const piece of brain.reply("test it", {
      signal: controller.signal,
      deviceId: DEVICE,
    })) {
      expect(piece).toMatchObject({ question: "Can I run npm test?" });
      controller.abort();
    }
    expect(await answered).toBe("cancelled");
    expect(fake.aborts).toBe(1);
  });

  it("sends anyway if the previous reply doesn't stop in time", async () => {
    const fake = new FakeCopilotSession();
    fake.idleAfterAbortMs = undefined;
    fake.onSend = (prompt) => {
      if (prompt === "second") fake.reply("Okay.");
    };
    const { brain } = brainWith(fake, 20);
    const controller = new AbortController();
    const first = collect(brain.reply("first", { signal: controller.signal, deviceId: DEVICE }));
    await sleep(5);
    controller.abort();
    await first;
    const started = performance.now();
    expect(
      await collect(
        brain.reply("second", { signal: new AbortController().signal, deviceId: DEVICE }),
      ),
    ).toBe("Okay.\n\n");
    expect(performance.now() - started).toBeGreaterThanOrEqual(15);
  });

  it("doesn't speak sub-agents' messages or fail on their errors", async () => {
    const fake = new FakeCopilotSession();
    fake.onSend = () => {
      fake.delta("Let me look around.");
      fake.message("Let me look around.");
      fake.emit(
        "assistant.message_delta",
        { messageId: "s", deltaContent: "Notes: " },
        "explore-1",
      );
      fake.emit("assistant.message", { messageId: "s", content: "Notes: " }, "explore-1");
      fake.emit("session.error", { errorType: "tool", message: "Sub-agent failed" }, "explore-1");
      fake.reply("It's a voice bridge.");
    };
    const { brain } = brainWith(fake);
    expect(
      await collect(brain.reply("hi", { signal: new AbortController().signal, deviceId: DEVICE })),
    ).toBe("Let me look around.\n\nIt's a voice bridge.\n\n");
  });

  it("fails the reply and drops the session if the runtime stops answering", async () => {
    const fake = new FakeCopilotSession();
    fake.onSend = () => {
      fake.delta("Working on it.");
    };
    let alive = true;
    const healthCheck = vi.fn(() =>
      alive ? Promise.resolve() : Promise.reject(new Error("Client not connected")),
    );
    const { brain, sessions } = brainWith(fake, 1000, { healthCheck, healthCheckIntervalMs: 5 });
    const it = brain
      .reply("hi", { signal: new AbortController().signal, deviceId: DEVICE })
      [Symbol.asyncIterator]();
    expect(await it.next()).toEqual({ done: false, value: "Working on it." });
    alive = false;
    await expect(it.next()).rejects.toThrow("Lost the connection to Copilot");
    expect(sessions.drop).toHaveBeenCalledWith(DEVICE);

    // The next turn doesn't wait for the lost reply to settle.
    fake.onSend = () => {
      fake.reply("Back.");
    };
    alive = true;
    const started = performance.now();
    expect(
      await collect(brain.reply("hi", { signal: new AbortController().signal, deviceId: DEVICE })),
    ).toBe("Back.\n\n");
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("drops a session that's already disconnected, without stalling the next turn", async () => {
    const fake = new FakeCopilotSession();
    fake.disconnected = true;
    const { brain, sessions } = brainWith(fake, 1000);
    await expect(
      collect(brain.reply("hi", { signal: new AbortController().signal, deviceId: DEVICE })),
    ).rejects.toThrow(CopilotError);
    expect(sessions.drop).toHaveBeenCalledWith(DEVICE);

    fake.disconnected = false;
    fake.onSend = () => {
      fake.reply("Hi.");
    };
    const started = performance.now();
    await collect(brain.reply("hi", { signal: new AbortController().signal, deviceId: DEVICE }));
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("fails the reply on a session error", async () => {
    const fake = new FakeCopilotSession();
    fake.onSend = () => {
      fake.delta("Hm");
      fake.emit("session.error", { errorType: "rate_limit", message: "Rate limited" });
    };
    const { brain } = brainWith(fake);
    const reply = collect(
      brain.reply("hi", { signal: new AbortController().signal, deviceId: DEVICE }),
    );
    await expect(reply).rejects.toThrow(CopilotError);
    await expect(reply).rejects.toThrow("Rate limited");
  });

  it("drops the session when sending fails, so the next turn reconnects", async () => {
    const fake = new FakeCopilotSession();
    fake.sendError = new Error("connection closed");
    const { brain, sessions } = brainWith(fake);
    await expect(
      collect(brain.reply("hi", { signal: new AbortController().signal, deviceId: DEVICE })),
    ).rejects.toThrow("Couldn't send the prompt to Copilot");
    expect(sessions.drop).toHaveBeenCalledWith(DEVICE);
    expect(fake.aborts).toBe(0);
  });

  it("doesn't send if the turn was cancelled while opening the session", async () => {
    const fake = new FakeCopilotSession();
    const controller = new AbortController();
    const sessions = {
      get: vi.fn(() => {
        controller.abort();
        return Promise.resolve(fake.session);
      }),
      drop: vi.fn(),
    };
    const brain = new CopilotBrain({ sessions, logger });
    expect(await collect(brain.reply("hi", { signal: controller.signal, deviceId: DEVICE }))).toBe(
      "",
    );
    expect(fake.sent).toEqual([]);
  });
});

describe("caption", () => {
  it("makes a tool title or intent fit one short line", () => {
    expect(caption("  Running   command… ")).toBe("Running command");
    expect(caption("Reading files.")).toBe("Reading files");
    expect(caption("…")).toBeUndefined();
    const long = caption("Searching the whole repository for every place that calls add");
    expect(long).toBe("Searching the whole repository…");
    expect(long?.length).toBeLessThanOrEqual(MAX_STATUS_LENGTH);
  });
});
