import { existsSync } from "node:fs";
import { ConfigError, describeConfig, loadConfig } from "./config.js";
import { Endpointer } from "./endpointer.js";
import { createLogger } from "./logger.js";
import { loopbackHandlers } from "./loopback.js";
import { SessionRecorder } from "./recorder.js";
import { WhisperServerStt } from "./speech/stt.js";
import { transcribeHandlers } from "./transcribe.js";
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
if (!config.loopback) {
  await fetch(config.sttUrl, { signal: AbortSignal.timeout(2000) }).catch((err: unknown) => {
    logger.warn(
      { err, sttUrl: config.sttUrl },
      "speech-to-text server not reachable (start it with scripts/whisper-server.sh)",
    );
  });
}

// Until the turn pipeline exists (#31) utterances are transcribed and shown on the device, or with
// LOOPBACK=1 played straight back.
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
    new DeviceSession(
      conn,
      {
        ...(config.loopback ? loopbackHandlers({ endpointer }) : transcribeHandlers({ stt })),
        onListenStart: endpointer.onListenStart,
        onAudioFrame: endpointer.onAudioFrame,
      },
      tap ? { tap } : {},
    );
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
