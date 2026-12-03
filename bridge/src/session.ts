import type { RawData } from "ws";
import { WebSocket } from "ws";
import type { DeviceConnection } from "./device-socket.js";
import type { Logger } from "./logger.js";
import type { AudioTap } from "./recorder.js";
import {
  readDeviceMessage,
  type AbortMessage,
  type DeviceMessage,
  type ListenMessage,
  type ServerMessage,
} from "./protocol.js";

export type ListenMode = NonNullable<ListenMessage["mode"]>;
export type SessionState = "idle" | "listening";

/** One utterance worth of uplink audio: raw Opus packets as the device sent them (16 kHz, 60 ms). */
export interface Utterance {
  readonly mode: ListenMode | undefined;
  readonly frames: readonly Buffer[];
  /** `listen_stop`: the device ended it (manual mode). `endpoint`: the bridge ended it (VAD, #85). */
  readonly reason: "listen_stop" | "endpoint";
  /** True if frames past `maxUtteranceFrames` were dropped. */
  readonly truncated: boolean;
  /**
   * How long the endpointer waited after the user stopped speaking before ending the utterance
   * (its silence timeout). Unset when the device ended it.
   */
  readonly endpointDelayMs?: number;
}

type Handler<A extends unknown[]> = (session: DeviceSession, ...args: A) => void | Promise<void>;

export interface SessionHandlers {
  onListenStart?: Handler<[mode: ListenMode | undefined]>;
  onWakeWord?: Handler<[text: string | undefined]>;
  /** Every uplink frame while listening, for streaming consumers such as VAD. */
  onAudioFrame?: Handler<[frame: Buffer]>;
  onUtterance?: Handler<[utterance: Utterance]>;
  onAbort?: Handler<[reason: AbortMessage["reason"]]>;
  onMcp?: Handler<[payload: Record<string, unknown>]>;
  onClose?: Handler<[]>;
}

export interface SessionOptions {
  /** Cap on buffered frames per utterance. Default 1000 (60 s at 60 ms per frame). */
  maxUtteranceFrames?: number;
  /** Sees all uplink and downlink audio, e.g. a SessionRecorder (RECORD_DIR). */
  tap?: AudioTap;
}

const DEFAULT_MAX_UTTERANCE_FRAMES = 1000;

/**
 * Per-connection state for a device that finished the hello handshake: routes its JSON messages
 * and binary audio to handlers, tracks listen state and buffers uplink audio per utterance.
 *
 * In `auto` and `realtime` listen modes the firmware streams audio without ever sending
 * `listen stop`, so something else (the VAD, #85) must call `endUtterance()`.
 */
export class DeviceSession {
  readonly deviceId: string;
  readonly sessionId: string;
  readonly logger: Logger;
  private readonly conn: DeviceConnection;
  private readonly handlers: SessionHandlers;
  private readonly maxFrames: number;
  private readonly tap: AudioTap | undefined;
  private _state: SessionState = "idle";
  private _mode: ListenMode | undefined;
  private frames: Buffer[] = [];
  private truncated = false;
  private droppedIdleFrames = 0;
  private closed = false;

  constructor(conn: DeviceConnection, handlers: SessionHandlers, options: SessionOptions = {}) {
    this.conn = conn;
    this.handlers = handlers;
    this.deviceId = conn.deviceId;
    this.sessionId = conn.sessionId;
    this.logger = conn.logger;
    this.maxFrames = options.maxUtteranceFrames ?? DEFAULT_MAX_UTTERANCE_FRAMES;
    this.tap = options.tap;

    conn.ws.on("message", (data: RawData, isBinary: boolean) => {
      if (isBinary) this.onAudio(toBuffer(data));
      else this.onJson(toBuffer(data).toString("utf8"));
    });
    conn.ws.on("close", () => {
      this.onClose();
    });
  }

  get state(): SessionState {
    return this._state;
  }

  /** Sample rate of the device's uplink Opus stream, from its hello (16 kHz). */
  get uplinkSampleRate(): number {
    return this.conn.hello.audio_params.sample_rate;
  }

  get listenMode(): ListenMode | undefined {
    return this._mode;
  }

  /** Number of frames buffered for the current utterance. */
  get bufferedFrames(): number {
    return this.frames.length;
  }

  get isOpen(): boolean {
    return !this.closed && this.conn.ws.readyState === WebSocket.OPEN;
  }

  send(message: ServerMessage): void {
    this.conn.send(message);
  }

  /** Sends one downlink Opus packet (24 kHz, 60 ms). Dropped if the socket is not open. */
  sendAudio(frame: Buffer): void {
    if (!this.isOpen) return;
    this.tap?.downlink(frame);
    this.conn.ws.send(frame, { binary: true });
  }

