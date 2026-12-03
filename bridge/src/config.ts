import { networkInterfaces } from "node:os";
import path from "node:path";
import { z } from "zod";

const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;

const MAC_RE = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;

const emptyToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);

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
  STT_URL: z.preprocess(emptyToUndefined, z.url().default("http://127.0.0.1:8080")),
  TTS_URL: z.preprocess(emptyToUndefined, z.url().default("http://127.0.0.1:5000")),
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
  /** whisper.cpp server base URL. */
  sttUrl: string;
  /** Text-to-speech server base URL. */
  ttsUrl: string;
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
  const cwd = opts.cwd ?? process.cwd();
  return {
    port: e.PORT,
    host: e.HOST,
    publicHost: e.PUBLIC_HOST ?? (opts.lanAddress ?? detectLanAddress)(),
    deviceToken: e.DEVICE_TOKEN,
    allowedDevices: e.ALLOWED_DEVICES,
    copilotWorkdir: path.resolve(cwd, e.COPILOT_WORKDIR ?? "."),
    sttUrl: e.STT_URL,
    ttsUrl: e.TTS_URL,
    recordDir: e.RECORD_DIR === undefined ? undefined : path.resolve(cwd, e.RECORD_DIR),
    logLevel: e.LOG_LEVEL,
  };
}

/** Config safe to log: secrets are masked. */
export function describeConfig(config: Config): Record<string, unknown> {
  return { ...config, deviceToken: config.deviceToken ? "***" : "(unset)" };
}
