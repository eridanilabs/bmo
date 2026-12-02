import { afterEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { createBridgeServer, type BridgeServer } from "../src/server.js";
import { VERSION } from "../src/version.js";

let bridge: BridgeServer | undefined;

afterEach(async () => {
  await bridge?.close();
  bridge = undefined;
});

async function start() {
  bridge = createBridgeServer(
    {
      host: "127.0.0.1",
      port: 0,
      publicHost: "127.0.0.1",
      deviceToken: undefined,
      allowedDevices: undefined,
    },
    createLogger("silent"),
  );
  const addr = await bridge.listen();
  return `http://127.0.0.1:${String(addr.port)}`;
}

describe("bridge server", () => {
  it("answers /healthz", async () => {
    const res = await fetch(`${await start()}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", version: VERSION });
  });

  it("returns 404 for unknown paths", async () => {
    const res = await fetch(`${await start()}/nope`);
    expect(res.status).toBe(404);
  });

  it("rejects listen when the port is taken", async () => {
    const base = await start();
    const port = Number(new URL(base).port);
    const second = createBridgeServer(
      {
        host: "127.0.0.1",
        port,
        publicHost: "127.0.0.1",
        deviceToken: undefined,
        allowedDevices: undefined,
      },
      createLogger("silent"),
    );
    await expect(second.listen()).rejects.toThrow(/EADDRINUSE/);
  });
});
