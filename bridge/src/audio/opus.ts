/**
 * Opus encode/decode for the device link, via @evan/opus (prebuilt native libopus with a WASM
 * fallback). See docs/audio.md for why this library was chosen.
 *
 * Uplink (device mic -> bridge): 16 kHz mono, 60 ms frames.
 * Downlink (bridge TTS -> device speaker): 24 kHz mono, 60 ms frames.
 */
import { Decoder, Encoder } from "@evan/opus";

export type OpusSampleRate = 8000 | 12000 | 16000 | 24000 | 48000;

export const UPLINK_SAMPLE_RATE = 16000;
export const DOWNLINK_SAMPLE_RATE = 24000;
export const FRAME_DURATION_MS = 60;

export function frameSamples(sampleRate: OpusSampleRate, frameMs = FRAME_DURATION_MS): number {
  return (sampleRate * frameMs) / 1000;
}

/** Decodes Opus packets to 16-bit mono PCM. One instance per stream: the decoder is stateful. */
export class OpusDecoder {
  readonly sampleRate: OpusSampleRate;
  private readonly decoder: Decoder;

  constructor(sampleRate: OpusSampleRate = UPLINK_SAMPLE_RATE) {
    this.sampleRate = sampleRate;
    this.decoder = new Decoder({ channels: 1, sample_rate: sampleRate });
  }

  decode(packet: Uint8Array): Int16Array {
    // libopus treats an empty packet as packet-loss concealment in WASM but the native binding
    // rejects it. Reject it everywhere: the device never sends one intentionally.
    if (packet.length === 0) throw new RangeError("empty Opus packet");
    const out = this.decoder.decode(packet);
    // The native binding returns a view of a shared buffer that the next call overwrites: copy.
    const pcm = new Int16Array(out.byteLength / 2);
    new Uint8Array(pcm.buffer).set(out);
    return pcm;
  }

  /** Decodes a whole utterance into one PCM buffer. Corrupt packets are skipped. */
  decodeAll(packets: readonly Uint8Array[], onError?: (err: unknown, index: number) => void) {
    const parts: Int16Array[] = [];
    packets.forEach((p, i) => {
      try {
        parts.push(this.decode(p));
      } catch (err) {
        onError?.(err, i);
      }
    });
    return concatPcm(parts);
  }

  reset(): void {
    this.decoder.reset();
  }
}

/** Encodes 16-bit mono PCM into Opus packets of exactly one frame each. */
export class OpusEncoder {
  readonly sampleRate: OpusSampleRate;
  readonly frameSamples: number;
  private readonly encoder: Encoder;
  private pending = new Int16Array(0);

  constructor(sampleRate: OpusSampleRate = DOWNLINK_SAMPLE_RATE, frameMs = FRAME_DURATION_MS) {
    this.sampleRate = sampleRate;
    this.frameSamples = frameSamples(sampleRate, frameMs);
    this.encoder = new Encoder({ channels: 1, sample_rate: sampleRate, application: "voip" });
  }

  /** Encodes exactly one frame (`frameSamples` samples). */
  encodeFrame(frame: Int16Array): Buffer {
    if (frame.length !== this.frameSamples) {
      throw new RangeError(
        `expected ${String(this.frameSamples)} samples, got ${String(frame.length)}`,
      );
    }
    const bytes = new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength);
    return Buffer.from(this.encoder.encode(bytes));
  }

  /**
   * Buffers PCM of any length and returns the packets for every complete frame. The remainder
   * waits for the next call or `flush()`.
   */
  push(pcm: Int16Array): Buffer[] {
    const all = this.pending.length ? concatPcm([this.pending, pcm]) : pcm;
    const packets: Buffer[] = [];
    let offset = 0;
    for (; offset + this.frameSamples <= all.length; offset += this.frameSamples) {
      packets.push(this.encodeFrame(all.subarray(offset, offset + this.frameSamples)));
    }
    this.pending = all.slice(offset);
    return packets;
  }

  /** Encodes any buffered remainder, padded with silence to a full frame. */
  flush(): Buffer[] {
    if (this.pending.length === 0) return [];
    const frame = new Int16Array(this.frameSamples);
    frame.set(this.pending);
    this.pending = new Int16Array(0);
    return [this.encodeFrame(frame)];
  }

  /** Drops buffered PCM and resets codec state (e.g. after an abort). */
  reset(): void {
    this.pending = new Int16Array(0);
    this.encoder.reset();
  }
}

export function concatPcm(parts: readonly Int16Array[]): Int16Array {
  const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}
