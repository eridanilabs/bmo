import type { SessionEvent } from "@github/copilot-sdk";
import type {
  Brain,
  BrainContext,
  BrainOutput,
  BrainQuestion,
  BrainStatus,
  ConfirmAnswer,
} from "../brain.js";
import type { Logger } from "../logger.js";
import type { CopilotSessions } from "./sessions.js";
import { caption, toolStatus } from "./tool-status.js";

export class CopilotError extends Error {
  override name = "CopilotError";
}

export interface CopilotBrainOptions {
  sessions: Pick<CopilotSessions, "get" | "drop">;
  logger: Logger;
  /**
   * How long a new reply waits for the device's previous, aborted reply to wind down before
   * sending anyway. Default 5000 ms.
   */
  settleTimeoutMs?: number;
  /**
   * Checks the Copilot runtime is still connected, e.g. `() => client.ping()`. Called every
   * `healthCheckIntervalMs` (default 5000) while a reply is in progress. The SDK doesn't tell
   * session listeners when the runtime dies, so without it such a reply would never end.
   */
  healthCheck?: () => Promise<unknown>;
  healthCheckIntervalMs?: number;
}

/**
 * Answers with GitHub Copilot: the transcript is sent to the device's Copilot session and the
 * reply's text deltas are streamed back as they arrive, until the session goes idle.
 *
 * - Each assistant message (e.g. "Let me run the tests." before tool calls, then the summary) ends
 *   with a paragraph break as soon as it's complete, so its last sentence is spoken while Copilot
 *   works on, rather than held back by the sentence chunker.
 * - Reasoning, tool output and sub-agents' messages aren't streamed. Each tool Copilot starts (and
 *   its stated intent) is yielded as a status with a short caption, e.g. "Finding files".
 * - Aborting the turn's signal calls `session.abort()`. The device's next reply waits for the
 *   aborted one to go idle, so their text can't mix.
 * - `ask()` (the permission handler) puts a question to the user into the reply, which waits for the
 *   answer.
 * - A `session.error` event fails the reply. If sending fails or the runtime stops answering the
 *   health check, the reply fails and the session is dropped, to be resumed on the next turn
 *   (which restarts the runtime if it has gone).
 */
export class CopilotBrain implements Brain {
  readonly #options: CopilotBrainOptions;
  /** Per device: resolves when its latest reply's session went idle. */
  readonly #settled = new Map<string, Promise<void>>();
  /** Per Copilot session ID: the reply in progress. */
  readonly #replies = new Map<string, OutputStream>();

  constructor(options: CopilotBrainOptions) {
    this.#options = options;
  }

  /**
   * Asks the user of the Copilot session `sessionId` a yes/no question, as part of its reply in
   * progress. Resolves `cancelled` if there's none, or it ends before the user answers.
   */
  ask(sessionId: string, question: string): Promise<ConfirmAnswer> {
    const stream = this.#replies.get(sessionId);
    return stream ? stream.question(question) : Promise.resolve("cancelled");
  }

