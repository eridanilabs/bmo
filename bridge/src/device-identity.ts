import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

const MAC_RE = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type IdentityResult =
  | { ok: true; deviceId: string; clientId: string }
  | {
      ok: false;
      status: 400 | 403;
      error: "invalid_device_id" | "invalid_client_id" | "device_not_allowed";
      deviceId: unknown;
      clientId: unknown;
    };

/**
 * Checks the Device-Id (MAC) and Client-Id (UUID) headers the firmware sends on both the OTA
 * request and the WebSocket upgrade, and applies ALLOWED_DEVICES.
 */
export function identifyDevice(
  headers: IncomingHttpHeaders,
  allowedDevices: readonly string[] | undefined,
): IdentityResult {
  const deviceId = headers["device-id"];
  const clientId = headers["client-id"];
  if (typeof deviceId !== "string" || !MAC_RE.test(deviceId)) {
    return { ok: false, status: 400, error: "invalid_device_id", deviceId, clientId };
  }
  if (typeof clientId !== "string" || !UUID_RE.test(clientId)) {
    return { ok: false, status: 400, error: "invalid_client_id", deviceId, clientId };
  }
  const mac = deviceId.toLowerCase();
  if (allowedDevices && !allowedDevices.includes(mac)) {
    return { ok: false, status: 403, error: "device_not_allowed", deviceId: mac, clientId };
  }
  return { ok: true, deviceId: mac, clientId };
}

const digest = (s: string) => createHash("sha256").update(s).digest();

/**
 * Checks the WebSocket Authorization header against DEVICE_TOKEN. The firmware sends
 * `Bearer <token>` when its stored token has no space, and no header when the token is empty.
 * Without a configured token every request passes.
 */
export function checkDeviceToken(
  authorization: string | undefined,
  token: string | undefined,
): boolean {
  if (!token) return true;
  if (!authorization) return false;
  const presented = /^bearer\s+/i.test(authorization)
    ? authorization.replace(/^bearer\s+/i, "")
    : authorization;
  return timingSafeEqual(digest(presented), digest(token));
}
