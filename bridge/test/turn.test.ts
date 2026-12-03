import { readFileSync } from "node:fs";
import { pino } from "pino";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { DOWNLINK_SAMPLE_RATE } from "../src/audio/opus.js";
import { EnergyVad } from "../src/audio/vad.js";
import { wavToPcm } from "../src/audio/wav.js";
import {
  EchoBrain,
  type Brain,
  type BrainContext,
  type BrainOutput,
  type ConfirmAnswer,
} from "../src/brain.js";
import { CopilotBrain } from "../src/copilot/brain.js";
import { Endpointer } from "../src/endpointer.js";
import { FakeDevice, type Received } from "../src/fake-device.js";
import { createLogger } from "../src/logger.js";
import { createBridgeServer, type BridgeServer } from "../src/server.js";
import { DeviceSession } from "../src/session.js";
import { WhisperServerStt, type SpeechToText, type TranscribeOptions } from "../src/speech/stt.js";
import { PiperHttpTts, type Speech, type TextToSpeech } from "../src/speech/tts.js";
import { turnHandlers, type TurnPipelineOptions } from "../src/turn.js";
import { FakeCopilotSession } from "./copilot-fakes.js";
import { power, sine, utterance } from "./signal.js";

const stubStt = (
  transcribe: (o?: TranscribeOptions) => Promise<string> | string,
): SpeechToText => ({
  transcribe: async (pcm, rate, o) => ({
    text: await transcribe(o),
    audioMs: (pcm.length / rate) * 1000,
    elapsedMs: 1,
  }),
});

/** Speaks each sentence as a 440 Hz tone, 0.12 s long (2 frames). */
const toneTts = (fail = false): TextToSpeech => ({
  synthesize: (text): Promise<Speech> =>
    fail
      ? Promise.reject(new Error("piper is down"))
      : Promise.resolve({
          pcm: text ? sine(440, DOWNLINK_SAMPLE_RATE, 0.12) : new Int16Array(0),
          sampleRate: DOWNLINK_SAMPLE_RATE,
          elapsedMs: 1,
        }),
});

/** A brain that streams `deltas`, waiting `delayMs` before each, and records its contexts. */
function scriptedBrain(deltas: BrainOutput[], delayMs = 0, contexts: BrainContext[] = []): Brain {
  return {
    async *reply(_text, context) {
      contexts.push(context);
      for (const d of deltas) {
        await sleep(delayMs, undefined, { signal: context.signal });
        yield d;
      }
    },
  };
}

/**
 * A brain that asks "Can I run npm test?" after a preamble, then says what it was told. Records
 * the answers and contexts.
 */
function askingBrain(answers: ConfirmAnswer[], contexts: BrainContext[] = []): Brain {
  return {
    async *reply(_text, context) {
      contexts.push(context);
      yield "Let me check. ";
      let answer: ConfirmAnswer | undefined;
      yield {
        question: "Can I run npm test?",
        answer: (a) => {
          answer = a;
          answers.push(a);
        },
      };
      await sleep(0);
      yield `You said ${String(answer)}.`;
    },
  };
}

/** Transcribes each utterance as the next of `texts`. */
const sttSaying = (...texts: string[]) => stubStt(() => texts.shift() ?? "");

// Fast pacing so tests don't play in real time.
const fast = { frameMs: 2, startDelayMs: 0, tailMs: 0 };

const label = (m: Received) =>
  m.type === "tts"
    ? `tts:${m.state}${m.state === "sentence_start" ? `:${m.text}` : ""}`
    : m.type === "stt"
      ? `stt:${m.text}`
      : m.type === "llm"
        ? `llm:${m.emotion}${m.status ? `:${m.status}` : ""}`
        : m.type === "alert"
          ? `alert:${m.message}`
          : m.type;

const isTts = (state: string) => (m: Received) => m.type === "tts" && m.state === state;

