import { setTimeout as sleep } from "node:timers/promises";
import { FRAME_DURATION_MS } from "./audio/opus.js";
import type { DeviceSession } from "./session.js";

export type PlaybackTarget = Pick<DeviceSession, "send" | "sendAudio" | "isOpen">;

/** Text shown on the device when the packets after it start playing. */
export interface SentenceMark {
  readonly text: string;
  /** Passed back to `onSentence`, e.g. the sentence's position in a reply. */
  readonly index?: number;
}

/** An Opus packet or a sentence mark. */
export type PlaybackItem = Buffer | SentenceMark;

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
  /** Called as each sentence's `sentence_start` is sent (when its audio starts playing). */
  onSentence?: (sentence: SentenceMark) => void;
  signal?: AbortSignal;
}

export type PlaybackResult = "done" | "aborted" | "closed";

/**
 * Plays Opus packets on the device: `tts start` (and `sentence_start` with `text`), the packets
 * paced to the device's playback rate, then `tts stop` once they have been heard. `tts stop`
 * moves the device on to listening or idle, so sending it early would cut the audio off.
 *
 * `items` may be async (streaming TTS): if it can't keep up, frames go out as soon as they arrive.
 * A `{text}` item sends `sentence_start` when the audio queued before it has played, so the text on
 * screen follows the speech. On abort, sends `tts stop` straight away.
 */
export async function playOpus(
  target: PlaybackTarget,
  items: Iterable<PlaybackItem> | AsyncIterable<PlaybackItem>,
  options: PlaybackOptions = {},
): Promise<PlaybackResult> {
  const frameMs = options.frameMs ?? FRAME_DURATION_MS;
  const ahead = (options.prebufferFrames ?? 5) * frameMs;
  const { signal } = options;
  // Functions, not property reads, so narrowing doesn't assume these can't change across awaits.
  const aborted = () => signal?.aborted === true;
  const closed = () => !target.isOpen;

  const captions = new Set<NodeJS.Timeout>();
  const caption = (sentence: SentenceMark, delayMs: number) => {
    const show = () => {
      if (!target.isOpen) return;
      target.send({ type: "tts", state: "sentence_start", text: sentence.text });
      options.onSentence?.(sentence);
    };
    if (delayMs <= 0) {
      show();
      return;
    }
    const timer = setTimeout(() => {
      captions.delete(timer);
      show();
    }, delayMs);
    captions.add(timer);
  };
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
  if (options.text) caption({ text: options.text }, 0);

  try {
    await wait(options.startDelayMs ?? 100);
    // When the device will have played everything sent so far, assuming it starts on arrival.
    let playedUntil = performance.now();
    for await (const item of items) {
      if (aborted()) return stop("aborted");
      if (!Buffer.isBuffer(item)) {
        caption(item, playedUntil - performance.now());
        continue;
      }
      await wait(playedUntil - ahead - performance.now());
      if (closed()) return "closed";
      target.sendAudio(item);
      playedUntil = Math.max(playedUntil, performance.now()) + frameMs;
    }
    if (aborted()) return stop("aborted");
    await wait(playedUntil - performance.now() + (options.tailMs ?? 150));
  } catch (err) {
    if (aborted()) return stop("aborted");
    // e.g. TTS failed mid-stream: don't leave the device stuck in the speaking state.
    stop("done");
    throw err;
  } finally {
    for (const timer of captions) clearTimeout(timer);
  }
  if (closed()) return "closed";
  return stop("done");
}
