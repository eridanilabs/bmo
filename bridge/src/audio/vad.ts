/**
 * Streaming energy-based voice activity detection for end-of-speech detection (endpointing).
 * Works on decoded 16-bit mono PCM, one frame at a time. A frame is "voiced" when its level is
 * above both an absolute minimum and the noise floor plus a margin.
 *
 * The noise floor is the quietest frame of the last few seconds (minimum statistics). Speech has
 * pauses between syllables and words, so this tracks the background even while someone talks.
 * Limitation: a sudden lasting rise in background noise (a fan switching on) looks like speech
 * until it has been the quietest thing for a whole window, giving one short false utterance.
 */

export interface VadConfig {
  /** Frames quieter than this (dBFS) are never speech. */
  minLevelDb: number;
  /** How far above the noise floor (dB) a frame must be to count as speech. */
  marginDb: number;
  /** Voiced time (consecutive) before speech is considered started. */
  startMs: number;
  /** Trailing silence that ends speech. */
  silenceMs: number;
  /** Speech is cut off after this long. */
  maxSpeechMs: number;
  /** `no_speech` fires if speech hasn't started this long after `reset()`. */
  noSpeechMs: number;
}

export const DEFAULT_VAD_CONFIG: VadConfig = {
  minLevelDb: -55,
  marginDb: 12,
  startMs: 180,
  silenceMs: 800,
  maxSpeechMs: 30_000,
  noSpeechMs: 10_000,
};

export type VadEvent =
  | { type: "speech_start" }
  | { type: "speech_end"; reason: "silence" | "max_length"; speechMs: number }
  | { type: "no_speech" };

/** Lowest level reported, for digital silence. */
const SILENCE_DB = -100;
/** How far back the noise floor (minimum level) looks. */
const NOISE_WINDOW_MS = 3000;
/**
 * The first frame seeds the floor, but at most at this level: if someone is already talking when
 * listening starts, their first frame must not become the floor.
 */
const MAX_SEED_DB = -50;

/** RMS level of a PCM frame in dBFS. */
export function levelDb(pcm: Int16Array): number {
  if (pcm.length === 0) return SILENCE_DB;
  let sum = 0;
  for (const s of pcm) sum += s * s;
  const rms = Math.sqrt(sum / pcm.length);
  return rms === 0 ? SILENCE_DB : Math.max(SILENCE_DB, 20 * Math.log10(rms / 32768));
}

export class EnergyVad {
  readonly config: VadConfig;
  /** Levels of recent frames, oldest first, for the noise floor. */
  private history: number[] = [];
  private speaking = false;
  private voicedMs = 0;
  private silentMs = 0;
  private speechMs = 0;
  private waitedMs = 0;
  private noSpeechSent = false;
  private _lastLevelDb = SILENCE_DB;
  private _lastVoiced = false;

  constructor(config: Partial<VadConfig> = {}) {
    this.config = { ...DEFAULT_VAD_CONFIG, ...config };
  }

  get inSpeech(): boolean {
    return this.speaking;
  }

  get noiseFloorDb(): number {
    return this.history.length > 0 ? Math.min(...this.history) : MAX_SEED_DB;
  }

  /** Level (dBFS) of the last frame processed. */
  get lastLevelDb(): number {
    return this._lastLevelDb;
  }

  /** Whether the last frame processed counted as voiced. */
  get lastVoiced(): boolean {
    return this._lastVoiced;
  }

  /**
   * Starts a new listening period already in speech that began `ms` ago, e.g. when another
   * detector heard it first. The noise floor history is kept.
   */
  startSpeech(ms = 0): void {
    this.reset();
    this.speaking = true;
    this.speechMs = ms;
  }

  /** Starts a new listening period. The noise floor history is kept. */
  reset(): void {
    this.speaking = false;
    this.voicedMs = 0;
    this.silentMs = 0;
    this.speechMs = 0;
    this.waitedMs = 0;
    this.noSpeechSent = false;
  }

  /** Feeds one frame. Returns an event when speech starts or ends, or nothing is heard. */
  process(pcm: Int16Array, sampleRate: number): VadEvent | undefined {
    const ms = (pcm.length / sampleRate) * 1000;
    const level = levelDb(pcm);
    const c = this.config;
    if (this.history.length === 0) this.history.push(Math.min(level, MAX_SEED_DB));
    this.history.push(level);
    while (this.history.length > Math.max(2, Math.ceil(NOISE_WINDOW_MS / ms))) this.history.shift();
    const voiced = level >= c.minLevelDb && level >= this.noiseFloorDb + c.marginDb;
    this._lastLevelDb = level;
    this._lastVoiced = voiced;

    if (this.speaking) {
      this.speechMs += ms;
      this.silentMs = voiced ? 0 : this.silentMs + ms;
      if (this.silentMs >= c.silenceMs) return this.end("silence");
      if (this.speechMs >= c.maxSpeechMs) return this.end("max_length");
      return undefined;
    }

    this.waitedMs += ms;
    this.voicedMs = voiced ? this.voicedMs + ms : 0;
    if (this.voicedMs >= c.startMs) {
      this.speaking = true;
      this.speechMs = this.voicedMs;
      this.silentMs = 0;
      return { type: "speech_start" };
    }
    if (!this.noSpeechSent && this.waitedMs >= c.noSpeechMs) {
      this.noSpeechSent = true;
      return { type: "no_speech" };
    }
    return undefined;
  }

  private end(reason: "silence" | "max_length"): VadEvent {
    const speechMs = this.speechMs;
    this.reset();
    return { type: "speech_end", reason, speechMs };
  }
}