describe("turnHandlers", () => {
  let bridge: BridgeServer | undefined;
  afterEach(async () => {
    await bridge?.close();
    bridge = undefined;
  });

  async function start(
    options: Partial<TurnPipelineOptions> & {
      vad?: boolean;
      bargeIn?: boolean;
      /** Receives every log record. */
      logs?: Record<string, unknown>[];
    } = {},
  ) {
    const { logs } = options;
    bridge = createBridgeServer(
      {
        host: "127.0.0.1",
        port: 0,
        publicHost: "127.0.0.1",
        deviceToken: undefined,
        allowedDevices: undefined,
      },
      logs
        ? pino(
            { level: "info" },
            { write: (line: string) => logs.push(JSON.parse(line) as Record<string, unknown>) },
          )
        : createLogger("silent"),
      {
        onDevice: (conn) => {
          const endpointer = options.vad
            ? new Endpointer({
                ...new EnergyVad().config,
                prerollMs: 300,
                bargeIn: { enabled: options.bargeIn ?? false, marginDb: 18, startMs: 400 },
              })
            : undefined;
          new DeviceSession(
            conn,
            turnHandlers({
              stt: stubStt(() => "hello BMO"),
              tts: toneTts(),
              brain: new EchoBrain(),
              playback: fast,
              ...(endpointer ? { endpointer } : {}),
              ...options,
            }),
          );
        },
      },
    );
    const { port } = await bridge.listen();
    return FakeDevice.connect({ url: `ws://127.0.0.1:${String(port)}/bmo/v1/` });
  }

  /** One push-to-talk utterance (manual mode ends it with listen stop). */
  async function speak(device: FakeDevice) {
    device.listenStart("manual");
    await device.streamPcm(sine(220, 16000, 0.6), { paceMs: 0 });
    device.listenStop();
  }

  it("runs a turn: transcript, thinking, then the echo spoken back", async () => {
    const device = await start();
    await speak(device);
    await device.waitFor(isTts("stop"));
    expect(device.messages.map(label)).toEqual([
      "stt:hello BMO",
      "llm:thinking",
      "tts:start",
      "tts:sentence_start:You said: hello BMO",
      "llm:happy",
      "tts:stop",
    ]);
    const { pcm, sampleRate } = device.downlinkPcm();
    expect(pcm.length / sampleRate).toBeCloseTo(0.12, 1);
    expect(power(pcm, 440, sampleRate)).toBeGreaterThan(10 * power(pcm, 880, sampleRate));
    await device.close();
  });

  it("logs when each stage of the turn was reached", async () => {
    const logs: Record<string, unknown>[] = [];
    const device = await start({ logs, brain: scriptedBrain(["Hi ", "there. More."], 20) });
    await speak(device);
    await device.waitFor(isTts("stop"));
    await sleep(20);
    const latency = logs.filter((l) => l.msg === "turn: latency");
    expect(latency).toHaveLength(1);
    const t = latency[0] as Record<string, number>;
    expect(t).toMatchObject({ outcome: "done", endpointMs: 0 });
    const order = ["transcriptMs", "firstDeltaMs", "firstSentenceMs", "firstAudioMs", "endMs"];
    for (const key of [...order, "brainDoneMs"]) expect(t[key], key).toBeTypeOf("number");
    for (let i = 1; i < order.length; i++) {
      expect(t[order[i] as string]).toBeGreaterThanOrEqual(t[order[i - 1] as string] as number);
    }
    // The brain may finish before the first sentence is synthesized, but not before writing it.
    expect(t.brainDoneMs).toBeGreaterThanOrEqual(t.firstSentenceMs as number);
    // The first sentence waited for the second delta; the brain's 20 ms pauses show up.
    expect(t.firstSentenceMs).toBeGreaterThanOrEqual(35);
    expect(t.heardToAudioMs).toBe(t.firstAudioMs);
    await device.close();
  });

  it("counts the endpointer's wait for silence in the perceived latency", async () => {
    const logs: Record<string, unknown>[] = [];
    const device = await start({ logs, vad: true, playback: fast });
    device.listenStart("realtime");
    await device.streamPcm(utterance({ pre: 0.5, speech: 1, post: 1 }), { paceMs: 0 });
    await device.waitFor(isTts("stop"));
    await sleep(20);
    const t = logs.find((l) => l.msg === "turn: latency") as Record<string, number>;
    expect(t.endpointMs).toBe(new EnergyVad().config.silenceMs);
    expect(t.heardToAudioMs).toBe(Number(t.endpointMs) + Number(t.firstAudioMs));
    await device.close();
  });

  it("speaks a streamed multi-sentence reply in order", async () => {
    const device = await start({
      brain: scriptedBrain(["Sure! Let me ", "check. Okay, ", "found it.\n\n```\ncode\n```"], 5),
    });
    await speak(device);
    await device.waitFor(isTts("stop"));
    expect(device.messages.filter((m) => m.type === "tts").map(label)).toEqual([
      "tts:start",
      "tts:sentence_start:Sure!",
      "tts:sentence_start:Let me check.",
      "tts:sentence_start:Okay, found it.",
      "tts:sentence_start:I'll skip reading out the code.",
      "tts:stop",
    ]);
    await device.close();
  });

  it("looks busy while the brain works between sentences, and happy while it talks", async () => {
    const device = await start({
      brain: scriptedBrain(["Hi there.\n", { status: "Finding files" }, "Found two."], 60),
    });
    await speak(device);
    await device.waitFor(isTts("stop"));
    expect(device.messages.map(label)).toEqual([
      "stt:hello BMO",
      "llm:thinking",
      "tts:start",
      "tts:sentence_start:Hi there.",
      "llm:happy",
      "llm:thinking:Finding files",
      "tts:sentence_start:Found two.",
      "llm:happy",
      "tts:stop",
    ]);
    await device.close();
  });

  it("speaks Copilot's preamble while it works, then its answer", async () => {
    const copilot = new FakeCopilotSession();
    copilot.onSend = () => {
      copilot.delta("Sure, let me run ");
      copilot.delta("the tests.");
      copilot.message("Sure, let me run the tests.");
      copilot.emit("tool.execution_start", {
        toolName: "bash",
        toolTitle: "Running command",
        arguments: {},
      });
    };
    const sessions = { get: () => Promise.resolve(copilot.session), drop: () => undefined };
    const device = await start({
      brain: new CopilotBrain({ sessions, logger: createLogger("silent") }),
    });
    await speak(device);
    // The preamble plays while Copilot is still busy with its tool.
    await device.waitFor(
      (m) =>
        m.type === "tts" &&
        m.state === "sentence_start" &&
        m.text === "Sure, let me run the tests.",
    );
    expect(device.messages.some(isTts("stop"))).toBe(false);
    copilot.reply("All six ", "tests pass.");
    await device.waitFor(isTts("stop"));
    // BMO looks busy while it says what it's doing, and cheers up for the answer. (When `tts start`
    // goes out relative to the status depends on timing.)
    expect(device.messages.map(label).filter((l) => l !== "tts:start")).toEqual([
      "stt:hello BMO",
      "llm:thinking",
      "llm:thinking:Running command",
      "tts:sentence_start:Sure, let me run the tests.",
      "tts:sentence_start:All six tests pass.",
      "llm:happy",
      "tts:stop",
    ]);
    expect(copilot.sent).toEqual(["hello BMO"]);
    expect(copilot.aborts).toBe(0);
    await device.close();
  });

  it("aborts Copilot when the device aborts the turn", async () => {
    const copilot = new FakeCopilotSession();
    copilot.onSend = () => {
      copilot.delta("Let me think about that.");
      copilot.message("Let me think about that.");
    };
    const sessions = { get: () => Promise.resolve(copilot.session), drop: () => undefined };
    const device = await start({
      brain: new CopilotBrain({ sessions, logger: createLogger("silent") }),
    });
    await speak(device);
    await device.waitFor(isTts("sentence_start"));
    device.abort();
    await device.waitFor(isTts("stop"));
    await sleep(20);
    expect(copilot.aborts).toBe(1);
    await device.close();
  });

  it("ends a realtime turn with the endpointer and doesn't hear itself", async () => {
    let turns = 0;
    const device = await start({
      vad: true,
      stt: stubStt(() => `turn ${String(++turns)}`),
      playback: { frameMs: 60, startDelayMs: 0, tailMs: 0 }, // real time: ~0.2 s of speech
    });
    device.listenStart("realtime");
    const speech = utterance({ pre: 0.5, speech: 1, post: 1 });
    const started = device.waitFor(isTts("start"));
    await device.streamPcm(speech, { paceMs: 0 });
    await started;
    await device.streamPcm(speech, { paceMs: 0 }); // the mic stays live while BMO talks
    await device.waitFor(isTts("stop"));
    await sleep(50);
    expect(device.messages.filter((m) => m.type === "stt").map(label)).toEqual(["stt:turn 1"]);

    // Listening again after the reply.
    await device.streamPcm(speech, { paceMs: 0 });
    await device.waitFor((m) => m.type === "stt" && m.text === "turn 2");
    await device.close();
  });

  it("stops talking and answers instead when the user talks over the reply", async () => {
    const contexts: BrainContext[] = [];
    let turns = 0;
    const device = await start({
      vad: true,
      bargeIn: true,
      stt: stubStt(() => `turn ${String(++turns)}`),
      brain: {
        async *reply(text, context) {
          contexts.push(context);
          yield `Answering ${text}. `;
          await sleep(5000, undefined, { signal: context.signal });
        },
      },
      tts: {
        synthesize: () =>
          Promise.resolve({
            pcm: sine(440, DOWNLINK_SAMPLE_RATE, 5),
            sampleRate: DOWNLINK_SAMPLE_RATE,
            elapsedMs: 1,
          }),
      },
      playback: { startDelayMs: 0 }, // real time: 5 s
    });
    device.listenStart("realtime");
    await device.streamPcm(utterance({ pre: 0.5, speech: 1, post: 1 }), { paceMs: 0 });
    await device.waitFor(isTts("sentence_start"));

    await device.streamPcm(utterance({ pre: 0.5, speech: 1.5, post: 1.2 }), { paceMs: 0 });
    await device.waitFor((m) => m.type === "stt" && m.text === "turn 2", { timeoutMs: 2000 });
    expect(contexts[0]?.signal.aborted).toBe(true);
    expect(
      device.messages
        .filter((m) => m.type === "stt" || m.type === "tts")
        .map(label)
        .slice(0, 5),
    ).toEqual([
      "stt:turn 1",
      "tts:start",
      "tts:sentence_start:Answering turn 1.",
      "tts:stop",
      "stt:turn 2",
    ]);
    await device.close();
  });

  it("asks a question, takes the next utterance as the answer, and carries on", async () => {
    const answers: ConfirmAnswer[] = [];
    const contexts: BrainContext[] = [];
    const device = await start({
      stt: sttSaying("hello BMO", "Yes, go ahead."),
      brain: askingBrain(answers, contexts),
    });
    await speak(device);
    await device.waitFor((m) => m.type === "llm" && m.emotion === "confused");
    const since = device.mark();
    await speak(device); // Manual mode: the user holds to answer.
    await device.waitFor(isTts("stop"), { since });
    expect(answers).toEqual(["yes"]);
    expect(contexts).toHaveLength(1); // The answer wasn't a new turn.
    expect(device.messages.map(label)).toEqual([
      "stt:hello BMO",
      "llm:thinking",
      "tts:start",
      "tts:sentence_start:Let me check.",
      "llm:happy",
      "tts:sentence_start:Can I run npm test?",
      "tts:stop",
      "llm:confused:Yes or no?",
      "stt:Yes, go ahead.",
      "llm:thinking",
      "tts:start",
      "tts:sentence_start:Okay.",
      "llm:happy",
      "tts:sentence_start:You said yes.",
      "tts:stop",
    ]);
    await device.close();
  });

  it.each<[string, ConfirmAnswer, string]>([
    ["No thanks.", "no", "Okay, I won't."],
    ["Thank you.", "unclear", "I didn't catch a yes, so I won't."],
  ])("takes %j as %s", async (said, expected, acknowledgement) => {
    const answers: ConfirmAnswer[] = [];
    const device = await start({ stt: sttSaying("hello BMO", said), brain: askingBrain(answers) });
    await speak(device);
    await device.waitFor((m) => m.type === "llm" && m.emotion === "confused");
    const since = device.mark();
    await speak(device);
    await device.waitFor(isTts("stop"), { since });
    expect(answers).toEqual([expected]);
    expect(device.messages.slice(since).filter(isTts("sentence_start")).map(label)).toEqual([
      `tts:sentence_start:${acknowledgement}`,
      `tts:sentence_start:You said ${expected}.`,
    ]);
    await device.close();
  });

  it("takes silence as no", async () => {
    const answers: ConfirmAnswer[] = [];
    const device = await start({ brain: askingBrain(answers), confirmTimeoutMs: 50 });
    await speak(device);
    await device.waitFor((m) => m.type === "llm" && m.emotion === "confused");
    const since = device.mark();
    await device.waitFor(isTts("stop"), { since });
    expect(answers).toEqual(["timeout"]);
    expect(device.messages.slice(since).filter(isTts("sentence_start")).map(label)).toEqual([
      "tts:sentence_start:I didn't hear an answer, so I won't.",
      "tts:sentence_start:You said timeout.",
    ]);
    await device.close();
  });

  it("hears the answer with the endpointer in realtime mode", async () => {
    const answers: ConfirmAnswer[] = [];
    const device = await start({
      vad: true,
      stt: sttSaying("hello BMO", "Yep."),
      brain: askingBrain(answers),
    });
    device.listenStart("realtime");
    const speech = utterance({ pre: 0.5, speech: 1, post: 1 });
    await device.streamPcm(speech, { paceMs: 0 });
    await device.waitFor((m) => m.type === "llm" && m.emotion === "confused");
    // `tts stop` put the device back to listening; no `listen start` in realtime mode.
    const since = device.mark();
    await device.streamPcm(speech, { paceMs: 0 });
    await device.waitFor(isTts("stop"), { since });
    expect(answers).toEqual(["yes"]);
    await device.close();
  });

  it("cancels the question and the brain when the device aborts while confirming", async () => {
    const answers: ConfirmAnswer[] = [];
    const contexts: BrainContext[] = [];
    const device = await start({ brain: askingBrain(answers, contexts) });
    await speak(device);
    await device.waitFor((m) => m.type === "llm" && m.emotion === "confused");
    const since = device.mark();
    device.abort();
    await expect.poll(() => answers).toEqual(["cancelled"]);
    expect(contexts[0]?.signal.aborted).toBe(true);

    // The next utterance is a new turn.
    await speak(device);
    await device.waitFor(isTts("stop"), { since });
    expect(contexts).toHaveLength(2);
    await device.close();
  });

  it("drops an empty transcript and keeps listening", async () => {
    let calls = 0;
    const device = await start({ stt: stubStt(() => (++calls === 1 ? "" : "second")) });
    await speak(device);
    await speak(device);
    await device.waitFor(isTts("stop"));
    expect(device.messages.map(label).slice(0, 2)).toEqual(["stt:second", "llm:thinking"]);
    await device.close();
  });

  /** Services that fail on their first call only. */
  const failOnce = {
    stt: (): Partial<TurnPipelineOptions> => {
      let calls = 0;
      return {
        stt: stubStt(() => (++calls === 1 ? Promise.reject(new Error("refused")) : "hello BMO")),
      };
    },
    brain: (): Partial<TurnPipelineOptions> => {
      let calls = 0;
      const echo = new EchoBrain();
      return {
        brain: {
          async *reply(text) {
            if (++calls === 1) {
              await sleep(1);
              throw new Error("copilot exploded");
            }
            yield* echo.reply(text);
          },
        },
      };
    },
    tts: (): Partial<TurnPipelineOptions> => {
      let calls = 0;
      const ok = toneTts();
      return {
        tts: { synthesize: (t) => (++calls === 1 ? toneTts(true) : ok).synthesize(t) },
      };
    },
  };

  const echoTurn = [
    "stt:hello BMO",
    "llm:thinking",
    "tts:start",
    "tts:sentence_start:You said: hello BMO",
    "llm:happy",
    "tts:stop",
  ];

  it.each<[keyof typeof failOnce, string[]]>([
    ["stt", ["alert:Speech-to-text isn't available"]],
    ["brain", ["stt:hello BMO", "llm:thinking", "alert:I couldn't come up with an answer"]],
    [
      "tts",
      [
        "stt:hello BMO",
        "llm:thinking",
        "tts:start",
        "tts:stop",
        "alert:Text-to-speech isn't available",
      ],
    ],
  ])("shows an alert when %s fails, then answers the next turn", async (stage, failedTurn) => {
    const device = await start(failOnce[stage]());
    await speak(device);
    const alert = await device.waitFor((m) => m.type === "alert");
    expect(alert).toMatchObject({ status: "Error", emotion: "sad" });
    await sleep(30);
    const since = device.mark();
    await speak(device);
    await device.waitFor(isTts("stop"), { since });
    expect(device.messages.map(label)).toEqual([...failedTurn, ...echoTurn]);
    await device.close();
  });

  it("stops the brain and alerts as soon as speech fails mid-reply", async () => {
    const contexts: BrainContext[] = [];
    const device = await start({
      tts: toneTts(true),
      brain: {
        async *reply(_text, context) {
          contexts.push(context);
          yield "Hello there. ";
          await sleep(5000, undefined, { signal: context.signal });
          yield "Still writing.";
        },
      },
    });
    await speak(device);
    await device.waitFor((m) => m.type === "alert", { timeoutMs: 1000 });
    expect(contexts[0]?.signal.aborted).toBe(true);
    expect(device.messages.map(label)).toEqual([
      "stt:hello BMO",
      "llm:thinking",
      "tts:start",
      "tts:stop",
      "alert:Text-to-speech isn't available",
    ]);
    await device.close();
  });

  it("cancels the brain when the device aborts while thinking", async () => {
    const contexts: BrainContext[] = [];
    const device = await start({ brain: scriptedBrain(["Never said."], 5000, contexts) });
    await speak(device);
    await device.waitFor((m) => m.type === "llm");
    device.abort();
    await expect.poll(() => contexts[0]?.signal.aborted).toBe(true);
    await sleep(30);
    expect(device.messages.map(label)).toEqual(["stt:hello BMO", "llm:thinking"]);
    await device.close();
  });

  it("stops speaking when the device aborts mid-reply", async () => {
    const device = await start({
      tts: {
        synthesize: () =>
          Promise.resolve({
            pcm: sine(440, DOWNLINK_SAMPLE_RATE, 5),
            sampleRate: DOWNLINK_SAMPLE_RATE,
            elapsedMs: 1,
          }),
      },
      playback: { startDelayMs: 0 }, // real time: 5 s
    });
    await speak(device);
    await device.waitFor((m) => m.type === "tts" && m.state === "sentence_start");
    const abortedAt = performance.now();
    device.abort();
    await device.waitFor(isTts("stop"), { timeoutMs: 500 });
    expect(performance.now() - abortedAt).toBeLessThan(200);

    // The next turn works.
    await speak(device);
    await expect
      .poll(() => device.messages.filter((m) => m.type === "stt"), { timeout: 2000 })
      .toHaveLength(2);
    await device.close();
  });
});

