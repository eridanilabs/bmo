import type { SessionConfig } from "@github/copilot-sdk";
import { describe, expect, it, vi } from "vitest";
import { runtimeEnv, startCopilotClient, CopilotAuthError } from "../src/copilot/client.js";
import {
  CopilotSessions,
  sessionIdFor,
  type CopilotSessionHost,
  type CopilotSessionLike,
} from "../src/copilot/sessions.js";
import { createLogger } from "../src/logger.js";

const logger = createLogger("silent");
const DEVICE = "28:84:85:A2:4D:68";
const ID = "bmo-288485a24d68";

function fakeSession(sessionId: string) {
  return {
    sessionId,
    send: vi.fn(),
    abort: vi.fn(),
    on: vi.fn(),
    disconnect: vi.fn(() => Promise.resolve()),
  } as unknown as CopilotSessionLike & { disconnect: ReturnType<typeof vi.fn> };
}

/** In-memory Copilot runtime: remembers which session IDs exist. */
function fakeHost(existing: string[] = []) {
  const stored = new Set(existing);
  const host = {
    stored,
    created: [] as SessionConfig[],
    createSession: vi.fn((config: SessionConfig) => {
      host.created.push(config);
      stored.add(config.sessionId ?? "generated");
      return Promise.resolve(fakeSession(config.sessionId ?? "generated"));
    }),
    resumeSession: vi.fn((...[id]: Parameters<CopilotSessionHost["resumeSession"]>) =>
      stored.has(id)
        ? Promise.resolve(fakeSession(id))
        : Promise.reject(new Error(`Session not found: ${id}`)),
    ),
    deleteSession: vi.fn((id: string) => {
      stored.delete(id);
      return Promise.resolve();
    }),
  };
  return host satisfies CopilotSessionHost;
}

const sessionConfig = { workingDirectory: "/srv/work", streaming: true, model: "m" };

describe("sessionIdFor", () => {
  it("derives a stable ID from the device MAC", () => {
    expect(sessionIdFor(DEVICE)).toBe(ID);
    expect(sessionIdFor(DEVICE.toLowerCase())).toBe(ID);
  });
});

describe("CopilotSessions", () => {
  it("creates a session with the device's ID and shares it across calls", async () => {
    const host = fakeHost();
    const sessions = new CopilotSessions({ host, sessionConfig, logger });
    const [a, b] = await Promise.all([sessions.get(DEVICE), sessions.get(DEVICE)]);
    expect(a).toBe(b);
    expect(a.sessionId).toBe(ID);
    expect(host.createSession).toHaveBeenCalledTimes(1);
    expect(host.created[0]).toEqual({ ...sessionConfig, sessionId: ID });
    expect(await sessions.get(DEVICE)).toBe(a);
  });

  it("resumes the device's session from an earlier run", async () => {
    const host = fakeHost([ID]);
    const sessions = new CopilotSessions({ host, sessionConfig, logger });
    expect((await sessions.get(DEVICE)).sessionId).toBe(ID);
    expect(host.resumeSession).toHaveBeenCalledWith(ID, sessionConfig);
    expect(host.createSession).not.toHaveBeenCalled();
  });

  it("keeps separate sessions per device", async () => {
    const sessions = new CopilotSessions({ host: fakeHost(), sessionConfig, logger });
    const a = await sessions.get(DEVICE);
    const b = await sessions.get("aa:bb:cc:dd:ee:ff");
    expect(b).not.toBe(a);
    expect(b.sessionId).toBe("bmo-aabbccddeeff");
  });

  it("tries again on the next call after failing to open", async () => {
    const host = fakeHost();
    host.createSession.mockRejectedValueOnce(new Error("runtime down"));
    const sessions = new CopilotSessions({ host, sessionConfig, logger });
    await expect(sessions.get(DEVICE)).rejects.toThrow("runtime down");
    expect((await sessions.get(DEVICE)).sessionId).toBe(ID);
  });

  it("reset disconnects and deletes the session, and the next get starts fresh", async () => {
    const host = fakeHost();
    const sessions = new CopilotSessions({ host, sessionConfig, logger });
    const first = await sessions.get(DEVICE);
    const reset = sessions.reset(DEVICE);
    // Opening during a reset waits for it, so the old history isn't resumed.
    const next = sessions.get(DEVICE);
    await reset;
    expect(first.disconnect).toHaveBeenCalled();
    expect(host.deleteSession).toHaveBeenCalledWith(ID);
    const second = await next;
    expect(second).not.toBe(first);
    expect(host.createSession).toHaveBeenCalledTimes(2);
    expect(host.resumeSession).toHaveBeenCalledTimes(2);
  });

  it("drop forgets the session but keeps its history for the next get", async () => {
    const host = fakeHost();
    const sessions = new CopilotSessions({ host, sessionConfig, logger });
    const first = await sessions.get(DEVICE);
    sessions.drop(DEVICE);
    const second = await sessions.get(DEVICE);
    expect(second).not.toBe(first);
    expect(first.disconnect).toHaveBeenCalled();
    expect(host.deleteSession).not.toHaveBeenCalled();
    expect(host.resumeSession).toHaveBeenLastCalledWith(ID, sessionConfig);
    expect(host.createSession).toHaveBeenCalledTimes(1);
  });

  it("close disconnects every session and refuses new ones", async () => {
    const sessions = new CopilotSessions({ host: fakeHost(), sessionConfig, logger });
    const a = await sessions.get(DEVICE);
    const pending = sessions.get("aa:bb:cc:dd:ee:ff");
    await sessions.close();
    const b = await pending;
    expect(a.disconnect).toHaveBeenCalled();
    expect(b.disconnect).toHaveBeenCalled();
    await expect(sessions.get(DEVICE)).rejects.toThrow("closed");
  });
});

describe("runtimeEnv", () => {
  it("drops an inherited COPILOT_CLI_PATH", () => {
    expect(runtimeEnv({ COPILOT_CLI_PATH: "/x/copilot", HOME: "/h" })).toEqual({ HOME: "/h" });
  });
});

// Starts the real bundled runtime and checks sign-in; makes no Copilot requests.
const liveToken = process.env.COPILOT_GITHUB_TOKEN;
describe.skipIf(!liveToken)("Copilot runtime (COPILOT_GITHUB_TOKEN set)", () => {
  it("signs in with the token", { timeout: 30_000 }, async () => {
    const client = await startCopilotClient({
      token: liveToken,
      workingDirectory: process.cwd(),
      logger,
    });
    expect((await client.getAuthStatus()).isAuthenticated).toBe(true);
    await client.stop();
  });

  it("rejects a bad token with setup hints", { timeout: 30_000 }, async () => {
    const start = startCopilotClient({
      token: "gho_not_a_real_token",
      workingDirectory: process.cwd(),
      logger,
    });
    await expect(start).rejects.toThrow(CopilotAuthError);
    await expect(start).rejects.toThrow("libssl3t64");
  });
});
