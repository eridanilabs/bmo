/** Points in a turn, in the order they normally happen. */
export type TurnMark =
  "transcript" | "firstDelta" | "firstSentence" | "firstAudio" | "question" | "brainDone" | "end";

export type TurnTimings = Partial<Record<`${TurnMark}Ms`, number>>;

/**
 * Times a turn from the moment its utterance ended. Each mark keeps the first time it was reached:
 * - `transcript`: STT returned (Opus decode plus Whisper).
 * - `firstDelta`: the brain's first text.
 * - `firstSentence`: the first sentence was handed to TTS.
 * - `firstAudio`: the first sentence started playing (its first frame went to the device).
 * - `question`: BMO asked the user a yes/no question. Later marks include their answer time.
 * - `brainDone`: the brain finished its reply.
 * - `end`: the turn ended, however it ended.
 */
export class TurnTimer {
  private readonly now: () => number;
  private readonly start: number;
  private readonly marks = new Map<TurnMark, number>();

  constructor(now: () => number = () => performance.now()) {
    this.now = now;
    this.start = now();
  }

  mark(mark: TurnMark): void {
    if (!this.marks.has(mark)) this.marks.set(mark, this.now() - this.start);
  }

  /** Milliseconds from the utterance ending to each mark reached, e.g. `{ transcriptMs: 412 }`. */
  timings(): TurnTimings {
    const out: TurnTimings = {};
    for (const [mark, ms] of this.marks) out[`${mark}Ms`] = Math.round(ms);
    return out;
  }
}
