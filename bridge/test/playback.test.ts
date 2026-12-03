import { afterEach, describe, expect, it } from "vitest";
import { DOWNLINK_SAMPLE_RATE } from "../src/audio/opus.js";
import { EnergyVad } from "../src/audio/vad.js";
import { Endpointer } from "../src/endpointer.js";
import { FakeDevice, type Received } from "../src/fake-device.js";
import { createLogger } from "../src/logger.js";
import { loopbackHandlers } from "../src/loopback.js";
import { playOpus, type PlaybackTarget } from "../src/playback.js";
import type { ServerMessage } from "../src/protocol.js";
import { createBridgeServer, type BridgeServer } from "../src/server.js";
import { DeviceSession } from "../src/session.js";
import { power, utterance } from "./signal.js";

type Sent = { at: number } & ({ kind: "json"; message: ServerMessage } | { kind: "audio" });

function fakeTarget() {
  const sent: Sent[] = [];
  const target: PlaybackTarget & { isOpen: boolean } = {
    isOpen: true,
    send: (message) => sent.push({ at: performance.now(), kind: "json", message }),
    sendAudio: () => sent.push({ at: performance.now(), kind: "audio" }),
  };
  const labels = () =>
    sent.map((s) =>
      s.kind === "audio"
        ? "audio"
        : `${s.message.type}:${"state" in s.message ? s.message.state : ""}`,
    );
  return { target, sent, labels };
}

const packets = (n: number) => Array.from({ length: n }, (_, i) => Buffer.from([i]));

describe("playOpus", () => {
  it("paces frames to the device's playback rate and stops after they have played", async () => {
    const { target, sent, labels } = fakeTarget();
    const frameMs = 20;
    const prebufferFrames = 3;
    const result = await playOpus(target, packets(15), {
      text: "hi",
      frameMs,
      prebufferFrames,
      startDelayMs: 10,
      tailMs: 10,
    });

    expect(result).toBe("done");
    expect(labels()).toEqual([
      "tts:start",
      "tts:sentence_start",
      ...Array<string>(15).fill("audio"),
      "tts:stop",
    ]);
    const audio = sent.filter((s) => s.kind === "audio");
    const first = audio[0]?.at ?? 0;
    expect(first - (sent[0]?.at ?? 0)).toBeGreaterThanOrEqual(9);
    audio.forEach((s, i) => {
      // Frames queued on the device when this one arrives: never more than the prebuffer (+1 for
      // the one playing), so its 20-frame queue can't overflow.
      const played = (s.at - first) / frameMs;
      expect(i + 1 - played).toBeLessThanOrEqual(prebufferFrames + 1.5);
    });
    const stop = sent.at(-1)?.at ?? 0;
    expect(stop - first).toBeGreaterThanOrEqual(15 * frameMs + 10 - 2);
    expect(stop - first).toBeLessThan(15 * frameMs + 10 + 80);
  });

  it("stops early and sends tts stop when aborted", async () => {
    const { target, sent, labels } = fakeTarget();
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort();
    }, 60);
    const result = await playOpus(target, packets(50), {
      frameMs: 20,
      prebufferFrames: 1,
      startDelayMs: 0,
      signal: controller.signal,
    });
    expect(result).toBe("aborted");
    expect(labels().at(-1)).toBe("tts:stop");
    expect(sent.filter((s) => s.kind === "audio").length).toBeLessThan(10);
  });

  it("sends frames as they arrive when the source is slower than real time", async () => {
    const { target, sent } = fakeTarget();
    async function* slow() {
      for (const p of packets(4)) {
        await new Promise((r) => setTimeout(r, 30));
        yield p;
      }
    }
    await playOpus(target, slow(), { frameMs: 10, startDelayMs: 0, tailMs: 0 });
    const audio = sent.filter((s) => s.kind === "audio").map((s) => s.at);
    for (let i = 1; i < audio.length; i++) {
      expect((audio[i] ?? 0) - (audio[i - 1] ?? 0)).toBeGreaterThanOrEqual(25);
    }
    expect((sent.at(-1)?.at ?? 0) - (audio.at(-1) ?? 0)).toBeLessThan(30);
  });

  it("still sends tts stop if the source fails", async () => {
    const { target, labels } = fakeTarget();
    function* failing() {
      yield Buffer.from([1]);
      throw new Error("tts died");
    }
    await expect(playOpus(target, failing(), { startDelayMs: 0 })).rejects.toThrow("tts died");
    expect(labels()).toEqual(["tts:start", "audio", "tts:stop"]);
  });

  it("does nothing on a closed session", async () => {
    const { target, sent } = fakeTarget();
    target.isOpen = false;
    expect(await playOpus(target, packets(3))).toBe("closed");
    expect(sent).toEqual([]);
  });
});

