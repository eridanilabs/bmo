import { afterEach, describe, expect, it, vi } from "vitest";
import { UPLINK_SAMPLE_RATE, frameSamples } from "../src/audio/opus.js";
import { EnergyVad, levelDb, type VadConfig, type VadEvent } from "../src/audio/vad.js";
import { Endpointer, type BargeInConfig } from "../src/endpointer.js";
import { FakeDevice } from "../src/fake-device.js";
import { createLogger } from "../src/logger.js";
import { createBridgeServer, type BridgeServer } from "../src/server.js";
import { DeviceSession, type Utterance } from "../src/session.js";
import { cat, frames, mix, noise, silence, speechLike, utterance } from "./signal.js";

const RATE = UPLINK_SAMPLE_RATE;
const FRAME = frameSamples(RATE);
/** Runs PCM through a VAD, returning events with the time (ms) at the end of their frame. */
function run(pcm: Int16Array, config: Partial<VadConfig> = {}, vad = new EnergyVad(config)) {
  const events: (VadEvent & { atMs: number })[] = [];
  frames(pcm, FRAME).forEach((f, i) => {
    const e = vad.process(f, RATE);
    if (e) events.push({ ...e, atMs: (i + 1) * 60 });
  });
  return events;
}

describe("levelDb", () => {
  it("measures RMS in dBFS", () => {
    expect(levelDb(noise(RATE, 1, -40))).toBeCloseTo(-40, 0);
    expect(levelDb(silence(0.06))).toBe(-100);
    expect(levelDb(new Int16Array(0))).toBe(-100);
  });
});

describe("EnergyVad", () => {
  it.each([
    ["normal speech in a quiet room", -30, -65],
    ["quiet speech (low mic gain)", -48, -75],
    ["loud speech over a fan", -22, -42],
  ])("endpoints %s within 1 s of trailing silence", (_, speechDb, noiseDb) => {
    const events = run(utterance({ pre: 1.5, speech: 3.5, post: 2, speechDb, noiseDb }));
    expect(events.map((e) => e.type)).toEqual(["speech_start", "speech_end"]);
    const [start, end] = events;
    expect(start?.atMs).toBeGreaterThanOrEqual(1500);
    expect(start?.atMs).toBeLessThanOrEqual(1500 + 300);
    // Speech ends at 5.0 s, but the last 150 ms "word gap" is already silent.
    expect(end).toMatchObject({ reason: "silence" });
    expect(end?.atMs).toBeLessThanOrEqual(5000 + 1000);
    expect(end?.atMs).toBeGreaterThan(5000);
  });

  it("does not end speech in the pauses between words", () => {
    const events = run(utterance({ pre: 1, speech: 6, post: 1.5, speechDb: -30, noiseDb: -65 }));
    expect(events.filter((e) => e.type === "speech_end")).toHaveLength(1);
  });

  it.each([
    ["digital silence", silence(20)],
    ["quiet room noise", noise(RATE, 20, -65)],
    ["steady fan noise", noise(RATE, 20, -40)],
  ])("never starts speech on %s", (_, pcm) => {
    const events = run(pcm, { noSpeechMs: 60_000 });
    expect(events).toEqual([]);
  });

  it("recovers from a sudden lasting rise in background noise with one short false start", () => {
    const events = run(cat(noise(RATE, 5, -70), noise(RATE, 25, -45, 7)), { noSpeechMs: 60_000 });
    expect(events.map((e) => e.type)).toEqual(["speech_start", "speech_end"]);
    expect(events[1]?.atMs).toBeLessThan(5000 + 3000 + 1000);
  });

  it("reports no speech once per listening period", () => {
    const vad = new EnergyVad({ noSpeechMs: 3000 });
    const events = run(noise(RATE, 10, -65), {}, vad);
    expect(events).toEqual([{ type: "no_speech", atMs: 3000 }]);
    vad.reset();
    expect(run(noise(RATE, 4, -65), {}, vad).map((e) => e.type)).toEqual(["no_speech"]);
  });

  it("cuts off speech at the maximum length", () => {
    const events = run(utterance({ pre: 0.5, speech: 8, post: 0, speechDb: -30, noiseDb: -65 }), {
      maxSpeechMs: 4000,
    });
    expect(events[1]).toMatchObject({ type: "speech_end", reason: "max_length" });
    expect(events[1]?.atMs).toBeLessThanOrEqual(500 + 300 + 4000);
  });

  it("detects speech straight after listening starts", () => {
    const events = run(utterance({ pre: 0, speech: 2.4, post: 1.5, speechDb: -30, noiseDb: -60 }));
    expect(events.map((e) => e.type)).toEqual(["speech_start", "speech_end"]);
    expect(events[0]?.atMs).toBeLessThanOrEqual(300);
  });
});

