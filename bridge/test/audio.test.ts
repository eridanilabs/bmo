import { describe, expect, it } from "vitest";
import {
  DOWNLINK_SAMPLE_RATE,
  OpusDecoder,
  OpusEncoder,
  UPLINK_SAMPLE_RATE,
  concatPcm,
  frameSamples,
  type OpusSampleRate,
} from "../src/audio/opus.js";
import { resampleLinear } from "../src/audio/resample.js";
import { pcmToWav, wavToPcm } from "../src/audio/wav.js";

function sine(freq: number, rate: number, seconds: number, amplitude = 8000): Int16Array {
  const out = new Int16Array(Math.round(rate * seconds));
  for (let i = 0; i < out.length; i++) {
    out[i] = Math.round(amplitude * Math.sin((2 * Math.PI * freq * i) / rate));
  }
  return out;
}

function rms(pcm: Int16Array): number {
  let sum = 0;
  for (const s of pcm) sum += s * s;
  return Math.sqrt(sum / pcm.length);
}

/** Signal power at one frequency (Goertzel). */
function power(pcm: Int16Array, freq: number, rate: number): number {
  const k = 2 * Math.cos((2 * Math.PI * freq) / rate);
  let s1 = 0;
  let s2 = 0;
  for (const x of pcm) {
    const s = x + k * s1 - s2;
    s2 = s1;
    s1 = s;
  }
  return s1 * s1 + s2 * s2 - k * s1 * s2;
}

describe("Opus", () => {
  it.each([UPLINK_SAMPLE_RATE, DOWNLINK_SAMPLE_RATE] as OpusSampleRate[])(
    "round-trips a 440 Hz tone at %i Hz",
    (rate) => {
      const input = sine(440, rate, 1.2);
      const encoder = new OpusEncoder(rate);
      const packets = encoder.push(input);
      expect(packets).toHaveLength(20);
      expect(encoder.flush()).toEqual([]);

      const output = new OpusDecoder(rate).decodeAll(packets);
      expect(output).toHaveLength(input.length);
      // Skip codec warm-up; compare level and pitch rather than samples (Opus is perceptual).
      const steady = output.subarray(frameSamples(rate) * 2);
      expect(rms(steady) / rms(input)).toBeGreaterThan(0.8);
      expect(rms(steady) / rms(input)).toBeLessThan(1.2);
      expect(power(steady, 440, rate)).toBeGreaterThan(100 * power(steady, 1000, rate));
    },
  );

  it("frames arbitrary chunk sizes and pads the final frame on flush", () => {
    const encoder = new OpusEncoder(24000);
    const pcm = sine(300, 24000, 0.2); // 4800 samples = 3.33 frames
    const packets = [
      ...encoder.push(pcm.subarray(0, 1000)),
      ...encoder.push(pcm.subarray(1000, 3500)),
      ...encoder.push(pcm.subarray(3500)),
    ];
    expect(packets).toHaveLength(3);
    packets.push(...encoder.flush());
    expect(packets).toHaveLength(4);
    expect(new OpusDecoder(24000).decodeAll(packets)).toHaveLength(4 * 1440);
  });

  it("returns independent buffers from successive calls", () => {
    const encoder = new OpusEncoder(16000);
    const decoder = new OpusDecoder(16000);
    const a = encoder.encodeFrame(sine(440, 16000, 0.06));
    const aCopy = Buffer.from(a);
    const b = encoder.encodeFrame(sine(2000, 16000, 0.06, 2000));
    expect(a).toEqual(aCopy);
    const pa = decoder.decode(a);
    const paCopy = pa.slice();
    decoder.decode(b);
    expect(pa).toEqual(paCopy);
  });

  it("rejects wrong frame sizes and skips corrupt packets", () => {
    const encoder = new OpusEncoder(16000);
    expect(() => encoder.encodeFrame(new Int16Array(100))).toThrow(RangeError);
    const good = encoder.encodeFrame(sine(440, 16000, 0.06));
    const errors: number[] = [];
    const pcm = new OpusDecoder(16000).decodeAll(
      [good, Buffer.alloc(0), Buffer.from([0xff, 0xff, 0xff]), good],
      (_, i) => {
        errors.push(i);
      },
    );
    expect(errors).toEqual([1, 2]);
    expect(pcm).toHaveLength(2 * 960);
  });

  it("concatenates PCM", () => {
    expect(concatPcm([Int16Array.of(1, 2), Int16Array.of(), Int16Array.of(3)])).toEqual(
      Int16Array.of(1, 2, 3),
    );
  });
});

describe("resampleLinear", () => {
  it("converts Piper's 22.05 kHz to 24 kHz and keeps the pitch", () => {
    const input = sine(440, 22050, 1);
    const output = resampleLinear(input, 22050, 24000);
    expect(output).toHaveLength(24000);
    expect(power(output, 440, 24000)).toBeGreaterThan(100 * power(output, 1000, 24000));
    expect(rms(output) / rms(input)).toBeCloseTo(1, 1);
  });

  it("copies when rates match and rejects bad rates", () => {
    const input = Int16Array.of(1, 2, 3);
    const out = resampleLinear(input, 16000, 16000);
    expect(out).toEqual(input);
    expect(out).not.toBe(input);
    expect(() => resampleLinear(input, 0, 16000)).toThrow(RangeError);
  });
});

describe("WAV", () => {
  it("round-trips PCM", () => {
    const pcm = sine(440, 16000, 0.1);
    const wav = pcmToWav(pcm, 16000);
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav).toHaveLength(44 + pcm.length * 2);
    expect(wavToPcm(wav)).toEqual({ pcm, sampleRate: 16000, channels: 1 });
  });

  it("skips extra chunks and tolerates streaming data sizes", () => {
    const pcm = Int16Array.of(1, -1, 32767, -32768);
    const wav = pcmToWav(pcm, 22050);
    const list = Buffer.concat([
      Buffer.from("LIST"),
      Buffer.from([3, 0, 0, 0]),
      Buffer.from("abc\0"),
    ]);
    const withList = Buffer.concat([wav.subarray(0, 36), list, wav.subarray(36)]);
    withList.writeUInt32LE(0xffffffff, 36 + list.length + 4);
    expect(wavToPcm(withList)).toEqual({ pcm, sampleRate: 22050, channels: 1 });
  });

  it("rejects non-PCM and malformed input", () => {
    const float = pcmToWav(Int16Array.of(0), 16000);
    float.writeUInt16LE(3, 20);
    expect(() => wavToPcm(float)).toThrow(/16-bit PCM/);
    expect(() => wavToPcm(Buffer.from("nope"))).toThrow(/RIFF/);
    expect(() => wavToPcm(pcmToWav(Int16Array.of(), 16000).subarray(0, 36))).toThrow(/no data/);
  });
});
