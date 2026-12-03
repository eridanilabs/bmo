import { setTimeout as sleep } from "node:timers/promises";
import { FRAME_DURATION_MS } from "./audio/opus.js";
import type { DeviceSession } from "./session.js";

export type PlaybackTarget = Pick<DeviceSession, "send" | "sendAudio" | "isOpen">;

export interface PlaybackOptions {
  /** Shown on the device's screen with `tts sentence_start`. */
  text?: string;
  /** Duration of each Opus packet. Default 60 ms. */
  frameMs?: number;
  /**
   * Frames kept queued on the device ahead of what it is playing. The firmware's decode queue
   * holds 20 (1.2 s) and silently drops packets beyond that. Default 5.
   */
  prebufferFrames?: number;
  /**
   * Wait after `tts start` before the first frame. The firmware applies `tts start` on its main
   * task and drops audio until it is in the speaking state (which also resets its decoder).
   * Default 100 ms.
   */
  startDelayMs?: number;
  /** Extra wait after the audio should have finished before `tts stop`. Default 150 ms. */
  tailMs?: number;
  signal?: AbortSignal;
}

export type PlaybackResult = "done" | "aborted" | "closed";

/**
 * Plays Opus packets on the device: `tts start` (and `sentence_start` with `text`), the packets
 * paced to the device's playback rate, then `tts stop` once they have been heard. `tts stop`
 * moves the device on to listening or idle, so sending it early would cut the audio off.
 *
 * `packets` may be async (streaming TTS): if it can't keep up, frames go out as soon as they arrive.
 * On abort, sends `tts stop` straight away.
 */
export async function playOpus(
  target: PlaybackTarget,
  packets: Iterable<Buffer> | AsyncIterable<Buffer>,
  options: PlaybackOptions = {},
): Promise<PlaybackResult> {
  const frameMs = options.frameMs ?? FRAME_DURATION_MS;
  const ahead = (options.prebufferFrames ?? 5) * frameMs;
  const { signal } = options;
  // Functions, not property reads, so narrowing doesn't assume these can't change across awaits.
  const aborted = () => signal?.aborted === true;
  const closed = () => !target.isOpen;

  const stop = (result: PlaybackResult): PlaybackResult => {
    if (target.isOpen) target.send({ type: "tts", state: "stop" });
    return result;
  };
  const wait = async (ms: number) => {
    if (ms > 0) await sleep(ms, undefined, signal ? { signal } : {});
  };

  if (!target.isOpen) return "closed";
  if (aborted()) return "aborted";
  target.send({ type: "tts", state: "start" });
  if (options.text) target.send({ type: "tts", state: "sentence_start", text: options.text });

  try {
    await wait(options.startDelayMs ?? 100);
    // When the device will have played everything sent so far, assuming it starts on arrival.
    let playedUntil = performance.now();
    for await (const packet of packets) {
      if (aborted()) return stop("aborted");
      await wait(playedUntil - ahead - performance.now());
      if (closed()) return "closed";
      target.sendAudio(packet);
      playedUntil = Math.max(playedUntil, performance.now()) + frameMs;
    }
    await wait(playedUntil - performance.now() + (options.tailMs ?? 150));
  } catch (err) {
    if (aborted()) return stop("aborted");
    // e.g. TTS failed mid-stream: don't leave the device stuck in the speaking state.
    stop("done");
    throw err;
  }
  if (closed()) return "closed";
  return stop("done");
}
