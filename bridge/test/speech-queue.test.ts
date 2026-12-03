import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { DOWNLINK_SAMPLE_RATE } from "../src/audio/opus.js";
import type { PlaybackTarget } from "../src/playback.js";
import type { ServerMessage } from "../src/protocol.js";
import { SpeechQueue } from "../src/speech-queue.js";
import type { Speech, SynthesizeOptions, TextToSpeech } from "../src/speech/tts.js";
import { sine } from "./signal.js";

type Sent = { at: number } & ({ kind: "json"; message: ServerMessage } | { kind: "audio" });

function fakeTarget() {
  const sent: Sent[] = [];
  const target: PlaybackTarget & { isOpen: boolean } = {
    isOpen: true,
    send: (message) => sent.push({ at: performance.now(), kind: "json", message }),
    sendAudio: () => sent.push({ at: performance.now(), kind: "audio" }),
  };
  const json = () =>
    sent.flatMap((s) =>
      s.kind === "json" && s.message.type === "tts"
        ? [s.message.state === "sentence_start" ? `say:${s.message.text}` : s.message.state]
        : [],
    );
  const audio = () => sent.filter((s) => s.kind === "audio");
  return { target, sent, json, audio };
}

interface Call {
  text: string;
  started: number;
  aborted: () => boolean;
}

/** A TTS whose speech lasts `seconds(text)` and takes `delayMs(text)` to synthesize. */
function fakeTts(o: { seconds?: (t: string) => number; delayMs?: (t: string) => number } = {}) {
  const calls: Call[] = [];
  const tts: TextToSpeech = {
    async synthesize(text: string, options: SynthesizeOptions = {}): Promise<Speech> {
      calls.push({ text, started: performance.now(), aborted: () => !!options.signal?.aborted });
      if (text === "fail") throw new Error("piper is down");
      await sleep(
        o.delayMs?.(text) ?? 5,
        undefined,
        options.signal ? { signal: options.signal } : {},
      );
      const seconds = text === "" ? 0 : (o.seconds?.(text) ?? 0.18);
      return {
        pcm: seconds ? sine(300, DOWNLINK_SAMPLE_RATE, seconds) : new Int16Array(0),
        sampleRate: DOWNLINK_SAMPLE_RATE,
        elapsedMs: 1,
      };
    },
  };
  return { tts, calls };
}

// 60 ms Opus frames, paced as if they were 5 ms long so tests run fast.
const fast = { frameMs: 5, startDelayMs: 0, tailMs: 0 };

