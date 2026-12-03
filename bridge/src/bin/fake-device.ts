/**
 * Plays a WAV file to the bridge as if it came from the BMO board, prints what the bridge sends
 * back and saves the reply audio. See "Fake device" in bridge/README.md.
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { FRAME_DURATION_MS, UPLINK_SAMPLE_RATE, frameSamples } from "../audio/opus.js";
import { resampleLinear } from "../audio/resample.js";
import { pcmToWav, wavToPcm } from "../audio/wav.js";
import { FAKE_DEVICE_ID, FakeDevice, requestOta } from "../fake-device.js";
import { CONFIRM_STATUS } from "../turn.js";

const USAGE = `Usage: npm run fake-device -- --wav <file> [options]

  --wav <file>        Speech to send (any 16-bit PCM WAV; converted to 16 kHz mono)
  --answer <file>     Speech to answer BMO's next yes-or-no question with (repeatable, in order).
                      Without one left, the question is left to time out
  --out <file>        Where to save the reply audio (default: reply.wav)
  --bridge <url>      Bridge base URL (default: http://127.0.0.1:8000)
  --mode <mode>       manual | auto | realtime (default: manual)
  --device-id <mac>   Device-Id header (default: ${FAKE_DEVICE_ID}); must be in ALLOWED_DEVICES
  --client-id <uuid>  Client-Id header (default: random)
  --tail <ms>         Silence streamed after the WAV in auto/realtime mode (default: 1500)
  --timeout <s>       How long to wait for a reply (default: 30)
  --fast              Send audio as fast as possible instead of in real time
  -h, --help          Show this help

Received JSON messages are printed to stdout, one per line; progress goes to stderr.`;

const MODES = ["manual", "auto", "realtime"] as const;
type Mode = (typeof MODES)[number];

// npm runs scripts from the package root; resolve the user's paths against where they ran npm.
const cwd = process.env.INIT_CWD ?? process.cwd();
const log = (msg: string) => {
  process.stderr.write(`fake-device: ${msg}\n`);
};

function fail(msg: string): never {
  log(msg);
  process.exit(1);
}

function parse() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        wav: { type: "string" },
        answer: { type: "string", multiple: true, default: [] },
        out: { type: "string", default: "reply.wav" },
        bridge: { type: "string", default: "http://127.0.0.1:8000" },
        mode: { type: "string", default: "manual" },
        "device-id": { type: "string", default: FAKE_DEVICE_ID },
        "client-id": { type: "string" },
        tail: { type: "string", default: "1500" },
        timeout: { type: "string", default: "30" },
        fast: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    fail(`${(err as Error).message}\n\n${USAGE}`);
  }
  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    process.exit(0);
  }
  if (!values.wav) fail(`--wav is required\n\n${USAGE}`);
  if (!(MODES as readonly string[]).includes(values.mode)) fail(`bad --mode: ${values.mode}`);
  const number = (name: string, v: string) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) fail(`bad --${name}: ${v}`);
    return n;
  };
  return {
    wav: path.resolve(cwd, values.wav),
    answers: values.answer.map((f) => path.resolve(cwd, f)),
    out: path.resolve(cwd, values.out),
    bridge: values.bridge,
    mode: values.mode as Mode,
    deviceId: values["device-id"].toLowerCase(),
    clientId: values["client-id"],
    tailMs: number("tail", values.tail),
    timeoutMs: number("timeout", values.timeout) * 1000,
    fast: values.fast,
  };
}

/** Reads a WAV as 16 kHz mono, the format the board's mic produces. */
async function loadSpeech(file: string): Promise<Int16Array> {
  const { pcm, sampleRate, channels } = wavToPcm(await readFile(file));
  let mono = pcm;
  if (channels > 1) {
    mono = new Int16Array(Math.floor(pcm.length / channels));
    for (let i = 0; i < mono.length; i++) {
      let sum = 0;
      for (let c = 0; c < channels; c++) sum += pcm[i * channels + c] ?? 0;
      mono[i] = Math.round(sum / channels);
    }
  }
  return resampleLinear(mono, sampleRate, UPLINK_SAMPLE_RATE);
}

async function main() {
  const args = parse();
  const speech = await loadSpeech(args.wav);
  log(`loaded ${args.wav} (${(speech.length / UPLINK_SAMPLE_RATE).toFixed(2)} s)`);
  const answers = await Promise.all(args.answers.map(loadSpeech));

  const identity = {
    deviceId: args.deviceId,
    ...(args.clientId ? { clientId: args.clientId } : {}),
  };
  const ota = await requestOta(args.bridge, identity);
  log(`OTA ok, connecting to ${ota.websocket.url}`);
  const device = await FakeDevice.connect({
    url: ota.websocket.url,
    token: ota.websocket.token,
    protocolVersion: ota.websocket.version,
    ...identity,
  });
  log(`connected, session ${device.sessionId}`);
  process.on("SIGINT", () => {
    log("interrupted");
    void device.close().then(() => process.exit(130));
  });

  const pace = args.fast ? { paceMs: 0 } : {};
  const say = async (pcm: Int16Array) => {
    device.listenStart(args.mode);
    const sent = await device.streamPcm(pcm, pace);
    if (args.mode === "manual") {
      device.listenStop();
    } else {
      // The real board keeps streaming the mic; give server-side end-of-speech detection silence.
      const tailFrames = Math.ceil(args.tailMs / FRAME_DURATION_MS);
      await device.streamPcm(new Int16Array(tailFrames * frameSamples(UPLINK_SAMPLE_RATE)), pace);
    }
    return sent;
  };

  // A question is a `tts stop` followed by the "Yes or no?" face, so the reply is only over once a
  // `tts stop` isn't followed by one.
  let settle: NodeJS.Timeout | undefined;
  const replied = new Promise<void>((resolve) => {
    device.onMessage((m) => {
      process.stdout.write(`${JSON.stringify(m)}\n`);
      if (m.type === "tts" && m.state === "stop") {
        clearTimeout(settle);
        settle = setTimeout(resolve, 500);
      } else if (m.type === "llm" && m.status === CONFIRM_STATUS) {
        clearTimeout(settle);
        const answer = answers.shift();
        if (!answer) {
          log("BMO asked a question and there's no --answer left; waiting for it to give up");
          return;
        }
        log("answering BMO's question");
        say(answer).catch((err: unknown) => {
          log(`answer failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
    });
  });

  const frames = await say(speech);
  log(
    `sent ${String(frames)} frames, waiting up to ${String(args.timeoutMs / 1000)} s for a reply`,
  );

  let timer: NodeJS.Timeout | undefined;
  const outcome = await Promise.race([
    replied.then(() => "reply" as const),
    device.closed.then(() => "closed" as const),
    new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        resolve("timeout");
      }, args.timeoutMs);
    }),
  ]);
  clearTimeout(timer);
  clearTimeout(settle);
  if (outcome === "closed") log("bridge closed the connection");
  if (outcome === "timeout") log("no reply (tts stop) before the timeout");

  if (device.downlink.length > 0) {
    const { pcm, sampleRate } = device.downlinkPcm();
    await writeFile(args.out, pcmToWav(pcm, sampleRate));
    log(`saved ${(pcm.length / sampleRate).toFixed(2)} s of reply audio to ${args.out}`);
  } else {
    log("no reply audio received");
  }
  await device.close();
}

main().catch((err: unknown) => {
  fail(err instanceof Error ? err.message : String(err));
});
