import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { DeviceConnection } from "../src/device-socket.js";
import { createLogger } from "../src/logger.js";
import type { ServerMessage } from "../src/protocol.js";
import { createBridgeServer, type BridgeServer } from "../src/server.js";
import { DeviceSession, type SessionHandlers, type Utterance } from "../src/session.js";

/** Just enough of a ws.WebSocket for DeviceSession. */
class FakeWs extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  readonly binary: Buffer[] = [];
  send(data: Buffer) {
    this.binary.push(data);
  }
  close() {
    this.readyState = WebSocket.CLOSED;
    this.emit("close", 1000, Buffer.from(""));
  }
  json(message: object) {
    this.emit("message", Buffer.from(JSON.stringify(message)), false);
  }
  audio(...frames: string[]) {
    for (const f of frames) this.emit("message", Buffer.from(f), true);
  }
}

function setup(handlers: SessionHandlers = {}, maxUtteranceFrames?: number) {
  const ws = new FakeWs();
  const sent: ServerMessage[] = [];
  const conn: DeviceConnection = {
    ws: ws as unknown as WebSocket,
    deviceId: "28:84:85:a2:4d:68",
    clientId: "4f1c2b3a-1d2e-4f5a-8b6c-7d8e9f0a1b2c",
    sessionId: "s1",
    hello: {
      type: "hello",
      transport: "websocket",
      audio_params: { format: "opus", sample_rate: 16000, channels: 1, frame_duration: 60 },
    },
    logger: createLogger("silent"),
    send: (m) => sent.push(m),
  };
  const session = new DeviceSession(
    conn,
    handlers,
    maxUtteranceFrames ? { maxUtteranceFrames } : {},
  );
  return { ws, session, sent };
}

const text = (u: Utterance) => u.frames.map((f) => f.toString()).join("");

describe("DeviceSession routing", () => {
  it("buffers audio between listen start and stop (manual mode)", () => {
    const onListenStart = vi.fn();
    const onUtterance = vi.fn();
    const { ws, session } = setup({ onListenStart, onUtterance });

    ws.audio("x"); // before listening: dropped
    ws.json({ session_id: "s1", type: "listen", state: "start", mode: "manual" });
    expect(session.state).toBe("listening");
    expect(onListenStart).toHaveBeenCalledWith(session, "manual");
    ws.audio("a", "b", "c");
    ws.json({ session_id: "s1", type: "listen", state: "stop" });

    expect(session.state).toBe("idle");
    expect(onUtterance).toHaveBeenCalledOnce();
    const [, utterance] = onUtterance.mock.calls[0] as [DeviceSession, Utterance];
    expect(utterance).toMatchObject({ mode: "manual", reason: "listen_stop", truncated: false });
    expect(text(utterance)).toBe("abc");
  });

  it("streams frames and lets the bridge end utterances in realtime mode", () => {
    const onAudioFrame = vi.fn();
    const utterances: Utterance[] = [];
    const { ws, session } = setup({
      onAudioFrame,
      onUtterance: (_, u) => {
        utterances.push(u);
      },
    });

    ws.json({ type: "listen", state: "start", mode: "realtime" });
    ws.audio("a", "b");
    session.endUtterance();
    ws.audio("c");
    session.endUtterance();
    session.endUtterance(); // nothing buffered: no callback

    expect(onAudioFrame).toHaveBeenCalledTimes(3);
    expect(session.state).toBe("listening");
    expect(utterances.map(text)).toEqual(["ab", "c"]);
    expect(utterances[0]).toMatchObject({ mode: "realtime", reason: "endpoint" });
  });

  it("restarts the buffer when listen start repeats", () => {
    const onUtterance = vi.fn();
    const { ws } = setup({ onUtterance });
    ws.json({ type: "listen", state: "start", mode: "auto" });
    ws.audio("stale");
    ws.json({ type: "listen", state: "start", mode: "auto" });
    ws.audio("fresh");
    ws.json({ type: "listen", state: "stop" });
    expect(text((onUtterance.mock.calls[0] as [DeviceSession, Utterance])[1])).toBe("fresh");
  });

  it("caps utterance length and flags truncation", () => {
    const onUtterance = vi.fn();
    const { ws } = setup({ onUtterance }, 2);
    ws.json({ type: "listen", state: "start", mode: "manual" });
    ws.audio("a", "b", "c", "d");
    ws.json({ type: "listen", state: "stop" });
    const [, u] = onUtterance.mock.calls[0] as [DeviceSession, Utterance];
    expect(text(u)).toBe("ab");
    expect(u.truncated).toBe(true);
  });

  it("dispatches wake word, abort and mcp", () => {
    const onWakeWord = vi.fn();
    const onAbort = vi.fn();
    const onMcp = vi.fn();
    const { ws, session } = setup({ onWakeWord, onAbort, onMcp });
    ws.json({ type: "listen", state: "detect", text: "Hi ESP" });
    ws.json({ type: "abort", reason: "wake_word_detected" });
    ws.json({ type: "abort" });
    ws.json({ type: "mcp", payload: { jsonrpc: "2.0", id: 1, result: {} } });
    ws.json({ type: "future", x: 1 }); // ignored
    ws.emit("message", Buffer.from("{bad"), false); // ignored

    expect(onWakeWord).toHaveBeenCalledWith(session, "Hi ESP");
    expect(onAbort.mock.calls).toEqual([
      [session, "wake_word_detected"],
      [session, undefined],
    ]);
    expect(onMcp).toHaveBeenCalledWith(session, { jsonrpc: "2.0", id: 1, result: {} });
  });

  it("discards a partial utterance and notifies once on close", () => {
    const onUtterance = vi.fn();
    const onClose = vi.fn();
    const { ws, session } = setup({ onUtterance, onClose });
    ws.json({ type: "listen", state: "start", mode: "auto" });
    ws.audio("a");
    ws.close();
    ws.emit("close", 1006, Buffer.from(""));
    expect(onUtterance).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
    expect(session.isOpen).toBe(false);
    session.sendAudio(Buffer.from("late"));
    expect(ws.binary).toEqual([]);
  });

  it("keeps routing when a handler throws or rejects", async () => {
    const onWakeWord = vi.fn(() => {
      throw new Error("boom");
    });
    const onAbort = vi.fn(() => Promise.reject(new Error("async boom")));
    const onListenStart = vi.fn();
    const { ws } = setup({ onWakeWord, onAbort, onListenStart });
    ws.json({ type: "listen", state: "detect", text: "Hi ESP" });
    ws.json({ type: "abort" });
    await Promise.resolve();
    ws.json({ type: "listen", state: "start", mode: "auto" });
    expect(onListenStart).toHaveBeenCalledOnce();
  });

  it("sends JSON and binary audio to the device", () => {
    const { session, sent, ws } = setup();
    session.send({ session_id: "s1", type: "tts", state: "start" });
    session.sendAudio(Buffer.from("opus"));
    expect(sent).toEqual([{ session_id: "s1", type: "tts", state: "start" }]);
    expect(ws.binary.map(String)).toEqual(["opus"]);
  });
});

