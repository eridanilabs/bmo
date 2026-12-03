import { z } from "zod";
import { resampleLinear } from "../audio/resample.js";
import { pcmToWav } from "../audio/wav.js";

/** whisper.cpp's native rate, and the device's uplink rate (no resampling needed). */
export const STT_SAMPLE_RATE = 16000;

export interface Transcript {
  /** Cleaned text; empty when nothing was said. */
  readonly text: string;
  /** Length of the audio that was transcribed. */
  readonly audioMs: number;
  /** Time spent transcribing (0 when skipped). */
  readonly elapsedMs: number;
}

export interface TranscribeOptions {
  signal?: AbortSignal;
}

export interface SpeechToText {
  transcribe(pcm: Int16Array, sampleRate: number, options?: TranscribeOptions): Promise<Transcript>;
}

export class SttError extends Error {
  override readonly name = "SttError";
}

/**
 * Whisper marks non-speech with bracketed or starred tags: `[BLANK_AUDIO]`, `(wind blowing)`,
 * `[Music]`, `*laughs*`. None of them are words the user said.
 */
const NON_SPEECH_TAG = /\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|♪+/g;

/** Trims Whisper's output and removes non-speech tags. Returns "" if nothing spoken is left. */
export function cleanTranscript(raw: string): string {
  const text = raw.replace(NON_SPEECH_TAG, " ").replace(/\s+/g, " ").trim();
  // Whatever is left after removing tags must contain a letter or digit to count as speech.
  return /[\p{L}\p{N}]/u.test(text) ? text : "";
}

const inferenceResponse = z.union([
  z.object({ text: z.string() }),
  z.object({ error: z.string() }),
]);

export interface WhisperServerSttOptions {
  /** Base URL of whisper.cpp's `whisper-server`, e.g. `http://127.0.0.1:8080`. */
  url: string;
  /** Per-request timeout. Default 15 s. */
  timeoutMs?: number;
  /** Shorter audio is not sent at all and gives an empty transcript. Default 250 ms. */
  minAudioMs?: number;
  /** For tests. */
  fetch?: typeof fetch;
}

/** Speech-to-text through whisper.cpp's `whisper-server` (`POST /inference`); see docs/speech.md. */
export class WhisperServerStt implements SpeechToText {
  readonly endpoint: string;
  private readonly timeoutMs: number;
  private readonly minAudioMs: number;
  private readonly fetch: typeof fetch;

  constructor(options: WhisperServerSttOptions) {
    const base = options.url.endsWith("/") ? options.url : `${options.url}/`;
    this.endpoint = new URL("inference", base).href;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.minAudioMs = options.minAudioMs ?? 250;
    this.fetch = options.fetch ?? globalThis.fetch;
  }

  async transcribe(
    pcm: Int16Array,
    sampleRate: number,
    options: TranscribeOptions = {},
  ): Promise<Transcript> {
    const audioMs = (pcm.length / sampleRate) * 1000;
    if (audioMs < this.minAudioMs) return { text: "", audioMs, elapsedMs: 0 };

    const pcm16k =
      sampleRate === STT_SAMPLE_RATE ? pcm : resampleLinear(pcm, sampleRate, STT_SAMPLE_RATE);
    const form = new FormData();
    form.append(
      "file",
      new Blob([new Uint8Array(pcmToWav(pcm16k, STT_SAMPLE_RATE))], { type: "audio/wav" }),
      "utterance.wav",
    );
    form.append("response_format", "json");
    form.append("temperature", "0.0");

    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const started = performance.now();
    let body: unknown;
    try {
      const res = await this.fetch(this.endpoint, { method: "POST", body: form, signal });
      if (!res.ok) {
        const detail = (await res.text().catch(() => "")).slice(0, 200);
        throw new SttError(
          `whisper-server returned HTTP ${String(res.status)}${detail ? `: ${detail}` : ""}`,
        );
      }
      body = await res.json();
    } catch (err) {
      if (options.signal?.aborted) throw err;
      if (err instanceof SttError) throw err;
      if (timeout.aborted) {
        throw new SttError(`whisper-server timed out after ${String(this.timeoutMs)} ms`, {
          cause: err,
        });
      }
      throw new SttError(`whisper-server request to ${this.endpoint} failed`, { cause: err });
    }

    const parsed = inferenceResponse.safeParse(body);
    if (!parsed.success) throw new SttError("whisper-server sent an unexpected response");
    if ("error" in parsed.data) throw new SttError(`whisper-server error: ${parsed.data.error}`);
    return {
      text: cleanTranscript(parsed.data.text),
      audioMs,
      elapsedMs: performance.now() - started,
    };
  }
}
