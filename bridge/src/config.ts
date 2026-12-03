import { networkInterfaces } from "node:os";
import path from "node:path";
import { z } from "zod";
import { DEFAULT_VAD_CONFIG } from "./audio/vad.js";
import {
  DEFAULT_PERMISSION_POLICY,
  PermissionPolicy,
  formatDenyRule,
  parseDenyRules,
  parseKinds,
  type PermissionPolicyConfig,
} from "./copilot/permission-policy.js";
import { DEFAULT_BARGE_IN, type EndpointerConfig } from "./endpointer.js";
import { DEFAULT_CONFIRM_TIMEOUT_MS } from "./turn.js";

const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;

const MAC_RE = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;

const DEFAULT_PREROLL_MS = 300;

const emptyToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);

const ms = (def: number) =>
  z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).max(600_000).default(def));

/** `0`/`1`/`false`/`true`, default off. */
const flag = () =>
  z.preprocess(
    emptyToUndefined,
    z
      .enum(["0", "1", "false", "true"])
      .default("0")
      .transform((v) => v === "1" || v === "true"),
  );

/**
 * A comma-separated list parsed by `parse`, which throws with a message on bad input. Empty means
 * the default, `none` an empty list.
 */
const list = <T>(def: string, parse: (v: string) => T) =>
  z.preprocess(
    emptyToUndefined,
    z
      .string()
      .default(def)
      .transform((v, ctx) => {
        try {
          return parse(v.trim() === "none" ? "" : v);
        } catch (err) {
          ctx.addIssue({ code: "custom", message: (err as Error).message });
          return z.NEVER;
        }
      }),
  );

const envSchema = z.object({
  PORT: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(65535).default(8000)),
  HOST: z.preprocess(emptyToUndefined, z.string().default("0.0.0.0")),
  PUBLIC_HOST: z.preprocess(emptyToUndefined, z.string().optional()),
  DEVICE_TOKEN: z.preprocess(
    emptyToUndefined,
    z.string().min(16, "must be at least 16 characters").optional(),
  ),
  ALLOWED_DEVICES: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .transform((v) =>
        v
          .split(",")
          .map((m) => m.trim().toLowerCase())
          .filter(Boolean),
      )
      .pipe(z.array(z.string().regex(MAC_RE, "must be comma-separated MAC addresses")).min(1))
      .optional(),
  ),
  COPILOT_WORKDIR: z.preprocess(emptyToUndefined, z.string().optional()),
  COPILOT_GITHUB_TOKEN: z.preprocess(emptyToUndefined, z.string().optional()),
  GH_TOKEN: z.preprocess(emptyToUndefined, z.string().optional()),
  GITHUB_TOKEN: z.preprocess(emptyToUndefined, z.string().optional()),
  COPILOT_MODEL: z.preprocess(emptyToUndefined, z.string().optional()),
  PERMISSIONS_ALLOW: list(DEFAULT_PERMISSION_POLICY.allow.join(","), parseKinds),
  PERMISSIONS_ASK: list(DEFAULT_PERMISSION_POLICY.ask.join(","), parseKinds),
  PERMISSIONS_DENY: list(
    DEFAULT_PERMISSION_POLICY.deny.map(formatDenyRule).join(","),
    parseDenyRules,
  ),
  BRAIN: z.preprocess(emptyToUndefined, z.enum(["copilot", "echo"]).default("copilot")),
  STT_URL: z.preprocess(emptyToUndefined, z.url().default("http://127.0.0.1:8080")),
  STT_TIMEOUT_MS: ms(15_000),
  TTS_URL: z.preprocess(emptyToUndefined, z.url().default("http://127.0.0.1:5000")),
  TTS_VOICE: z.preprocess(emptyToUndefined, z.string().optional()),
  TTS_TIMEOUT_MS: ms(15_000),
  VAD_MIN_DB: z.preprocess(
    emptyToUndefined,
    z.coerce.number().min(-100).max(0).default(DEFAULT_VAD_CONFIG.minLevelDb),
  ),
  VAD_MARGIN_DB: z.preprocess(
    emptyToUndefined,
    z.coerce.number().min(0).max(60).default(DEFAULT_VAD_CONFIG.marginDb),
  ),
  VAD_START_MS: ms(DEFAULT_VAD_CONFIG.startMs),
  VAD_SILENCE_MS: ms(DEFAULT_VAD_CONFIG.silenceMs),
  VAD_MAX_SPEECH_MS: ms(DEFAULT_VAD_CONFIG.maxSpeechMs),
  VAD_NO_SPEECH_MS: ms(DEFAULT_VAD_CONFIG.noSpeechMs),
  VAD_PREROLL_MS: ms(DEFAULT_PREROLL_MS),
  BARGE_IN: flag(),
  BARGE_IN_MARGIN_DB: z.preprocess(
    emptyToUndefined,
    z.coerce.number().min(0).max(60).default(DEFAULT_BARGE_IN.marginDb),
  ),
  BARGE_IN_START_MS: ms(DEFAULT_BARGE_IN.startMs),
  CONFIRM_TIMEOUT_MS: ms(DEFAULT_CONFIRM_TIMEOUT_MS),
  LOOPBACK: flag(),
  RECORD_DIR: z.preprocess(emptyToUndefined, z.string().optional()),
  LOG_LEVEL: z.preprocess(emptyToUndefined, z.enum(LOG_LEVELS).default("info")),
});