describe("SpeechQueue", () => {
  it("plays sentences in order in one tts start/stop, whatever order synthesis finishes in", async () => {
    const { target, json, audio } = fakeTarget();
    // The first sentence is the slowest to synthesize.
    const { tts } = fakeTts({ delayMs: (t) => ({ one: 60, two: 5, three: 20 })[t] ?? 5 });
    const started: [string, number][] = [];
    const queue = new SpeechQueue(target, {
      tts,
      lookahead: 3,
      playback: fast,
      onSentence: (text, index) => started.push([text, index]),
    });
    queue.push("one");
    queue.push("two");
    queue.push("three");
    expect(await queue.end()).toBe("done");

    expect(json()).toEqual(["start", "say:one", "say:two", "say:three", "stop"]);
    expect(audio()).toHaveLength(9); // 3 x 0.18 s = 3 x 3 frames
    expect(started).toEqual([
      ["one", 0],
      ["two", 1],
      ["three", 2],
    ]);
  });

  it("shows each sentence when its audio starts playing", async () => {
    const { target, sent } = fakeTarget();
    const { tts } = fakeTts({ seconds: () => 0.6 }); // 10 frames each
    const queue = new SpeechQueue(target, {
      tts,
      playback: { frameMs: 10, prebufferFrames: 3, startDelayMs: 0, tailMs: 0 },
    });
    queue.push("one");
    queue.push("two");
    await queue.end();
    const firstAudio = sent.find((s) => s.kind === "audio")?.at ?? 0;
    const two = sent.find(
      (s) => s.kind === "json" && "text" in s.message && s.message.text === "two",
    );
    // After sentence one's 10 frames x 10 ms have played, not when its frames were sent early.
    expect((two?.at ?? 0) - firstAudio).toBeGreaterThanOrEqual(95);
    expect((two?.at ?? 0) - firstAudio).toBeLessThan(200);
  });

  it("synthesizes only `lookahead` sentences ahead of playback", async () => {
    const { target } = fakeTarget();
    // 10 frames each, more than the 5 sent ahead, so "a" is still being sent after 30 ms.
    const { tts, calls } = fakeTts({ seconds: () => 0.6 });
    const queue = new SpeechQueue(target, {
      tts,
      lookahead: 2,
      playback: { ...fast, frameMs: 20 },
    });
    for (const t of ["a", "b", "c", "d", "e"]) queue.push(t);
    expect(calls.map((c) => c.text)).toEqual(["a", "b"]);
    await sleep(30);
    expect(calls.map((c) => c.text)).toEqual(["a", "b"]);
    await queue.end();
    expect(calls.map((c) => c.text)).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("keeps one tts start/stop while sentences trickle in", async () => {
    const { target, json } = fakeTarget();
    const { tts } = fakeTts();
    const queue = new SpeechQueue(target, { tts, playback: fast });
    queue.push("one");
    await sleep(60); // "one" has finished playing; Copilot is still thinking
    queue.push("two");
    await sleep(10);
    queue.push("three");
    expect(await queue.end()).toBe("done");
    expect(json()).toEqual(["start", "say:one", "say:two", "say:three", "stop"]);
  });

  it("skips sentences with no audio", async () => {
    const { target, json } = fakeTarget();
    const { tts } = fakeTts();
    const queue = new SpeechQueue(target, { tts, playback: fast });
    queue.push("one");
    queue.push("");
    queue.push("two");
    await queue.end();
    expect(json()).toEqual(["start", "say:one", "say:two", "stop"]);
  });

  it("sends nothing when nothing was pushed", async () => {
    const { target, sent } = fakeTarget();
    const queue = new SpeechQueue(target, { tts: fakeTts().tts });
    expect(await queue.end()).toBe("done");
    queue.push("too late");
    await sleep(10);
    expect(sent).toEqual([]);
  });

  it("flush stops audio within one frame and cancels synthesis", async () => {
    const { target, sent, json, audio } = fakeTarget();
    const { tts, calls } = fakeTts({ seconds: () => 3, delayMs: (t) => (t === "two" ? 2000 : 5) });
    const queue = new SpeechQueue(target, { tts, playback: { startDelayMs: 0 } }); // real 60 ms pacing
    queue.push("one");
    queue.push("two");
    await sleep(400);
    const flushedAt = performance.now();
    queue.flush();
    expect(await queue.end()).toBe("aborted");

    const stop = sent.find(
      (s) => s.kind === "json" && "state" in s.message && s.message.state === "stop",
    );
    expect((stop?.at ?? Infinity) - flushedAt).toBeLessThan(60);
    expect(audio().every((s) => s.at <= flushedAt)).toBe(true);
    expect(json()).toEqual(["start", "say:one", "stop"]);
    expect(calls.find((c) => c.text === "two")?.aborted()).toBe(true);
    queue.push("three");
    expect(calls).toHaveLength(2);
  });

  it("flush while waiting for the next sentence ends playback", async () => {
    const { target, json } = fakeTarget();
    const queue = new SpeechQueue(target, { tts: fakeTts().tts, playback: fast });
    queue.push("one");
    await sleep(50);
    queue.flush();
    expect(await queue.end()).toBe("aborted");
    expect(json()).toEqual(["start", "say:one", "stop"]);
  });

  it("reports a synthesis failure straight away, stops the device and rejects end()", async () => {
    const { target, json } = fakeTarget();
    const onError = vi.fn();
    const queue = new SpeechQueue(target, { tts: fakeTts().tts, playback: fast, onError });
    queue.push("one");
    queue.push("fail");
    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "piper is down" }));
    });
    expect(json()).toEqual(["start", "say:one", "stop"]);
    queue.push("three");
    await expect(queue.end()).rejects.toThrow("piper is down");
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("reports a closed session", async () => {
    const { target } = fakeTarget();
    const queue = new SpeechQueue(target, {
      tts: fakeTts({ seconds: () => 1 }).tts,
      playback: { startDelayMs: 0 },
    });
    queue.push("one");
    await sleep(100);
    target.isOpen = false;
    expect(await queue.end()).toBe("closed");
  });
});
