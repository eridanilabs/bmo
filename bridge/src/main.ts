import { existsSync } from "node:fs";
import { ConfigError, describeConfig, loadConfig } from "./config.js";
import { Endpointer } from "./endpointer.js";
import { createLogger } from "./logger.js";
import { loopbackHandlers } from "./loopback.js";
import { SessionRecorder } from "./recorder.js";
import { EchoBrain } from "./brain.js";
import { WhisperServerStt } from "./speech/stt.js";
import { PiperHttpTts } from "./speech/tts.js";
import { turnHandlers } from "./turn.js";
import { DOWNLINK_AUDIO } from "./device-socket.js";
import { createBridgeServer } from "./server.js";
import { DeviceSession } from "./session.js";
import { VERSION } from "./version.js";

const envFile = process.env.ENV_FILE ?? ".env";
if (existsSync(envFile)) process.loadEnvFile(envFile);

let config;
try {
  config = loadConfig();
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}

const logger = createLogger(config.logLevel);
logger.info({ version: VERSION, config: describeConfig(config) }, "starting bmo bridge");
if (config.loopback) logger.info("loopback mode: utterances are played back to the device");
if (!config.deviceToken) {
  logger.warn("DEVICE_TOKEN is not set: any device on the network can connect");
}

const stt = new WhisperServerStt({ url: config.sttUrl, timeoutMs: config.sttTimeoutMs });
const tts = new PiperHttpTts({
  url: config.ttsUrl,
  timeoutMs: config.ttsTimeoutMs,
  ...(config.ttsVoice ? { voice: config.ttsVoice } : {}),
});
// Until Copilot is wired in (#36), BMO repeats what it heard.
const brain = new EchoBrain();

const warnIfDown = (url: string, what: string, script: string) =>
  fetch(url, { signal: AbortSignal.timeout(2000) }).then(
    () => undefined,
    (err: unknown) => {
      logger.warn({ err, url }, `${what} server not reachable (start it with ${script})`);
    },
  );
if (!config.loopback) {
  await Promise.all([
    warnIfDown(config.sttUrl, "speech-to-text", "scripts/whisper-server.sh"),
    warnIfDown(
      new URL("voices", `${config.ttsUrl}/`).href,
      "text-to-speech",
      "scripts/piper-server.sh",
    ),
  ]);
}

// LOOPBACK=1 plays each utterance straight back instead of answering it.
const bridge = createBridgeServer(config, logger, {
  onDevice: (conn) => {
    const { recordDir } = config;
    const tap = recordDir
      ? new SessionRecorder({
          dir: recordDir,
          deviceId: conn.deviceId,
          sessionId: conn.sessionId,
          uplinkSampleRate: conn.hello.audio_params.sample_rate,
          downlinkSampleRate: DOWNLINK_AUDIO.sample_rate,
          logger: conn.logger,
        })
      : undefined;
    const endpointer = new Endpointer(config.endpointer);
    const handlers = config.loopback
      ? {
          ...loopbackHandlers({ endpointer }),
          onListenStart: endpointer.onListenStart,
          onAudioFrame: endpointer.onAudioFrame,
        }
      : turnHandlers({ stt, tts, brain, endpointer });
    new DeviceSession(conn, handlers, tap ? { tap } : {});
  },
});
const addr = await bridge.listen();
logger.info({ address: addr.address, port: addr.port }, "listening");

let stopping = false;
const shutdown = (signal: string) => {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, "shutting down");
  bridge.close().then(
    () => process.exit(0),
    (err: unknown) => {
      logger.error({ err }, "error during shutdown");
      process.exit(1);
    },
  );
};
process.on("SIGINT", () => {
  shutdown("SIGINT");
});
process.on("SIGTERM", () => {
  shutdown("SIGTERM");
});
