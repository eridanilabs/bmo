import type { CopilotSession, ResumeSessionConfig, SessionConfig } from "@github/copilot-sdk";
import type { Logger } from "../logger.js";

/** The parts of a `CopilotSession` the bridge uses. */
export type CopilotSessionLike = Pick<
  CopilotSession,
  "sessionId" | "send" | "abort" | "on" | "disconnect"
>;

/** The parts of a `CopilotClient` that manage sessions. */
export interface CopilotSessionHost {
  createSession(config: SessionConfig): Promise<CopilotSessionLike>;
  resumeSession(sessionId: string, config: ResumeSessionConfig): Promise<CopilotSessionLike>;
  deleteSession(sessionId: string): Promise<void>;
}

export interface CopilotSessionsOptions {
  host: CopilotSessionHost;
  /** Settings for every device's session (working directory, model, system message, …). */
  sessionConfig: Omit<SessionConfig, "sessionId">;
  logger: Logger;
}

/** Copilot session ID for a device: stable, so the conversation survives reconnects and restarts. */
export function sessionIdFor(deviceId: string): string {
  return `bmo-${deviceId.toLowerCase().replace(/[^0-9a-z]/g, "")}`;
}

/**
 * One Copilot session per device. The first `get()` resumes the device's session from an earlier
 * run, or creates it; later calls share it, across WebSocket reconnects. The runtime compacts long
 * conversations itself.
 */
export class CopilotSessions {
  readonly #options: CopilotSessionsOptions;
  readonly #sessions = new Map<string, Promise<CopilotSessionLike>>();
  readonly #resets = new Map<string, Promise<void>>();
  #closed = false;

  constructor(options: CopilotSessionsOptions) {
    this.#options = options;
  }

  get(deviceId: string): Promise<CopilotSessionLike> {
    if (this.#closed) return Promise.reject(new Error("Copilot sessions are closed"));
    let session = this.#sessions.get(deviceId);
    if (!session) {
      const reset = this.#resets.get(deviceId) ?? Promise.resolve();
      const opening = reset.then(() => this.#open(deviceId));
      session = opening;
      this.#sessions.set(deviceId, opening);
      // A failed open isn't cached: the next turn tries again.
      opening.catch(() => {
        if (this.#sessions.get(deviceId) === opening) this.#sessions.delete(deviceId);
      });
    }
    return session;
  }

  /**
   * Forgets the device's session object without deleting its history, e.g. after the connection to
   * it failed. The next `get()` resumes it, or creates a new one if that fails.
   */
  drop(deviceId: string): void {
    const session = this.#sessions.get(deviceId);
    this.#sessions.delete(deviceId);
    void session?.then((s) => s.disconnect()).catch(() => undefined);
  }

  /**
   * Ends the device's conversation, so the next `get()` starts a fresh one. For when a session is
   * broken; deletes its history.
   */
  reset(deviceId: string): Promise<void> {
    const existing = this.#resets.get(deviceId);
    if (existing) return existing;
    const session = this.#sessions.get(deviceId);
    this.#sessions.delete(deviceId);
    const id = sessionIdFor(deviceId);
    const logger = this.#options.logger.child({ copilotSession: id });
    const done = (async () => {
      if (session) await session.then((s) => s.disconnect()).catch(() => undefined);
      try {
        await this.#options.host.deleteSession(id);
        logger.info("copilot: session reset");
      } catch (err) {
        logger.warn({ err }, "copilot: couldn't delete session");
      }
    })().finally(() => {
      this.#resets.delete(deviceId);
    });
    this.#resets.set(deviceId, done);
    return done;
  }

  /** Disconnects every session. Their history is kept for the next run. */
  async close(): Promise<void> {
    this.#closed = true;
    const sessions = [...this.#sessions.values()];
    this.#sessions.clear();
    await Promise.allSettled([
      ...this.#resets.values(),
      ...sessions.map(async (s) => {
        await (await s).disconnect();
      }),
    ]);
  }

  async #open(deviceId: string): Promise<CopilotSessionLike> {
    const { host, sessionConfig } = this.#options;
    const id = sessionIdFor(deviceId);
    const logger = this.#options.logger.child({ copilotSession: id });
    try {
      const session = await host.resumeSession(id, sessionConfig);
      logger.info("copilot: resumed session");
      return session;
    } catch (err) {
      logger.debug({ err }, "copilot: no session to resume");
    }
    const session = await host.createSession({ ...sessionConfig, sessionId: id });
    logger.info("copilot: created session");
    return session;
  }
}