describe("DeviceSession over the bridge server", () => {
  let bridge: BridgeServer | undefined;
  afterEach(async () => {
    await bridge?.close();
    bridge = undefined;
  });

  it("receives an utterance from a connected device", async () => {
    let resolveUtterance: (u: Utterance) => void = () => undefined;
    const got = new Promise<Utterance>((r) => (resolveUtterance = r));
    bridge = createBridgeServer(
      {
        host: "127.0.0.1",
        port: 0,
        publicHost: "127.0.0.1",
        deviceToken: undefined,
        allowedDevices: undefined,
      },
      createLogger("silent"),
      {
        onDevice: (conn) => {
          new DeviceSession(conn, {
            onUtterance: (_, u) => {
              resolveUtterance(u);
            },
          });
        },
      },
    );
    const { port } = await bridge.listen();
    const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/bmo/v1/`, {
      headers: {
        "Protocol-Version": "1",
        "Device-Id": "28:84:85:a2:4d:68",
        "Client-Id": "4f1c2b3a-1d2e-4f5a-8b6c-7d8e9f0a1b2c",
      },
    });
    await new Promise((r) => ws.once("open", r));
    const hello = new Promise((r) => ws.once("message", r));
    ws.send(
      JSON.stringify({
        type: "hello",
        version: 1,
        transport: "websocket",
        audio_params: { format: "opus", sample_rate: 16000, channels: 1, frame_duration: 60 },
      }),
    );
    await hello;
    ws.send(JSON.stringify({ type: "listen", state: "start", mode: "manual" }));
    ws.send(Buffer.from([1, 2, 3]));
    ws.send(Buffer.from([4, 5]));
    ws.send(JSON.stringify({ type: "listen", state: "stop" }));

    const utterance = await got;
    expect(utterance.frames).toEqual([Buffer.from([1, 2, 3]), Buffer.from([4, 5])]);
    ws.terminate();
  });
});
