import { afterEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { buildOtaReply, parseDeviceInfo, type OtaConfig } from "../src/ota.js";
import { createBridgeServer, type BridgeServer } from "../src/server.js";

const MAC = "28:84:85:a2:4d:68";
const UUID = "4f1c2b3a-1d2e-4f5a-8b6c-7d8e9f0a1b2c";
const SYSTEM_INFO = JSON.stringify({
  version: 2,
  mac_address: MAC,
  uuid: UUID,
  application: { name: "xiaozhi", version: "2.6.0" },
  board: { type: "esp32-s3-touch-lcd-4b", name: "esp32-s3-touch-lcd-4b" },
});

const baseConfig: OtaConfig = {
  port: 8000,
  publicHost: "10.0.0.28",
  deviceToken: "0123456789abcdef",
  allowedDevices: undefined,
};

describe("buildOtaReply", () => {
  const now = new Date("2026-12-02T12:00:00Z");

  it("points the device at our WebSocket with token, protocol version and no activation", () => {
    const reply = buildOtaReply(baseConfig, parseDeviceInfo(SYSTEM_INFO), now);
    expect(reply).toEqual({
      websocket: { url: "ws://10.0.0.28:8000/bmo/v1/", token: "0123456789abcdef", version: 1 },
      server_time: { timestamp: now.getTime(), timezone_offset: -now.getTimezoneOffset() },
      firmware: { version: "2.6.0", url: "" },
    });
    expect(reply).not.toHaveProperty("activation");
    expect(reply).not.toHaveProperty("mqtt");
  });

  it("sends an empty token when auth is off so a stale stored token is cleared", () => {
    const reply = buildOtaReply({ ...baseConfig, deviceToken: undefined }, parseDeviceInfo(""));
    expect(reply.websocket.token).toBe("");
  });

  it("omits the firmware section when the device version is unknown", () => {
    expect(buildOtaReply(baseConfig, parseDeviceInfo("not json"))).not.toHaveProperty("firmware");
  });

  it("brackets IPv6 hosts", () => {
    const reply = buildOtaReply({ ...baseConfig, publicHost: "fe80::1" }, parseDeviceInfo(""));
    expect(reply.websocket.url).toBe("ws://[fe80::1]:8000/bmo/v1/");
  });
});

describe("OTA endpoint", () => {
  let bridge: BridgeServer | undefined;

  afterEach(async () => {
    await bridge?.close();
    bridge = undefined;
  });

  async function start(overrides: Partial<OtaConfig> = {}) {
    bridge = createBridgeServer(
      { host: "127.0.0.1", ...baseConfig, port: 0, ...overrides },
      createLogger("silent"),
    );
    const addr = await bridge.listen();
    return `http://127.0.0.1:${String(addr.port)}/bmo/ota/`;
  }

  const deviceHeaders = { "device-id": MAC, "client-id": UUID, "content-type": "application/json" };

  it("returns the reply as JSON for a POST with system info", async () => {
    const res = await fetch(await start(), {
      method: "POST",
      headers: deviceHeaders,
      body: SYSTEM_INFO,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      websocket: { token: "0123456789abcdef", version: 1 },
      firmware: { version: "2.6.0", url: "" },
    });
  });

  it("accepts GET and the path without a trailing slash", async () => {
    const url = (await start()).replace(/\/$/, "");
    const res = await fetch(url, { headers: deviceHeaders });
    expect(res.status).toBe(200);
  });

  it.each([
    [{ "client-id": UUID }, "invalid_device_id"],
    [{ "device-id": "not-a-mac", "client-id": UUID }, "invalid_device_id"],
    [{ "device-id": MAC }, "invalid_client_id"],
  ])("rejects bad identity headers %o", async (headers, error) => {
    const res = await fetch(await start(), { method: "POST", headers, body: "{}" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error });
  });

  it("enforces ALLOWED_DEVICES (case-insensitively)", async () => {
    const url = await start({ allowedDevices: ["aa:bb:cc:dd:ee:ff"] });
    const denied = await fetch(url, { method: "POST", headers: deviceHeaders, body: "{}" });
    expect(denied.status).toBe(403);

    await bridge?.close();
    const url2 = await start({ allowedDevices: [MAC] });
    const allowed = await fetch(url2, {
      method: "POST",
      headers: { ...deviceHeaders, "device-id": MAC.toUpperCase() },
      body: "{}",
    });
    expect(allowed.status).toBe(200);
  });

  it("rejects oversized bodies", async () => {
    const res = await fetch(await start(), {
      method: "POST",
      headers: deviceHeaders,
      body: "x".repeat(32 * 1024),
    });
    expect(res.status).toBe(413);
  });

  it("rejects other methods", async () => {
    const res = await fetch(await start(), { method: "PUT", headers: deviceHeaders });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, POST");
  });
});
