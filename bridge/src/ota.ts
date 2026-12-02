import type { IncomingMessage, ServerResponse } from "node:http";
import type { Config } from "./config.js";
import { identifyDevice } from "./device-identity.js";
import type { Logger } from "./logger.js";

/** Path the device's WebSocket connects to (advertised in the OTA reply). */
export const WEBSOCKET_PATH = "/bmo/v1/";
/** xiaozhi WebSocket protocol version we speak: JSON control + raw Opus binary frames. */
export const PROTOCOL_VERSION = 1;

const MAX_BODY_BYTES = 16 * 1024;

export type OtaConfig = Pick<Config, "port" | "publicHost" | "deviceToken" | "allowedDevices">;

export interface OtaReply {
  websocket: { url: string; token: string; version: number };
  server_time: { timestamp: number; timezone_offset: number };
  firmware?: { version: string; url: string };
}

/** Subset of the device's system-info JSON (the OTA request body) that we use. */
export interface DeviceInfo {
  firmwareVersion: string | undefined;
  board: string | undefined;
}

export function parseDeviceInfo(body: string): DeviceInfo {
  try {
    const json: unknown = JSON.parse(body);
    const obj = (v: unknown): Record<string, unknown> | undefined =>
      typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined;
    const str = (v: unknown) => (typeof v === "string" ? v : undefined);
    const root = obj(json);
    return {
      firmwareVersion: str(obj(root?.application)?.version),
      board: str(obj(root?.board)?.type) ?? str(obj(root?.board)?.name),
    };
  } catch {
    return { firmwareVersion: undefined, board: undefined };
  }
}

/**
 * Build the reply to the firmware's boot-time OTA check. There is no `activation` section, so the
 * device skips cloud binding and goes straight to our WebSocket. The token and protocol version
 * are always sent because the device persists these keys and would otherwise keep stale values.
 * `firmware.version` echoes the device's own version so it never sees an "upgrade".
 */
export function buildOtaReply(config: OtaConfig, device: DeviceInfo, now = new Date()): OtaReply {
  const reply: OtaReply = {
    websocket: {
      url: `ws://${formatHost(config.publicHost)}:${String(config.port)}${WEBSOCKET_PATH}`,
      token: config.deviceToken ?? "",
      version: PROTOCOL_VERSION,
    },
    server_time: {
      timestamp: now.getTime(),
      // Minutes east of UTC; the firmware adds this to the timestamp to get local time.
      timezone_offset: -now.getTimezoneOffset(),
    },
  };
  if (device.firmwareVersion) {
    reply.firmware = { version: device.firmwareVersion, url: "" };
  }
  return reply;
}

function formatHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function readBody(req: IncomingMessage, limit: number): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      // Keep draining past the limit (so a 413 can still be sent) but stop buffering.
      if (size <= limit) chunks.push(chunk);
    });
    req.on("end", () => {
      resolve(size > limit ? undefined : Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(data),
  });
  res.end(data);
}

export async function handleOta(
  req: IncomingMessage,
  res: ServerResponse,
  config: OtaConfig,
  logger: Logger,
): Promise<void> {
  const id = identifyDevice(req.headers, config.allowedDevices);
  if (!id.ok) {
    logger.warn({ deviceId: id.deviceId, clientId: id.clientId }, `ota: ${id.error}`);
    sendJson(res, id.status, { error: id.error });
    return;
  }
  const { deviceId: mac, clientId } = id;

  const body = req.method === "POST" ? await readBody(req, MAX_BODY_BYTES) : "";
  if (body === undefined) {
    sendJson(res, 413, { error: "body_too_large" });
    return;
  }
  const device = parseDeviceInfo(body);
  logger.info(
    {
      deviceId: mac,
      clientId,
      board: device.board,
      firmwareVersion: device.firmwareVersion,
      userAgent: req.headers["user-agent"],
    },
    "ota: device checked in",
  );
  sendJson(res, 200, buildOtaReply(config, device));
}
