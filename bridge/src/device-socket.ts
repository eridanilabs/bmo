import { randomUUID } from "node:crypto";
import { STATUS_CODES, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import type { Config } from "./config.js";
import { checkDeviceToken, identifyDevice } from "./device-identity.js";
import type { Logger } from "./logger.js";
import { PROTOCOL_VERSION, WEBSOCKET_PATH } from "./ota.js";
import {
  readDeviceMessage,
  serializeServerMessage,
  type AudioParams,
  type DeviceHello,
  type ServerMessage,
} from "./protocol.js";

/** Downlink (bridge -> device) audio. Piper voices are 22.05/24 kHz; the device resamples. */
export const DOWNLINK_AUDIO: AudioParams = {
  format: "opus",
  sample_rate: 24000,
  channels: 1,
  frame_duration: 60,
};

/** The firmware gives up after 10 s without a server hello; we wait as long for its hello. */
export const HELLO_TIMEOUT_MS = 10_000;

/** Largest frame accepted from the device. Opus frames are ~100-200 bytes; MCP replies can be KBs. */
const MAX_PAYLOAD_BYTES = 256 * 1024;

export type DeviceSocketConfig = Pick<Config, "deviceToken" | "allowedDevices">;

/** A device that finished the hello handshake. */
export interface DeviceConnection {
  readonly ws: WebSocket;
  readonly deviceId: string;
  readonly clientId: string;
  readonly sessionId: string;
  readonly hello: DeviceHello;
  readonly logger: Logger;
  /** Sends a JSON control message. Dropped (with a debug log) if the socket is not open. */
  send(message: ServerMessage): void;
}

/**
 * Called once per connection after the hello exchange. The handler owns the socket from then on
 * and should attach its own `message` listener synchronously.
 */
export type DeviceHandler = (conn: DeviceConnection) => void;

export interface DeviceSocketOptions {
  onDevice?: DeviceHandler;
  helloTimeoutMs?: number;
}

export interface DeviceSocket {
  /** Open connections by device id (one per device; a reconnect replaces the old socket). */
  readonly connections: ReadonlyMap<string, WebSocket>;
  close(): void;
}

function rejectUpgrade(socket: Duplex, status: number, error: string, headers: string[] = []) {
  const body = JSON.stringify({ error });
  socket.end(
    [
      `HTTP/1.1 ${String(status)} ${STATUS_CODES[status] ?? ""}`,
      "Connection: close",
      "Content-Type: application/json",
      `Content-Length: ${String(Buffer.byteLength(body))}`,
      ...headers,
      "",
      body,
    ].join("\r\n"),
  );
}

/** Logs and otherwise ignores traffic until a real session handler exists (#22). */
const logOnly: DeviceHandler = ({ ws, logger }) => {
  ws.on("message", (data: RawData, isBinary: boolean) => {
    if (isBinary) return;
    const message = readDeviceMessage(rawToString(data), logger);
    if (message) logger.debug({ message }, "ws: message (no handler)");
  });
};

function rawToString(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return data.toString("utf8");
}

export function attachDeviceSocket(
  server: Server,
  config: DeviceSocketConfig,
  logger: Logger,
  options: DeviceSocketOptions = {},
): DeviceSocket {
  const onDevice = options.onDevice ?? logOnly;
  const helloTimeoutMs = options.helloTimeoutMs ?? HELLO_TIMEOUT_MS;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES });
  const connections = new Map<string, WebSocket>();

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", (err) => {
      logger.debug({ err }, "ws: socket error during upgrade");
    });
    const path = new URL(req.url ?? "/", "http://bridge.local").pathname;
    if (path !== WEBSOCKET_PATH && path !== WEBSOCKET_PATH.slice(0, -1)) {
      rejectUpgrade(socket, 404, "not_found");
      return;
    }
    const id = identifyDevice(req.headers, config.allowedDevices);
    if (!id.ok) {
      logger.warn({ deviceId: id.deviceId, clientId: id.clientId }, `ws: ${id.error}`);
      rejectUpgrade(socket, id.status, id.error);
      return;
    }
    const { deviceId, clientId } = id;
    if (!checkDeviceToken(req.headers.authorization, config.deviceToken)) {
      logger.warn({ deviceId, clientId }, "ws: bad or missing token");
      rejectUpgrade(socket, 401, "unauthorized", ['WWW-Authenticate: Bearer realm="bmo"']);
      return;
    }
    const version = req.headers["protocol-version"];
    if (version !== undefined && version !== String(PROTOCOL_VERSION)) {
      logger.warn({ deviceId, version }, "ws: unsupported protocol version");
      rejectUpgrade(socket, 400, "unsupported_protocol_version");
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      accept(ws, deviceId, clientId);
    });
  });

  function accept(ws: WebSocket, deviceId: string, clientId: string) {
    const sessionId = randomUUID();
    const log = logger.child({ deviceId, sessionId });

    const previous = connections.get(deviceId);
    if (previous) {
      log.info("ws: device reconnected, closing previous connection");
      previous.close(1000, "replaced");
    }
    connections.set(deviceId, ws);
    log.info({ clientId }, "ws: device connected");

    const helloTimer = setTimeout(() => {
      log.warn("ws: no hello from device, closing");
      ws.close(1008, "hello timeout");
    }, helloTimeoutMs);

    ws.on("error", (err) => {
      log.warn({ err }, "ws: socket error");
    });
    ws.on("close", (code, reason) => {
      if (connections.get(deviceId) === ws) connections.delete(deviceId);
      clearTimeout(helloTimer);
      log.info({ code, reason: reason.toString() }, "ws: device disconnected");
    });

    ws.once("message", (data: RawData, isBinary: boolean) => {
      clearTimeout(helloTimer);
      const message = isBinary ? undefined : readDeviceMessage(rawToString(data), log);
      if (message?.type !== "hello") {
        log.warn({ binary: isBinary, type: message?.type }, "ws: expected hello as first message");
        ws.close(1002, "expected hello");
        return;
      }
      log.info({ features: message.features, uplink: message.audio_params }, "ws: hello received");

      const send = (msg: ServerMessage) => {
        if (ws.readyState !== WebSocket.OPEN) {
          log.debug({ type: msg.type }, "ws: dropping message, socket not open");
          return;
        }
        ws.send(serializeServerMessage(msg));
      };
      send({
        type: "hello",
        transport: "websocket",
        session_id: sessionId,
        audio_params: DOWNLINK_AUDIO,
      });
      onDevice({ ws, deviceId, clientId, sessionId, hello: message, logger: log, send });
    });
  }

  return {
    connections,
    close: () => {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}
