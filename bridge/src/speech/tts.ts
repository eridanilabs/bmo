import { DOWNLINK_SAMPLE_RATE, OpusEncoder } from "../audio/opus.js";
import { resampleLinear } from "../audio/resample.js";
import { wavToPcm, type PcmAudio } from "../audio/wav.js";

export interface SynthesizeOptions {
  signal?: AbortSignal;
}

export interface Speech {
  /** 16-bit mono PCM; empty for text with nothing to say. */
  readonly pcm: Int16Array;
  readonly sampleRate: number;
  /** Time spent synthesizing (0 when skipped). */
  readonly elapsedMs: number;
}

export interface TextToSpeech {
  synthesize(text: string, options?: SynthesizeOptions): Promise<Speech>;
}

export class TtsError extends Error {
  override readonly name = "TtsError";
}

/** True if `text` has something to pronounce (Piper rejects empty text with HTTP 500). */
export function isSpeakable(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

/**
 * Resamples speech to the device's 24 kHz downlink rate and encodes it as 60 ms Opus packets, the
 * last one padded with silence.
 */
export function speechToOpus(speech: Pick<Speech, "pcm" | "sampleRate">): Buffer[] {
  if (speech.pcm.length === 0) return [];
  const pcm = resampleLinear(speech.pcm, speech.sampleRate, DOWNLINK_SAMPLE_RATE);
  const encoder = new OpusEncoder(DOWNLINK_SAMPLE_RATE);
  return [...encoder.push(pcm), ...encoder.flush()];
}

/** Synthesizes `text` and returns it as downlink Opus packets ready for `playOpus`. */
export async function synthesizeOpus(
  tts: TextToSpeech,
  text: string,
  options: SynthesizeOptions = {},
): Promise<Buffer[]> {
  return speechToOpus(await tts.synthesize(text, options));
}

export interface PiperHttpTtsOptions {
  /** Base URL of Piper's HTTP server, e.g. `http://127.0.0.1:5000`. */
  url: string;
  /** Voice name (a voice in the server's data dir). Default: the server's default voice. */
  voice?: string;
  /** Speaking rate: phoneme length multiplier; < 1 is faster. Default: the voice's own. */
  lengthScale?: number;
  /** Per-request timeout. Default 15 s. */
  timeoutMs?: number;
  /** For tests. */
  fetch?: typeof fetch;
}

/** Text-to-speech through Piper's HTTP server (`POST /synthesize`); see docs/speech.md. */
export class PiperHttpTts implements TextToSpeech {
  readonly endpoint: string;
  private readonly voice: string | undefined;
  private readonly lengthScale: number | undefined;
  private readonly timeoutMs: number;
  private readonly fetch: typeof fetch;

  constructor(options: PiperHttpTtsOptions) {
    const base = options.url.endsWith("/") ? options.url : `${options.url}/`;
    this.endpoint = new URL("synthesize", base).href;
    this.voice = options.voice;
    this.lengthScale = options.lengthScale;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.fetch = options.fetch ?? globalThis.fetch;
  }

  async synthesize(text: string, options: SynthesizeOptions = {}): Promise<Speech> {
    const trimmed = text.trim();
    if (!isSpeakable(trimmed)) {
      return { pcm: new Int16Array(0), sampleRate: DOWNLINK_SAMPLE_RATE, elapsedMs: 0 };
    }
    const body = JSON.stringify({
      text: trimmed,
      ...(this.voice ? { voice: this.voice } : {}),
      ...(this.lengthScale ? { length_scale: this.lengthScale } : {}),
    });

    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const started = performance.now();
    let wav: Uint8Array;
    try {
      const res = await this.fetch(this.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal,
      });
      // Piper's error pages are Flask HTML with no detail worth passing on.
      if (!res.ok) throw new TtsError(`Piper returned HTTP ${String(res.status)}`);
      // Piper labels the WAV as text/html, so don't check the content type.
      wav = new Uint8Array(await res.arrayBuffer());
    } catch (err) {
      if (options.signal?.aborted) throw err;
      if (err instanceof TtsError) throw err;
      if (timeout.aborted) {
        throw new TtsError(`Piper timed out after ${String(this.timeoutMs)} ms`, { cause: err });
      }
      throw new TtsError(`Piper request to ${this.endpoint} failed`, { cause: err });
    }

    let audio: PcmAudio;
    try {
      audio = wavToPcm(wav);
    } catch (err) {
      throw new TtsError("Piper sent audio that isn't a 16-bit PCM WAV", { cause: err });
    }
    if (audio.channels !== 1) throw new TtsError(`Piper sent ${String(audio.channels)} channels`);
    return {
      pcm: audio.pcm,
      sampleRate: audio.sampleRate,
      elapsedMs: performance.now() - started,
    };
  }
}
