/**
 * A software stand-in for the BMO board: speaks the same OTA + WebSocket (protocol v1) dialogue as
 * the xiaozhi firmware so the bridge can be exercised without hardware. Used by integration tests
 * and the `npm run fake-device` CLI (src/bin/fake-device.ts).
 */
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket, type RawData } from "ws";
import {
  FRAME_DURATION_MS,
  OpusDecoder,
  OpusEncoder,
  UPLINK_SAMPLE_RATE,
  type OpusSampleRate,
} from "./audio/opus.js";
import type { OtaReply } from "./ota.js";
import {
  serverMessageSchema,
  type AbortMessage,
  type ListenMessage,
  type ServerHello,
  type ServerMessage,
} from "./protocol.js";

/** A locally administered MAC, so it never collides with real hardware. */
export const FAKE_DEVICE_ID = "02:b0:00:00:00:01";

export interface FakeDeviceIdentity {
  /** MAC address sent as `Device-Id`. Must be in the bridge's ALLOWED_DEVICES, if set. */
  deviceId?: string;
  /** UUID sent as `Client-Id`. */
  clientId?: string;
}

export interface FakeDeviceOptions extends FakeDeviceIdentity {
  /** WebSocket URL, normally `websocket.url` from the OTA reply. */
  url: string;
  token?: string;
  /** Sent as `Protocol-Version`. Default 1. */
  protocolVersion?: number;
  /** How long to wait for the server hello. Default 10 s, like the firmware. */
  helloTimeoutMs?: number;
}

/** Firmware-identical hello (device AEC on, as in the BMO build). */
export const FAKE_HELLO = {
  type: "hello",
  version: 1,
  features: { mcp: true, aec: true },
  transport: "websocket",
  audio_params: {
    format: "opus",
    sample_rate: UPLINK_SAMPLE_RATE,
    channels: 1,
    frame_duration: FRAME_DURATION_MS,
  },
} as const;

/** Performs the boot-time OTA check the firmware does, returning the bridge's reply. */
export async function requestOta(
  bridgeUrl: string,
  identity: FakeDeviceIdentity = {},
): Promise<OtaReply> {
  const url = new URL("/bmo/ota/", bridgeUrl);
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "device-id": identity.deviceId ?? FAKE_DEVICE_ID,
      "client-id": identity.clientId ?? randomUUID(),
      "user-agent": "bmo-fake-device/1.0",
    },
    body: JSON.stringify({
      application: { name: "xiaozhi", version: "0.0.0-fake" },
      board: { type: "fake-device", name: "fake-device" },
    }),
  });
  if (!res.ok) {
    throw new Error(`OTA ${url.href} failed: HTTP ${String(res.status)} ${await res.text()}`);
  }
  return (await res.json()) as OtaReply;
}

export type Received = ServerMessage | { type: "invalid"; raw: string; error: string };

interface Waiter {
  match: (m: Received) => boolean;
  resolve: (m: Received) => void;
}

export class FakeDevice {
  readonly ws: WebSocket;
  readonly serverHello: ServerHello;
  /** JSON messages from the bridge after the hello, in arrival order. */
  readonly messages: Received[] = [];
  /** Downlink Opus packets, in arrival order. */
  readonly downlink: Buffer[] = [];
  /** Resolves when the socket closes. */
  readonly closed: Promise<{ code: number; reason: string }>;
  /** Last socket error after the hello (the socket closes right after one). */
  error: Error | undefined;
  private readonly listeners = new Set<(m: Received) => void>();
  private waiters: Waiter[] = [];

  private constructor(ws: WebSocket, hello: ServerHello) {
    this.ws = ws;
    this.serverHello = hello;
    ws.on("error", (err) => {
      this.error = err;
    });
    this.closed = new Promise((resolve) => {
      ws.on("close", (code, reason) => {
        resolve({ code, reason: reason.toString() });
      });
    });
    ws.on("message", (data: RawData, isBinary: boolean) => {
      const buf = toBuffer(data);
      if (isBinary) {
        this.downlink.push(buf);
        return;
      }
      this.receive(parseServerMessage(buf.toString("utf8")));
    });
  }

