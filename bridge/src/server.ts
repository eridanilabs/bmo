import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Config } from "./config.js";
import { attachDeviceSocket, type DeviceSocketOptions } from "./device-socket.js";
import type { Logger } from "./logger.js";
import { handleOta, type OtaConfig } from "./ota.js";
import { VERSION } from "./version.js";

export interface BridgeServer {
  readonly server: Server;
  listen(): Promise<AddressInfo>;
  close(): Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(data),
  });
  res.end(data);
}

export function createBridgeServer(
  config: Pick<Config, "host"> & OtaConfig,
  logger: Logger,
  options: DeviceSocketOptions = {},
): BridgeServer {
  const handle = (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://bridge.local");
    logger.debug({ method: req.method, path: url.pathname }, "http request");
    if (req.method === "GET" && url.pathname === "/healthz") {
      sendJson(res, 200, { status: "ok", version: VERSION });
      return;
    }
    if (url.pathname === "/bmo/ota/" || url.pathname === "/bmo/ota") {
      if (req.method === "POST" || req.method === "GET") {
        handleOta(req, res, config, logger).catch((err: unknown) => {
          logger.error({ err }, "ota: request failed");
          if (!res.headersSent) sendJson(res, 500, { error: "internal" });
        });
        return;
      }
      res.setHeader("allow", "GET, POST");
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }
    sendJson(res, 404, { error: "not_found" });
  };

  const server = createServer(handle);
  const devices = attachDeviceSocket(server, config, logger, options);

  return {
    server,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.port, config.host, () => {
          server.off("error", reject);
          resolve(server.address() as AddressInfo);
        });
      }),
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
        devices.close();
        server.closeAllConnections();
      }),
  };
}
