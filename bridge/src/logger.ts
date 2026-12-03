import { pino, type Logger } from "pino";
import type { LogLevel } from "./config.js";

export type { Logger };

export function createLogger(level: LogLevel = "info"): Logger {
  return pino({
    name: "bmo-bridge",
    level,
    redact: {
      paths: ["deviceToken", "*.deviceToken", "copilotToken", "*.copilotToken", "token", "*.token"],
      censor: "***",
    },
  });
}
