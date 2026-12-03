/**
 * xiaozhi WebSocket protocol (version 1): JSON text frames for control, binary frames for raw Opus.
 * Schemas follow the firmware source (main/protocols/*.cc, Application::OnIncomingJson) at the
 * pinned fork revision. See docs/protocol-mapping.md.
 */
import { z } from "zod";
import type { Logger } from "./logger.js";

const sessionId = z.string().optional();

/**
 * The emotion names the firmware knows (`noto_emoji` in xiaozhi-fonts, which `SetEmotion` falls back
 * to). Any other name shows nothing, so the bridge only sends these; the BMO face (#46) draws one
 * expression per name.
 */
export const EMOTIONS = [
  "neutral",
  "happy",
  "laughing",
  "funny",
  "sad",
  "angry",
  "crying",
  "loving",
  "embarrassed",
  "surprised",
  "shocked",
  "thinking",
  "winking",
  "cool",
  "relaxed",
  "delicious",
  "kissy",
  "confident",
  "sleepy",
  "silly",
  "confused",
] as const;
export type Emotion = (typeof EMOTIONS)[number];
const jsonObject = z.record(z.string(), z.unknown());

export const audioParamsSchema = z.object({
  format: z.literal("opus"),
  sample_rate: z.number().int().positive(),
  channels: z.number().int().positive(),
  frame_duration: z.number().int().positive(),
});
export type AudioParams = z.infer<typeof audioParamsSchema>;

// ---- Device -> server ----

export const deviceHelloSchema = z.object({
  type: z.literal("hello"),
  version: z.number().int().optional(),
  transport: z.literal("websocket"),
  features: z.record(z.string(), z.boolean()).optional(),
  audio_params: audioParamsSchema,
});

export const listenSchema = z.object({
  session_id: sessionId,
  type: z.literal("listen"),
  state: z.enum(["start", "stop", "detect"]),
  /** Present with state "start". */
  mode: z.enum(["auto", "manual", "realtime"]).optional(),
  /** Wake word, present with state "detect". */
  text: z.string().optional(),
});

export const abortSchema = z.object({
  session_id: sessionId,
  type: z.literal("abort"),
  reason: z.literal("wake_word_detected").optional(),
});

export const mcpSchema = z.object({
  session_id: sessionId,
  type: z.literal("mcp"),
  /** JSON-RPC 2.0 message. */
  payload: jsonObject,
});

export const deviceMessageSchema = z.discriminatedUnion("type", [
  deviceHelloSchema,
  listenSchema,
  abortSchema,
  mcpSchema,
]);
export type DeviceMessage = z.infer<typeof deviceMessageSchema>;
export type DeviceHello = z.infer<typeof deviceHelloSchema>;
export type ListenMessage = z.infer<typeof listenSchema>;
export type AbortMessage = z.infer<typeof abortSchema>;
export type McpMessage = z.infer<typeof mcpSchema>;

const DEVICE_TYPES = new Set<string>(deviceMessageSchema.options.map((o) => o.shape.type.value));

// ---- Server -> device ----

export const serverHelloSchema = z.object({
  type: z.literal("hello"),
  transport: z.literal("websocket"),
  session_id: z.string().min(1),
  audio_params: audioParamsSchema,
});

export const sttSchema = z.object({
  session_id: sessionId,
  type: z.literal("stt"),
  text: z.string(),
});

export const llmSchema = z.object({
  session_id: sessionId,
  type: z.literal("llm"),
  emotion: z.enum(EMOTIONS),
  text: z.string().optional(),
  /**
   * BMO extension: a short caption for what Copilot is doing ("Finding files"), sent with
   * `thinking` while it works. Stock firmware ignores it; the BMO face shows it (#53).
   */
  status: z.string().optional(),
});

export const ttsSchema = z.discriminatedUnion("state", [
  z.object({ session_id: sessionId, type: z.literal("tts"), state: z.literal("start") }),
  z.object({ session_id: sessionId, type: z.literal("tts"), state: z.literal("stop") }),
  z.object({
    session_id: sessionId,
    type: z.literal("tts"),
    state: z.literal("sentence_start"),
    text: z.string(),
  }),
]);

export const alertSchema = z.object({
  type: z.literal("alert"),
  status: z.string(),
  message: z.string(),
  emotion: z.enum(EMOTIONS),
});

export const systemSchema = z.object({
  type: z.literal("system"),
  command: z.literal("reboot"),
});

export const customSchema = z.object({
  type: z.literal("custom"),
  payload: jsonObject,
});

export const serverMessageSchema = z.union([
  serverHelloSchema,
  sttSchema,
  llmSchema,
  ttsSchema,
  mcpSchema,
  alertSchema,
  systemSchema,
  customSchema,
]);
export type ServerMessage = z.infer<typeof serverMessageSchema>;
export type ServerHello = z.infer<typeof serverHelloSchema>;
export type TtsMessage = z.infer<typeof ttsSchema>;

// ---- Parse / serialize ----

export type ParseResult =
  | { ok: true; message: DeviceMessage }
  /** Not JSON, or JSON without a string `type`. */
  | { ok: false; reason: "malformed"; error: string }
  /** Valid JSON with a `type` we don't handle; log and ignore. */
  | { ok: false; reason: "unknown_type"; type: string }
  /** A known `type` whose fields don't match the schema. */
  | { ok: false; reason: "invalid"; type: string; error: string };

/** Parse a text frame from the device. Never throws. */
export function parseDeviceMessage(data: string): ParseResult {
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch (err) {
    return { ok: false, reason: "malformed", error: (err as Error).message };
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    return { ok: false, reason: "malformed", error: "not a JSON object" };
  }
  const type = (json as Record<string, unknown>).type;
  if (typeof type !== "string") {
    return { ok: false, reason: "malformed", error: "missing string field: type" };
  }
  if (!DEVICE_TYPES.has(type)) {
    return { ok: false, reason: "unknown_type", type };
  }
  const parsed = deviceMessageSchema.safeParse(json);
  if (!parsed.success) {
    return { ok: false, reason: "invalid", type, error: z.prettifyError(parsed.error) };
  }
  return { ok: true, message: parsed.data };
}

/** Validate and encode a message for the device. Throws on an invalid message (a bridge bug). */
export function serializeServerMessage(message: ServerMessage): string {
  return JSON.stringify(serverMessageSchema.parse(message));
}

/**
 * Parse a device text frame, logging anything we can't use. Bad or unknown frames are dropped,
 * never fatal: the firmware may add message types we don't know yet.
 */
export function readDeviceMessage(data: string, logger: Logger): DeviceMessage | undefined {
  const result = parseDeviceMessage(data);
  if (result.ok) return result.message;
  const frame = data.length > 200 ? `${data.slice(0, 200)}…` : data;
  if (result.reason === "unknown_type") {
    logger.info({ type: result.type, frame }, "protocol: ignoring unknown message type");
  } else {
    logger.warn({ ...result, frame }, "protocol: dropping bad message");
  }
  return undefined;
}
