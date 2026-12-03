import { describe, expect, it, vi } from "vitest";
import { createLogger } from "../src/logger.js";
import {
  parseDeviceMessage,
  readDeviceMessage,
  serializeServerMessage,
  type ServerMessage,
} from "../src/protocol.js";

// Frames as the firmware builds them (protocol.cc, websocket_protocol.cc).
const DEVICE_FRAMES = {
  hello:
    '{"type":"hello","version":1,"features":{"mcp":true,"mcp_20260728":true,"udp_probe":true,"aec":false,"glyph_push":false},"transport":"websocket","audio_params":{"format":"opus","sample_rate":16000,"channels":1,"frame_duration":60}}',
  detect: '{"session_id":"s1","type":"listen","state":"detect","text":"Hi ESP"}',
  start: '{"session_id":"s1","type":"listen","state":"start","mode":"auto"}',
  stop: '{"session_id":"s1","type":"listen","state":"stop"}',
  abort: '{"session_id":"s1","type":"abort","reason":"wake_word_detected"}',
  abortPlain: '{"session_id":"s1","type":"abort"}',
  mcp: '{"session_id":"s1","type":"mcp","payload":{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}}',
};

describe("parseDeviceMessage", () => {
  it.each(Object.entries(DEVICE_FRAMES))("parses the firmware's %s frame", (_, frame) => {
    const result = parseDeviceMessage(frame);
    expect(result).toMatchObject({ ok: true, message: JSON.parse(frame) as object });
  });

  it("accepts messages sent before the session id is known", () => {
    expect(parseDeviceMessage('{"type":"listen","state":"stop"}').ok).toBe(true);
  });

  it.each([
    ["not json", "{nope"],
    ["a non-object", "[1,2]"],
    ["a missing type", '{"state":"start"}'],
  ])("reports %s as malformed", (_, frame) => {
    expect(parseDeviceMessage(frame)).toMatchObject({ ok: false, reason: "malformed" });
  });

  it("reports unknown types separately so they can be ignored", () => {
    expect(parseDeviceMessage('{"type":"goodbye","session_id":"s1"}')).toEqual({
      ok: false,
      reason: "unknown_type",
      type: "goodbye",
    });
  });

  it.each([
    ['{"type":"listen","state":"pause"}', "listen"],
    ['{"type":"hello","transport":"udp","audio_params":{}}', "hello"],
    ['{"type":"mcp","payload":"x"}', "mcp"],
  ])("reports schema violations in %s", (frame, type) => {
    expect(parseDeviceMessage(frame)).toMatchObject({ ok: false, reason: "invalid", type });
  });
});

describe("serializeServerMessage", () => {
  const messages: ServerMessage[] = [
    {
      type: "hello",
      transport: "websocket",
      session_id: "s1",
      audio_params: { format: "opus", sample_rate: 24000, channels: 1, frame_duration: 60 },
    },
    { session_id: "s1", type: "stt", text: "what's in this repo?" },
    { session_id: "s1", type: "llm", emotion: "thinking" },
    { session_id: "s1", type: "llm", emotion: "thinking", status: "Finding files" },
    { session_id: "s1", type: "tts", state: "start" },
    { session_id: "s1", type: "tts", state: "sentence_start", text: "Here's what I found." },
    { session_id: "s1", type: "tts", state: "stop" },
    { session_id: "s1", type: "mcp", payload: { jsonrpc: "2.0", id: 1, method: "tools/list" } },
    { type: "alert", status: "Error", message: "Copilot is unavailable", emotion: "sad" },
    { type: "system", command: "reboot" },
    { type: "custom", payload: { face: "happy" } },
  ];

  it.each(messages.map((m) => [`${m.type}${"state" in m ? `/${m.state}` : ""}`, m]))(
    "round-trips %s",
    (_, message) => {
      expect(JSON.parse(serializeServerMessage(message))).toEqual(message);
    },
  );

  it("throws on a message the device would reject", () => {
    const bad = { session_id: "s1", type: "tts", state: "sentence_start" } as ServerMessage;
    expect(() => serializeServerMessage(bad)).toThrow();
  });

  it("only sends emotion names the firmware can show", () => {
    const llm = { type: "llm", emotion: "robot_2" } as unknown as ServerMessage;
    const alert = {
      type: "alert",
      status: "Error",
      message: "x",
      emotion: "",
    } as unknown as ServerMessage;
    expect(() => serializeServerMessage(llm)).toThrow();
    expect(() => serializeServerMessage(alert)).toThrow();
  });
});

describe("readDeviceMessage", () => {
  it("returns parsed messages and logs dropped ones without throwing", () => {
    const logger = createLogger("silent");
    const info = vi.spyOn(logger, "info");
    const warn = vi.spyOn(logger, "warn");

    expect(readDeviceMessage(DEVICE_FRAMES.stop, logger)).toMatchObject({ type: "listen" });
    expect(readDeviceMessage('{"type":"future_thing"}', logger)).toBeUndefined();
    expect(readDeviceMessage("garbage", logger)).toBeUndefined();

    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ type: "future_thing" }),
      "protocol: ignoring unknown message type",
    );
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "malformed", frame: "garbage" }),
      "protocol: dropping bad message",
    );
  });
});