describe("Endpointer with a device session", () => {
  let bridge: BridgeServer | undefined;
  afterEach(async () => {
    await bridge?.close();
    bridge = undefined;
  });

  async function start(onNoSpeech = vi.fn(), bargeIn?: BargeInConfig) {
    const utterances: Utterance[] = [];
    let endpointer: Endpointer | undefined;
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
          const ep = new Endpointer(
            { ...new EnergyVad().config, noSpeechMs: 5000, prerollMs: 300, bargeIn },
            { onNoSpeech },
          );
          endpointer = ep;
          new DeviceSession(conn, {
            onListenStart: ep.onListenStart,
            onAudioFrame: ep.onAudioFrame,
            onUtterance: (_, u) => {
              utterances.push(u);
            },
          });
        },
      },
    );
    const { port } = await bridge.listen();
    const device = await FakeDevice.connect({ url: `ws://127.0.0.1:${String(port)}/bmo/v1/` });
    const settle = () => new Promise((r) => setTimeout(r, 50));
    return { device, utterances, settle, endpointer: () => endpointer };
  }

  it("ends realtime utterances on silence and trims the silence before them", async () => {
    const { device, utterances, settle } = await start();
    device.listenStart("realtime");
    const turn = utterance({ pre: 3, speech: 2.4, post: 1.5, speechDb: -30, noiseDb: -65 });
    await device.streamPcm(cat(turn, turn), { paceMs: 0 });
    await settle();

    expect(utterances).toHaveLength(2);
    for (const u of utterances) {
      expect(u).toMatchObject({ mode: "realtime", reason: "endpoint", truncated: false });
      // ~300 ms pre-roll + ~180 ms onset + 2.4 s speech + ≤1 s silence, not the 3 s lead-in.
      expect(u.frames.length * 60).toBeGreaterThan(2400);
      expect(u.frames.length * 60).toBeLessThan(300 + 300 + 2400 + 1000);
    }
  });

  it("never produces an utterance from silence, however long", async () => {
    const onNoSpeech = vi.fn();
    const { device, utterances, settle } = await start(onNoSpeech);
    device.listenStart("auto");
    // 90 s: longer than the session's 60 s utterance cap, which trimming must keep us under.
    await device.streamPcm(noise(RATE, 90, -65), { paceMs: 0 });
    await settle();
    expect(utterances).toEqual([]);
    expect(onNoSpeech).toHaveBeenCalledOnce();
  });

  it("leaves manual mode to the device's listen stop", async () => {
    const { device, utterances, settle } = await start();
    device.listenStart("manual");
    await device.streamPcm(
      utterance({ pre: 0.5, speech: 1.2, post: 2, speechDb: -30, noiseDb: -65 }),
      {
        paceMs: 0,
      },
    );
    await settle();
    expect(utterances).toEqual([]);
    device.listenStop();
    await settle();
    expect(utterances).toHaveLength(1);
    expect(utterances[0]).toMatchObject({ reason: "listen_stop", mode: "manual" });
  });

  it("ignores audio while paused", async () => {
    const { device, utterances, settle, endpointer } = await start();
    device.listenStart("realtime");
    await settle();
    endpointer()?.pause();
    const turn = utterance({ pre: 0.5, speech: 1.2, post: 1.2, speechDb: -30, noiseDb: -65 });
    await device.streamPcm(turn, { paceMs: 0 });
    await settle();
    expect(utterances).toEqual([]);
    endpointer()?.resume();
    await device.streamPcm(turn, { paceMs: 0 });
    await settle();
    expect(utterances).toHaveLength(1);
    expect(utterances[0]?.frames.length).toBeLessThan(40);
  });

  describe("talking over a reply", () => {
    const bargeIn = { enabled: true, marginDb: 18, startMs: 400 };
    /** BMO's voice as left by echo cancellation: 15 dB over the background, for `seconds`. */
    const echo = (seconds: number) =>
      mix(speechLike(RATE, seconds, -50), noise(RATE, seconds, -65, 7));
    /** The user starts talking 1.5 s into a 2.5 s reply, for 1.5 s, then stops. */
    const interrupted = () =>
      mix(echo(2.5), cat(silence(1.5), speechLike(RATE, 1.5, -28), noise(RATE, 1.5, -65, 3)));

    it("ignores BMO's own echo", async () => {
      const { device, utterances, settle, endpointer } = await start(vi.fn(), bargeIn);
      device.listenStart("realtime");
      await settle();
      const onBargeIn = vi.fn();
      endpointer()?.pause(onBargeIn);
      await device.streamPcm(echo(6), { paceMs: 0 });
      await settle();
      expect(onBargeIn).not.toHaveBeenCalled();
      expect(utterances).toEqual([]);
    });

    it("stops the reply and keeps what the user said for the next utterance", async () => {
      const { device, utterances, settle, endpointer } = await start(vi.fn(), bargeIn);
      device.listenStart("realtime");
      await settle();
      const onBargeIn = vi.fn();
      endpointer()?.pause(onBargeIn);
      await device.streamPcm(interrupted(), { paceMs: 0 });
      await settle();
      expect(onBargeIn).toHaveBeenCalledOnce();
      expect(utterances).toHaveLength(1);
      // The 1.5 s of speech plus its lead-in (≤ 300 ms pre-roll + 400 ms onset) and ≤ 1 s of silence.
      const ms = (utterances[0]?.frames.length ?? 0) * 60;
      expect(ms).toBeGreaterThan(1500);
      expect(ms).toBeLessThan(300 + 400 + 1500 + 1000);
    });

    it.each([
      ["barge-in is off", "realtime", { ...bargeIn, enabled: false }],
      ["the mic is off while BMO talks (auto mode)", "auto", bargeIn],
    ] as const)("doesn't interrupt when %s", async (_, mode, config) => {
      const { device, utterances, settle, endpointer } = await start(vi.fn(), config);
      device.listenStart(mode);
      await settle();
      const onBargeIn = vi.fn();
      endpointer()?.pause(onBargeIn);
      await device.streamPcm(interrupted(), { paceMs: 0 });
      await settle();
      expect(onBargeIn).not.toHaveBeenCalled();
      expect(utterances).toEqual([]);
    });
  });
});
