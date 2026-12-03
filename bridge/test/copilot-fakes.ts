import type { SessionEvent } from "@github/copilot-sdk";
import type { CopilotSessionLike } from "../src/copilot/sessions.js";

/**
 * A scriptable stand-in for a Copilot session: tests emit the events Copilot would, and inspect
 * what the bridge sent. Mirrors the runtime's behaviour seen in the SDK spike: `abort()` resolves
 * at once and the session goes idle (`aborted: true`) shortly after.
 */
export class FakeCopilotSession {
  readonly sessionId = "bmo-fake";
  readonly sent: string[] = [];
  aborts = 0;
  disconnects = 0;
  /** Runs after each `send()`, to script Copilot's reply. */
  onSend: ((prompt: string) => void) | undefined;
  /** Makes `send()` fail. */
  sendError: Error | undefined;
  /** Like the SDK's session after the runtime connection closed: `on()` and `send()` throw. */
  disconnected = false;
  /** Whether `abort()` is followed by `session.idle`, and how much later. */
  idleAfterAbortMs: number | undefined = 10;
  /** Everything that happened, in order, for asserting on sequencing. */
  readonly log: string[] = [];
  readonly #handlers = new Set<(event: SessionEvent) => void>();

  get session(): CopilotSessionLike {
    return this as unknown as CopilotSessionLike;
  }

  on(handler: (event: SessionEvent) => void): () => void {
    if (this.disconnected) throw new Error("Session is disconnected");
    this.#handlers.add(handler);
    return () => this.#handlers.delete(handler);
  }

  send({ prompt }: { prompt: string }): Promise<string> {
    if (this.sendError) return Promise.reject(this.sendError);
    this.sent.push(prompt);
    this.log.push(`send:${prompt}`);
    queueMicrotask(() => this.onSend?.(prompt));
    return Promise.resolve(`message-${String(this.sent.length)}`);
  }

  abort(): Promise<void> {
    this.aborts++;
    this.log.push("abort");
    const delay = this.idleAfterAbortMs;
    if (delay !== undefined) {
      setTimeout(() => {
        this.emit("abort", { reason: "user_initiated" });
        this.idle(true);
      }, delay);
    }
    return Promise.resolve();
  }

  disconnect(): Promise<void> {
    this.disconnects++;
    return Promise.resolve();
  }

  /** Emits an event; `agentId` marks it as a sub-agent's. */
  emit(type: string, data: Record<string, unknown> = {}, agentId?: string): void {
    const event = {
      type,
      data,
      id: "e",
      timestamp: "",
      parentId: null,
      ...(agentId ? { agentId } : {}),
    } as unknown as SessionEvent;
    for (const handler of [...this.#handlers]) handler(event);
  }

  delta(text: string): void {
    this.emit("assistant.message_delta", { messageId: "m", deltaContent: text });
  }

  /** The end of an assistant message (empty `content` when it only requests tools). */
  message(content = ""): void {
    this.emit("assistant.message", { messageId: "m", content });
  }

  idle(aborted = false): void {
    this.log.push(aborted ? "idle:aborted" : "idle");
    this.emit("session.idle", aborted ? { aborted } : {});
  }

  /** A whole reply: the deltas as one message, then idle. */
  reply(...deltas: string[]): void {
    for (const d of deltas) this.delta(d);
    this.message(deltas.join(""));
    this.idle();
  }
}
