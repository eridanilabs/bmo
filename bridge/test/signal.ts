/** Test signals and measurements. */

export function sine(freq: number, rate: number, seconds: number, amplitude = 8000): Int16Array {
  const out = new Int16Array(Math.round(rate * seconds));
  for (let i = 0; i < out.length; i++) {
    out[i] = Math.round(amplitude * Math.sin((2 * Math.PI * freq * i) / rate));
  }
  return out;
}

export function rms(pcm: Int16Array): number {
  let sum = 0;
  for (const s of pcm) sum += s * s;
  return Math.sqrt(sum / pcm.length);
}

/** Signal power at one frequency (Goertzel). */
export function power(pcm: Int16Array, freq: number, rate: number): number {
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

/** Deterministic white noise at roughly `levelDb` dBFS RMS. */
export function noise(rate: number, seconds: number, levelDb: number, seed = 1): Int16Array {
  const out = new Int16Array(Math.round(rate * seconds));
  const amp = 32768 * 10 ** (levelDb / 20); // uniform in [-a√3, a√3] has RMS a
  let x = seed;
  for (let i = 0; i < out.length; i++) {
    x = (x * 1103515245 + 12345) % 2147483648;
    out[i] = Math.round(amp * Math.sqrt(3) * ((x / 2147483648) * 2 - 1));
  }
  return out;
}

/**
 * Speech-like test signal at roughly `levelDb` dBFS: a 140 Hz voice with harmonics, a 4 Hz
 * syllable envelope and a 150 ms gap between "words" every 1.2 s.
 */
export function speechLike(rate: number, seconds: number, levelDb: number): Int16Array {
  const raw = new Float64Array(Math.round(rate * seconds));
  let sum = 0;
  for (let i = 0; i < raw.length; i++) {
    const t = i / rate;
    if (t % 1.2 > 1.05) continue;
    const env = 0.35 + 0.65 * Math.abs(Math.sin(Math.PI * 4 * t));
    let v = 0;
    for (let h = 1; h <= 5; h++) v += Math.sin(2 * Math.PI * 140 * h * t) / h;
    const x = env * v;
    raw[i] = x;
    sum += x * x;
  }
  const gain = (32768 * 10 ** (levelDb / 20)) / Math.sqrt(sum / raw.length);
  return Int16Array.from(raw, (v) => Math.round(v * gain));
}

/** Sample-wise sum, clipped. The result has the length of the longest input. */
export function mix(...parts: Int16Array[]): Int16Array {
  const out = new Int16Array(Math.max(...parts.map((p) => p.length)));
  for (const p of parts) {
    for (let i = 0; i < p.length; i++) {
      out[i] = Math.max(-32768, Math.min(32767, (out[i] ?? 0) + (p[i] ?? 0)));
    }
  }
  return out;
}

/** Splits PCM into whole frames of `size` samples (a trailing partial frame is dropped). */
export function frames(pcm: Int16Array, size: number): Int16Array[] {
  const out: Int16Array[] = [];
  for (let i = 0; i + size <= pcm.length; i += size) out.push(pcm.subarray(i, i + size));
  return out;
}
