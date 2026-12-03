import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { checkDeviceToken } from "../src/device-identity.js";
import { DOWNLINK_AUDIO, type DeviceConnection } from "../src/device-socket.js";
import { createLogger } from "../src/logger.js";
import { createBridgeServer, type BridgeServer } from "../src/server.js";

const MAC = "28:84:85:a2:4d:68";
const CLIENT = "4f1c2b3a-1d2e-4f5a-8b6c-7d8e9f0a1b2c";
const TOKEN = "s3cret";
const HELLO = JSON.stringify({
  type: "hello",
  version: 1,
  features: { mcp: true, aec: true },
  transport: "websocket",
  audio_params: { format: "opus", sample_rate: 16000, channels: 1, frame_duration: 60 },
});

let bridge: BridgeServer | undefined;
const clients: WebSocket[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) c.terminate();
  await bridge?.close();
  bridge = undefined;
});

async function start(
  opts: { token?: string; allowed?: string[]; helloTimeoutMs?: number } = {},
  onDevice?: (conn: DeviceConnection) => void,
) {
  bridge = createBridgeServer(
    {
      host: "127.0.0.1",
      port: 0,
      publicHost: "127.0.0.1",
      deviceToken: opts.token,
      allowedDevices: opts.allowed,
    },
    createLogger("silent"),
    {
      ...(onDevice ? { onDevice } : {}),
      ...(opts.helloTimeoutMs ? { helloTimeoutMs: opts.helloTimeoutMs } : {}),
    },
  );
  const addr = await bridge.listen();
  return `ws://127.0.0.1:${String(addr.port)}/bmo/v1/`;
}

/** Headers as the firmware sends them (websocket_protocol.cc). */
function deviceHeaders(token?: string, extra: Record<string, string> = {}) {
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    "Protocol-Version": "1",
    "Device-Id": MAC,
    "Client-Id": CLIENT,
    ...extra,
  };
}

function connect(url: string, headers: Record<string, string>) {
  const ws = new WebSocket(url, { headers });
  clients.push(ws);
  return ws;
}

/** Resolves with the HTTP status of a rejected upgrade, or "open". */
function upgradeResult(ws: WebSocket): Promise<number | "open"> {
  return new Promise((resolve, reject) => {
    ws.once("open", () => {
      resolve("open");
    });
    ws.once("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
    });
    ws.once("error", reject);
  });
}

function nextMessage(ws: WebSocket): Promise<unknown> {
  return new Promise((resolve) => {
    ws.once("message", (data: Buffer) => {
      resolve(JSON.parse(data.toString()));
    });
  });
}

function closed(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    ws.once("close", (code, reason) => {
      resolve({ code, reason: reason.toString() });
    });
  });
}

describe("device WebSocket", () => {
  it("completes the hello handshake and hands the connection to the handler", async () => {
    let conn: DeviceConnection | undefined;
    const url = await start({ token: TOKEN }, (c) => {
      conn = c;
    });
    const ws = connect(url, deviceHeaders(TOKEN));
    expect(await upgradeResult(ws)).toBe("open");
    const reply = nextMessage(ws);
    ws.send(HELLO);

    const hello = await reply;
    expect(hello).toEqual({
      type: "hello",
      transport: "websocket",
      session_id: expect.any(String) as string,
      audio_params: DOWNLINK_AUDIO,
    });
    expect(conn).toMatchObject({
      deviceId: MAC,
      clientId: CLIENT,
      sessionId: (hello as { session_id: string }).session_id,
      hello: { features: { mcp: true, aec: true } },
    });
  });

  it("accepts devices without a token when DEVICE_TOKEN is unset", async () => {
    const ws = connect(await start(), deviceHeaders());
    expect(await upgradeResult(ws)).toBe("open");
  });

  it.each([
    ["a missing token", undefined],
    ["a wrong token", "nope"],
  ])("rejects %s with 401", async (_, token) => {
    const ws = connect(await start({ token: TOKEN }), deviceHeaders(token));
    expect(await upgradeResult(ws)).toBe(401);
  });

  it("rejects devices outside ALLOWED_DEVICES with 403", async () => {
    const ws = connect(await start({ allowed: ["aa:bb:cc:dd:ee:ff"] }), deviceHeaders());
    expect(await upgradeResult(ws)).toBe(403);
  });

  it.each([
    ["a bad Device-Id", { "Device-Id": "nope" }],
    ["an unsupported Protocol-Version", { "Protocol-Version": "3" }],
  ])("rejects %s with 400", async (_, extra) => {
    const ws = connect(await start(), deviceHeaders(undefined, extra));
    expect(await upgradeResult(ws)).toBe(400);
  });

  it("rejects other paths with 404", async () => {
    const url = (await start()).replace("/bmo/v1/", "/elsewhere");
    expect(await upgradeResult(connect(url, deviceHeaders()))).toBe(404);
  });

  it("closes the connection if the first message is not a hello", async () => {
    const ws = connect(await start(), deviceHeaders());
    await upgradeResult(ws);
    const done = closed(ws);
    ws.send(JSON.stringify({ type: "listen", state: "start", mode: "auto" }));
    expect(await done).toEqual({ code: 1002, reason: "expected hello" });
  });

  it("closes the connection if no hello arrives in time", async () => {
    const ws = connect(await start({ helloTimeoutMs: 50 }), deviceHeaders());
    await upgradeResult(ws);
    expect(await closed(ws)).toEqual({ code: 1008, reason: "hello timeout" });
  });

  it("replaces the previous connection when a device reconnects", async () => {
    const url = await start();
    const first = connect(url, deviceHeaders());
    await upgradeResult(first);
    const firstClosed = closed(first);
    const second = connect(url, deviceHeaders());
    expect(await upgradeResult(second)).toBe("open");
    expect(await firstClosed).toEqual({ code: 1000, reason: "replaced" });
  });

  it("drops device sockets when the server closes", async () => {
    const ws = connect(await start(), deviceHeaders());
    await upgradeResult(ws);
    const done = closed(ws);
    await bridge?.close();
    bridge = undefined;
    expect((await done).code).toBe(1006);
  });
});

describe("checkDeviceToken", () => {
  it.each([
    [undefined, undefined, true],
    ["Bearer x", undefined, true],
    [`Bearer ${TOKEN}`, TOKEN, true],
    [`bearer ${TOKEN}`, TOKEN, true],
    [TOKEN, TOKEN, true],
    [undefined, TOKEN, false],
    ["Bearer s3cre", TOKEN, false],
  ])("authorization %s with token %s -> %s", (header, token, expected) => {
    expect(checkDeviceToken(header, token)).toBe(expected);
  });
});
