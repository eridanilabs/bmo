import type { Logger } from "./logger.js";
import {
  playOpus,
  type PlaybackItem,
  type PlaybackOptions,
  type PlaybackResult,
  type PlaybackTarget,
} from "./playback.js";
import { synthesizeOpus, type TextToSpeech } from "./speech/tts.js";

export interface SpeechQueueOptions {
  tts: TextToSpeech;
  /** Sentences synthesized ahead, counting the one playing. Default 2. */
  lookahead?: number;
  playback?: Omit<PlaybackOptions, "text" | "signal" | "onSentence">;
  /** Called when a sentence starts playing, with its index among the sentences pushed. */
  onSentence?: (text: string, index: number) => void;
  /**
   * Called as soon as synthesis fails (the device has been sent `tts stop`), so the caller can stop
   * producing sentences instead of finding out at `end()`.
   */
  onError?: (err: unknown) => void;
  logger?: Logger;
}

interface Entry {
  readonly text: string;
  packets?: Promise<Buffer[]>;
}

/**
 * Speaks a reply sentence by sentence as it streams in. `push()` queues a sentence; synthesis runs
 * up to `lookahead` sentences ahead of playback, and all sentences play in order inside one
 * `tts start` … `tts stop`, paced by `playOpus`. Playback starts with the first sentence; if the
 * next one isn't ready yet the device just waits in the speaking state. `end()` says no more are
 * coming and resolves when everything has played. `flush()` cancels synthesis and stops playback
 * straight away (the device's `abort`, barge-in).
 *
 * One reply per queue.
 */
export class SpeechQueue {
  private readonly target: PlaybackTarget;
  private readonly options: SpeechQueueOptions;
  private readonly lookahead: number;
  private readonly entries: Entry[] = [];
  private readonly controller = new AbortController();
  /** Index of the sentence playback is on or waiting for. */
  private current = 0;
  private ended = false;
  private wake: (() => void) | undefined;
  private playing: Promise<PlaybackResult> | undefined;

  constructor(target: PlaybackTarget, options: SpeechQueueOptions) {
    this.target = target;
    this.options = options;
    this.lookahead = Math.max(1, options.lookahead ?? 2);
  }

  get flushed(): boolean {
    return this.controller.signal.aborted;
  }

  /** Number of sentences pushed so far. */
  get length(): number {
    return this.entries.length;
  }

  /** Queues a sentence. Ignored after `end()` or `flush()`. */
  push(text: string): void {
    if (this.ended || this.flushed) return;
    this.entries.push({ text });
    this.prefetch();
    if (!this.playing) {
      this.playing = this.play();
      // end() also returns this promise, so the failure isn't unhandled if nobody calls it.
      this.playing.catch((err: unknown) => this.options.onError?.(err));
    }
    this.notify();
  }

  /**
   * No more sentences. Resolves when they have all played: `done`, or `aborted` after `flush()`,
   * or `closed` if the session went away. Resolves straight away if nothing was pushed. Rejects if
   * synthesis failed (the device has been sent `tts stop`).
   */
  async end(): Promise<PlaybackResult> {
    this.ended = true;
    this.notify();
    return this.playing ?? (this.flushed ? "aborted" : "done");
  }

  /** Stops synthesis and playback now; the device gets `tts stop` if anything was playing. */
  flush(): void {
    if (this.flushed) return;
    this.controller.abort();
    this.notify();
  }

  private notify() {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }

  /** Starts synthesis for the sentences within the lookahead window. */
  private prefetch() {
    const last = Math.min(this.entries.length, this.current + this.lookahead);
    for (let index = this.current; index < last; index++) {
      const entry = this.entries[index];
      if (!entry || entry.packets) continue;
      const started = performance.now();
      entry.packets = synthesizeOpus(this.options.tts, entry.text, {
        signal: this.controller.signal,
      });
      entry.packets.then(
        (p) => {
          this.options.logger?.debug(
            { index, frames: p.length, ms: Math.round(performance.now() - started) },
            "speech: synthesized",
          );
        },
        // items() awaits it and gets the error; this only stops a never-played failure being unhandled.
        () => undefined,
      );
    }
  }

  private async *items(): AsyncGenerator<PlaybackItem> {
    for (; ; this.current++) {
      while (this.current >= this.entries.length) {
        if (this.ended || this.flushed) return;
        await new Promise<void>((resolve) => (this.wake = resolve));
      }
      if (this.flushed) return;
      this.prefetch();
      const index = this.current;
      const entry = this.entries[index];
      if (!entry?.packets) return;
      const packets = await entry.packets;
      if (packets.length === 0) continue;
      yield { text: entry.text, index };
      yield* packets;
    }
  }

  private async play(): Promise<PlaybackResult> {
    const result = await playOpus(this.target, this.items(), {
      ...this.options.playback,
      signal: this.controller.signal,
      onSentence: ({ text, index }) => this.options.onSentence?.(text, index ?? -1),
    });
    this.options.logger?.debug({ result, sentences: this.entries.length }, "speech: finished");
    return result;
  }
}