  async *reply(text: string, { signal, deviceId }: BrainContext): AsyncIterable<BrainOutput> {
    const { logger, sessions } = this.#options;
    // A function, as TypeScript doesn't know `aborted` can change across an await.
    const cancelled = () => signal.aborted;
    await this.#settle(deviceId, signal);
    if (cancelled()) return;
    const session = await sessions.get(deviceId);
    if (cancelled()) return;

    const stream = new OutputStream();
    let markSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      markSettled = resolve;
    });

    let finished = false;
    /** Text streamed since the last message ended. */
    let unbroken = false;
    let off = () => {};
    /** Ends Copilot's side of the reply: no more events are expected. */
    const finish = () => {
      finished = true;
      off();
      markSettled();
    };
    const onEvent = (event: SessionEvent) => {
      // Sub-agents (e.g. an explore agent) share the session; only the main agent speaks.
      if (event.agentId) return;
      switch (event.type) {
        case "assistant.message_delta": {
          const delta = event.data.deltaContent;
          if (!delta) return;
          unbroken = true;
          stream.push(delta);
          return;
        }
        // Ends the message's last sentence now, not when the next message's text arrives. A
        // message's tool calls come after its text, and the message only ends once their arguments
        // have streamed (seconds, for a file's contents), so the first tool-call delta ends it too.
        case "assistant.message":
        case "assistant.tool_call_delta":
          if (unbroken) stream.push("\n\n");
          unbroken = false;
          return;
        case "tool.execution_start": {
          logger.info({ tool: event.data.toolName }, "copilot: running tool");
          const status = toolStatus(event.data);
          if (status) stream.status(status);
          return;
        }
        case "assistant.intent": {
          const status = caption(event.data.intent);
          if (status) stream.status(status);
          return;
        }
        case "session.error":
          logger.error(
            { errorType: event.data.errorType, statusCode: event.data.statusCode },
            `copilot: ${event.data.message}`,
          );
          stream.fail(new CopilotError(event.data.message));
          return;
        case "session.idle":
          finish();
          stream.end();
          return;
        default:
          return;
      }
    };
    const lost = (err: unknown) => {
      if (finished) return;
      finish();
      sessions.drop(deviceId);
      logger.error({ err }, "copilot: lost the connection to the runtime");
      stream.fail(new CopilotError("Lost the connection to Copilot", { cause: err }));
    };

    try {
      off = session.on(onEvent);
    } catch (err) {
      sessions.drop(deviceId);
      throw new CopilotError("Couldn't listen to the Copilot session", { cause: err });
    }
    this.#settled.set(deviceId, settled);
    this.#replies.set(session.sessionId, stream);
    void settled.then(() => {
      if (this.#settled.get(deviceId) === settled) this.#settled.delete(deviceId);
    });

    let abortSent = false;
    const abort = () => {
      stream.end();
      if (abortSent) return;
      abortSent = true;
      session.abort().catch((err: unknown) => {
        logger.warn({ err }, "copilot: abort failed");
      });
    };
    signal.addEventListener("abort", abort, { once: true });
    const watchdog = this.#watch(lost);
    // A function so the linter doesn't assume the event handler never sets it.
    const isFinished = () => finished;
    try {
      try {
        await session.send({ prompt: text });
      } catch (err) {
        finish();
        sessions.drop(deviceId);
        throw new CopilotError("Couldn't send the prompt to Copilot", { cause: err });
      }
      yield* stream;
    } finally {
      clearInterval(watchdog);
      signal.removeEventListener("abort", abort);
      if (this.#replies.get(session.sessionId) === stream) this.#replies.delete(session.sessionId);
      stream.end();
      // Stopped before Copilot finished (the turn was cancelled, or failed): stop Copilot too.
      if (!isFinished()) abort();
    }
  }

  /** Runs the health check periodically (one at a time) and calls `lost` if it fails. */
  #watch(lost: (err: unknown) => void): NodeJS.Timeout | undefined {
    const { healthCheck, healthCheckIntervalMs = 5000 } = this.#options;
    if (!healthCheck) return undefined;
    let checking = false;
    return setInterval(() => {
      if (checking) return;
      checking = true;
      healthCheck().then(
        () => {
          checking = false;
        },
        (err: unknown) => {
          lost(err);
        },
      );
    }, healthCheckIntervalMs);
  }

  /** Waits for the device's previous reply to go idle, up to `settleTimeoutMs`. */
  async #settle(deviceId: string, signal: AbortSignal): Promise<void> {
    const previous = this.#settled.get(deviceId);
    if (!previous) return;
    const timeoutMs = this.#options.settleTimeoutMs ?? 5000;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(resolve, timeoutMs, true);
      signal.addEventListener(
        "abort",
        () => {
          resolve(false);
        },
        { once: true },
      );
    });
    const late = await Promise.race([previous.then(() => false), timedOut]);
    clearTimeout(timer);
    if (late) {
      this.#options.logger.warn({ timeoutMs }, "copilot: previous reply didn't stop in time");
    }
  }
}

/**
 * Text, statuses and questions pushed by event handlers, read with `for await` in order.
 * Consecutive pending text pieces are yielded joined. Questions still unanswered when it ends are
 * answered `cancelled`.
 */
class OutputStream implements AsyncIterable<BrainOutput> {
  #pieces: BrainOutput[] = [];
  readonly #questions = new Set<(answer: ConfirmAnswer) => void>();
  #ended = false;
  #error: { err: unknown } | undefined;
  #wake: (() => void) | undefined;

  push(text: string): void {
    this.#add(text);
  }

  status(status: string): void {
    this.#add({ status } satisfies BrainStatus);
  }

  question(question: string): Promise<ConfirmAnswer> {
    if (this.#ended) return Promise.resolve("cancelled");
    return new Promise((resolve) => {
      const answer = (a: ConfirmAnswer) => {
        if (!this.#questions.delete(answer)) return;
        resolve(a);
      };
      this.#questions.add(answer);
      this.#add({ question, answer } satisfies BrainQuestion);
    });
  }

  /** No more output: the session went idle, or the turn was aborted. */
  end(): void {
    this.#ended = true;
    this.#cancelQuestions();
    this.#notify();
  }

  fail(err: unknown): void {
    if (this.#ended) return;
    this.#error = { err };
    this.#ended = true;
    this.#cancelQuestions();
    this.#notify();
  }

  #cancelQuestions(): void {
    for (const answer of [...this.#questions]) answer("cancelled");
  }

  async *[Symbol.asyncIterator](): AsyncIterator<BrainOutput> {
    for (;;) {
      const next = this.#take();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (this.#error) throw this.#error.err;
      if (this.#ended) return;
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
    }
  }

  /** The next status or question, or all text up to the next one. */
  #take(): BrainOutput | undefined {
    const first = this.#pieces[0];
    if (first === undefined || typeof first !== "string") return this.#pieces.shift();
    let text = "";
    for (let next = this.#pieces[0]; typeof next === "string"; next = this.#pieces[0]) {
      text += next;
      this.#pieces.shift();
    }
    return text;
  }

  #add(piece: BrainOutput): void {
    if (this.#ended) return;
    this.#pieces.push(piece);
    this.#notify();
  }

  #notify(): void {
    const wake = this.#wake;
    this.#wake = undefined;
    wake?.();
  }
}