  /**
   * Hands the buffered audio to `onUtterance` and starts a new buffer. The session keeps
   * listening unless the device sent `listen stop`.
   */
  endUtterance(reason: Utterance["reason"] = "endpoint", endpointDelayMs?: number): void {
    const frames = this.frames;
    const truncated = this.truncated;
    this.frames = [];
    this.truncated = false;
    if (frames.length === 0) {
      this.logger.debug({ reason }, "session: utterance ended with no audio");
      return;
    }
    this.logger.info(
      { reason, frames: frames.length, mode: this._mode, truncated },
      "session: utterance ended",
    );
    this.call("onUtterance", {
      mode: this._mode,
      frames,
      reason,
      truncated,
      ...(endpointDelayMs === undefined ? {} : { endpointDelayMs }),
    });
  }

  /**
   * Drops all but the newest `keepLast` buffered frames, e.g. silence before speech starts. Without
   * this, realtime mode's continuous stream would fill the buffer between utterances.
   */
  trimBuffer(keepLast: number): void {
    if (this.frames.length <= keepLast) return;
    this.frames = keepLast > 0 ? this.frames.slice(-keepLast) : [];
    this.truncated = false;
  }

  close(code = 1000, reason = "bye"): void {
    this.conn.ws.close(code, reason);
  }

  private onJson(text: string) {
    const message = readDeviceMessage(text, this.logger);
    if (message) this.route(message);
  }

  private route(message: DeviceMessage) {
    switch (message.type) {
      case "listen":
        this.onListen(message);
        return;
      case "abort":
        this.logger.info({ reason: message.reason }, "session: abort");
        this.call("onAbort", message.reason);
        return;
      case "mcp":
        this.call("onMcp", message.payload);
        return;
      case "hello":
        this.logger.warn("session: ignoring repeated hello");
        return;
    }
  }

  private onListen(message: ListenMessage) {
    switch (message.state) {
      case "detect":
        this.logger.info({ wakeWord: message.text }, "session: wake word");
        this.call("onWakeWord", message.text);
        return;
      case "start":
        if (this.frames.length > 0) {
          this.logger.debug(
            { frames: this.frames.length },
            "session: listen restarted, discarding",
          );
        }
        this.frames = [];
        this.truncated = false;
        this._state = "listening";
        this._mode = message.mode;
        this.logger.info({ mode: message.mode }, "session: listening");
        this.call("onListenStart", message.mode);
        return;
      case "stop":
        if (this._state !== "listening") {
          this.logger.debug("session: listen stop while idle");
          return;
        }
        this._state = "idle";
        this.endUtterance("listen_stop");
        return;
    }
  }

  private onAudio(frame: Buffer) {
    this.tap?.uplink(frame);
    if (this._state !== "listening") {
      this.droppedIdleFrames++;
      if (this.droppedIdleFrames === 1 || this.droppedIdleFrames % 100 === 0) {
        this.logger.debug(
          { dropped: this.droppedIdleFrames },
          "session: dropping audio while not listening",
        );
      }
      return;
    }
    if (this.frames.length < this.maxFrames) {
      this.frames.push(frame);
    } else if (!this.truncated) {
      this.truncated = true;
      this.logger.warn({ maxFrames: this.maxFrames }, "session: utterance too long, truncating");
    }
    this.call("onAudioFrame", frame);
  }

  private onClose() {
    if (this.closed) return;
    this.closed = true;
    if (this.frames.length > 0) {
      this.logger.debug(
        { frames: this.frames.length },
        "session: closed mid-utterance, discarding",
      );
    }
    this.frames = [];
    this._state = "idle";
    this.call("onClose");
    if (this.tap) {
      const tap = this.tap;
      Promise.resolve()
        .then(() => tap.close())
        .catch((err: unknown) => {
          this.logger.error({ err }, "session: audio tap failed to close");
        });
    }
  }

  /** Runs a handler, logging (not propagating) sync throws and async rejections. */
  private call<K extends keyof SessionHandlers>(
    name: K,
    ...args: Parameters<NonNullable<SessionHandlers[K]>> extends [DeviceSession, ...infer A]
      ? A
      : never
  ) {
    const handler = this.handlers[name] as Handler<unknown[]> | undefined;
    if (!handler) return;
    const fail = (err: unknown) => {
      this.logger.error({ err, handler: name }, "session: handler failed");
    };
    try {
      const result = handler(this, ...args);
      if (result instanceof Promise) result.catch(fail);
    } catch (err) {
      fail(err);
    }
  }
}

function toBuffer(data: RawData): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return data;
}