  /** Opens the WebSocket, exchanges hellos and resolves once the bridge's hello arrives. */
  static connect(options: FakeDeviceOptions): Promise<FakeDevice> {
    const headers: Record<string, string> = {
      "Protocol-Version": String(options.protocolVersion ?? 1),
      "Device-Id": options.deviceId ?? FAKE_DEVICE_ID,
      "Client-Id": options.clientId ?? randomUUID(),
    };
    // Same rule as the firmware: no header for an empty token; add "Bearer " if it has no space.
    if (options.token) {
      headers.Authorization = options.token.includes(" ")
        ? options.token
        : `Bearer ${options.token}`;
    }
    const ws = new WebSocket(options.url, { headers });
    const timeoutMs = options.helloTimeoutMs ?? 10_000;

    return new Promise((resolve, reject) => {
      const fail = (err: Error) => {
        clearTimeout(timer);
        ws.terminate();
        reject(err);
      };
      const timer = setTimeout(() => {
        fail(new Error(`no server hello within ${String(timeoutMs)} ms`));
      }, timeoutMs);
      ws.once("unexpected-response", (_req, res) => {
        fail(new Error(`WebSocket upgrade rejected: HTTP ${String(res.statusCode)}`));
      });
      ws.once("error", fail);
      ws.once("close", (code, reason) => {
        fail(new Error(`closed before hello: ${String(code)} ${reason.toString()}`));
      });
      ws.once("open", () => {
        ws.send(JSON.stringify(FAKE_HELLO));
      });
      ws.once("message", (data: RawData, isBinary: boolean) => {
        const msg = isBinary ? undefined : parseServerMessage(toBuffer(data).toString("utf8"));
        if (msg?.type !== "hello") {
          fail(new Error(`expected server hello, got ${JSON.stringify(msg ?? "binary frame")}`));
          return;
        }
        clearTimeout(timer);
        ws.removeAllListeners();
        resolve(new FakeDevice(ws, msg));
      });
    });
  }

  get sessionId(): string {
    return this.serverHello.session_id;
  }

  /** Called for every JSON message after the hello. Returns an unsubscribe function. */
  onMessage(listener: (m: Received) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  sendJson(message: Record<string, unknown>): void {
    this.ws.send(JSON.stringify({ session_id: this.sessionId, ...message }));
  }

  listenStart(mode: NonNullable<ListenMessage["mode"]> = "manual"): void {
    this.sendJson({ type: "listen", state: "start", mode });
  }

  listenStop(): void {
    this.sendJson({ type: "listen", state: "stop" });
  }

  wakeWord(text = "Hey BMO"): void {
    this.sendJson({ type: "listen", state: "detect", text });
  }

  abort(reason?: AbortMessage["reason"]): void {
    this.sendJson(reason ? { type: "abort", reason } : { type: "abort" });
  }

  sendFrame(packet: Buffer): void {
    this.ws.send(packet, { binary: true });
  }

  /**
   * Encodes 16 kHz mono PCM as 60 ms Opus frames and sends them, `paceMs` apart (default: real
   * time, like the device's mic; 0 sends as fast as possible). The last frame is padded with
   * silence. Returns the number of frames sent.
   */
  async streamPcm(pcm: Int16Array, options: { paceMs?: number } = {}): Promise<number> {
    const paceMs = options.paceMs ?? FRAME_DURATION_MS;
    const encoder = new OpusEncoder(UPLINK_SAMPLE_RATE);
    const packets = [...encoder.push(pcm), ...encoder.flush()];
    for (const [i, packet] of packets.entries()) {
      if (this.ws.readyState !== WebSocket.OPEN) return i;
      this.sendFrame(packet);
      if (paceMs > 0) await sleep(paceMs);
    }
    return packets.length;
  }

  /** Number of messages received so far: pass to `waitFor` to only match newer ones. */
  mark(): number {
    return this.messages.length;
  }

  /** Resolves with the first message (at index `since` or later) that matches. */
  waitFor(
    match: (m: Received) => boolean,
    options: { since?: number; timeoutMs?: number } = {},
  ): Promise<Received> {
    const found = this.messages.slice(options.since ?? 0).find(match);
    if (found) return Promise.resolve(found);
    const timeoutMs = options.timeoutMs ?? 5000;
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        match,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new Error(`no matching message within ${String(timeoutMs)} ms`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  /** Decodes all downlink audio so far to mono PCM at the rate the server hello announced. */
  downlinkPcm(): { pcm: Int16Array; sampleRate: number } {
    const sampleRate = this.serverHello.audio_params.sample_rate as OpusSampleRate;
    return { pcm: new OpusDecoder(sampleRate).decodeAll(this.downlink), sampleRate };
  }

  async close(code = 1000, reason = "bye"): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    this.ws.close(code, reason);
    await this.closed;
  }

  private receive(message: Received) {
    this.messages.push(message);
    for (const l of this.listeners) l(message);
    const matched = this.waiters.filter((w) => w.match(message));
    this.waiters = this.waiters.filter((w) => !matched.includes(w));
    for (const w of matched) w.resolve(message);
  }
}

function parseServerMessage(raw: string): Received {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    return { type: "invalid", raw, error: (err as Error).message };
  }
  const parsed = serverMessageSchema.safeParse(json);
  return parsed.success
    ? parsed.data
    : { type: "invalid", raw, error: parsed.error.issues.map((i) => i.message).join("; ") };
}

function toBuffer(data: RawData): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return data;
}