describe("loopback", () => {
  let bridge: BridgeServer | undefined;
  afterEach(async () => {
    await bridge?.close();
    bridge = undefined;
  });

  async function start(playback: { frameMs?: number; startDelayMs?: number } = {}) {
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
          const endpointer = new Endpointer({ ...new EnergyVad().config, prerollMs: 300 });
          new DeviceSession(conn, {
            ...loopbackHandlers({ endpointer, playback }),
            onListenStart: endpointer.onListenStart,
            onAudioFrame: endpointer.onAudioFrame,
          });
        },
      },
    );
    const { port } = await bridge.listen();
    return FakeDevice.connect({ url: `ws://127.0.0.1:${String(port)}/bmo/v1/` });
  }

  const isTts = (state: string) => (m: Received) => m.type === "tts" && m.state === state;

  it("plays a realtime utterance back to the device", async () => {
    // Fast playback so the test doesn't take real time.
    const device = await start({ frameMs: 2, startDelayMs: 0 });
    device.listenStart("realtime");
    await device.streamPcm(utterance({ pre: 1, speech: 2, post: 1.5 }), { paceMs: 0 });
    await device.waitFor(isTts("stop"));

    expect(device.messages.map((m) => (m.type === "tts" ? m.state : m.type))).toEqual([
      "start",
      "sentence_start",
      "stop",
    ]);
    expect(device.messages[1]).toMatchObject({
      text: expect.stringMatching(/^Loopback: \d+\.\d s$/) as unknown,
    });
    const { pcm, sampleRate } = device.downlinkPcm();
    expect(sampleRate).toBe(DOWNLINK_SAMPLE_RATE);
    // ~300 ms pre-roll + 2 s speech + ~0.8 s of the trailing silence.
    expect(pcm.length / sampleRate).toBeGreaterThan(2);
    expect(pcm.length / sampleRate).toBeLessThan(3.6);
    expect(power(pcm, 140, sampleRate)).toBeGreaterThan(20 * power(pcm, 1000, sampleRate));
    await device.close();
  });

  it("does not hear itself: audio streamed during playback is ignored", async () => {
    const device = await start(); // real-time playback, about 2.3 s
    device.listenStart("realtime");
    const turn = utterance({ pre: 0.5, speech: 1.2, post: 1.2 });
    const started = device.waitFor(isTts("start"));
    await device.streamPcm(turn, { paceMs: 0 });
    await started;
    // In realtime mode the device's mic keeps streaming while the reply plays.
    await device.streamPcm(turn, { paceMs: 0 });
    await device.waitFor(isTts("stop"));
    await new Promise((r) => setTimeout(r, 100));
    expect(device.messages.filter(isTts("start"))).toHaveLength(1);
    await device.close();
  });

  it("stops playing when the device aborts", async () => {
    const device = await start();
    device.listenStart("realtime");
    await device.streamPcm(utterance({ pre: 0.5, speech: 2, post: 1 }), { paceMs: 0 });
    await device.waitFor(isTts("start"));
    device.abort("wake_word_detected");
    await device.waitFor(isTts("stop"), { timeoutMs: 500 });
    await device.close();
  });
});