export type LogLevel = (typeof LOG_LEVELS)[number];

export interface Config {
  /** Port for the HTTP (OTA) and WebSocket server. */
  port: number;
  /** Interface to bind to. */
  host: string;
  /** Host name or IP the device uses to reach the bridge (put into OTA replies). */
  publicHost: string;
  /** Shared secret the device must present. Unset means no auth (local testing only). */
  deviceToken: string | undefined;
  /** Lower-case MAC addresses allowed to connect. Unset means any device. */
  allowedDevices: string[] | undefined;
  /** Absolute directory Copilot sessions run in. */
  copilotWorkdir: string;
  /**
   * GitHub token Copilot authenticates with: `COPILOT_GITHUB_TOKEN`, else `GH_TOKEN`, else
   * `GITHUB_TOKEN`. Unset: the Copilot CLI's logged-in user (needs an OS keychain).
   */
  copilotToken: string | undefined;
  /** Copilot model ID. Unset: Copilot's default. */
  copilotModel: string | undefined;
  /** What answers: GitHub Copilot, or `echo` (repeats the transcript; no Copilot needed). */
  brain: "copilot" | "echo";
  /** Which Copilot permission requests are approved, asked about or declined. */
  permissions: PermissionPolicyConfig;
  /** whisper.cpp server base URL. */
  sttUrl: string;
  /** Per-utterance speech-to-text timeout. */
  sttTimeoutMs: number;
  /** Text-to-speech server base URL. */
  ttsUrl: string;
  /** Piper voice to request. Unset: the server's default voice. */
  ttsVoice: string | undefined;
  /** Per-sentence text-to-speech timeout. */
  ttsTimeoutMs: number;
  /** Server-side end-of-speech detection (auto/realtime listen modes). */
  endpointer: EndpointerConfig;
  /** How long BMO waits for a yes or no after asking (e.g. to run a command) before taking a no. */
  confirmTimeoutMs: number;
  /** Play each utterance straight back to the device instead of answering (audio path test). */
  loopback: boolean;
  /** Absolute directory to save each session's audio to as WAV (debugging). Unset: off. */
  recordDir: string | undefined;
  logLevel: LogLevel;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

/** First non-internal IPv4 address, so a device on the LAN can reach us. */
export function detectLanAddress(): string {
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === "IPv4" && !a.internal) return a.address;
    }
  }
  return "127.0.0.1";
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  opts: { cwd?: string; lanAddress?: () => string } = {},
): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `  ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new ConfigError(`Invalid bridge configuration:\n${details}`);
  }
  const e = parsed.data;
  const permissions = {
    allow: e.PERMISSIONS_ALLOW,
    ask: e.PERMISSIONS_ASK,
    deny: e.PERMISSIONS_DENY,
  };
  try {
    new PermissionPolicy(permissions);
  } catch (err) {
    throw new ConfigError(
      `Invalid bridge configuration:\n  PERMISSIONS_ALLOW/PERMISSIONS_ASK: ${(err as Error).message}`,
    );
  }
  const cwd = opts.cwd ?? process.cwd();
  return {
    port: e.PORT,
    host: e.HOST,
    publicHost: e.PUBLIC_HOST ?? (opts.lanAddress ?? detectLanAddress)(),
    deviceToken: e.DEVICE_TOKEN,
    allowedDevices: e.ALLOWED_DEVICES,
    copilotWorkdir: path.resolve(cwd, e.COPILOT_WORKDIR ?? "."),
    copilotToken: e.COPILOT_GITHUB_TOKEN ?? e.GH_TOKEN ?? e.GITHUB_TOKEN,
    copilotModel: e.COPILOT_MODEL,
    brain: e.BRAIN,
    permissions,
    sttUrl: e.STT_URL,
    sttTimeoutMs: e.STT_TIMEOUT_MS,
    ttsUrl: e.TTS_URL,
    ttsVoice: e.TTS_VOICE,
    ttsTimeoutMs: e.TTS_TIMEOUT_MS,
    endpointer: {
      minLevelDb: e.VAD_MIN_DB,
      marginDb: e.VAD_MARGIN_DB,
      startMs: e.VAD_START_MS,
      silenceMs: e.VAD_SILENCE_MS,
      maxSpeechMs: e.VAD_MAX_SPEECH_MS,
      noSpeechMs: e.VAD_NO_SPEECH_MS,
      prerollMs: e.VAD_PREROLL_MS,
      bargeIn: {
        enabled: e.BARGE_IN,
        marginDb: e.BARGE_IN_MARGIN_DB,
        startMs: e.BARGE_IN_START_MS,
      },
    },
    confirmTimeoutMs: e.CONFIRM_TIMEOUT_MS,
    loopback: e.LOOPBACK,
    recordDir: e.RECORD_DIR === undefined ? undefined : path.resolve(cwd, e.RECORD_DIR),
    logLevel: e.LOG_LEVEL,
  };
}

/** Config safe to log: secrets are masked. */
export function describeConfig(config: Config): Record<string, unknown> {
  return {
    ...config,
    deviceToken: config.deviceToken ? "***" : "(unset)",
    copilotToken: config.copilotToken ? "***" : "(unset)",
  };
}