// Against real whisper-server and Piper (scripts/*-server.sh). Skipped unless both are running.
const up = (url: string) =>
  fetch(url, { signal: AbortSignal.timeout(500) }).then(
    (r) => r.ok,
    () => false,
  );
const sttUrl = process.env.STT_TEST_URL ?? "http://127.0.0.1:8080";
const ttsUrl = process.env.TTS_TEST_URL ?? "http://127.0.0.1:5000";
const servicesUp = (await up(sttUrl)) && (await up(`${ttsUrl}/voices`));

describe.skipIf(!servicesUp)("echo turn with real speech services", () => {
  let bridge: BridgeServer | undefined;
  afterEach(async () => {
    await bridge?.close();
  });

  it("hears the JFK clip and says it back", async () => {
    const stt = new WhisperServerStt({ url: sttUrl });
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
          new DeviceSession(
            conn,
            turnHandlers({
              stt,
              tts: new PiperHttpTts({ url: ttsUrl }),
              brain: new EchoBrain(),
              playback: { frameMs: 5, startDelayMs: 0 },
            }),
          );
        },
      },
    );
    const { port } = await bridge.listen();
    const device = await FakeDevice.connect({ url: `ws://127.0.0.1:${String(port)}/bmo/v1/` });
    const { pcm } = wavToPcm(readFileSync(new URL("fixtures/jfk-5s.wav", import.meta.url)));

    device.listenStart("manual");
    await device.streamPcm(pcm, { paceMs: 0 });
    device.listenStop();
    const heard = await device.waitFor((m) => m.type === "stt", { timeoutMs: 10_000 });
    expect(heard.type === "stt" && heard.text.toLowerCase()).toMatch(/fellow america/);
    await device.waitFor(isTts("stop"), { timeoutMs: 15_000 });

    // What BMO said, transcribed again.
    const spoken = device.downlinkPcm();
    const { text } = await stt.transcribe(spoken.pcm, spoken.sampleRate);
    expect(text.toLowerCase()).toMatch(/you said.*fellow america/);
    await device.close();
  });
});
