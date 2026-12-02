/**
 * Linear-interpolation resampler for 16-bit mono PCM. Good enough for speech between nearby rates
 * (e.g. Piper's 22.05 kHz to the 24 kHz downlink). It does no anti-alias filtering, so prefer
 * producing audio at the target rate when large downsampling ratios are involved.
 */
export function resampleLinear(pcm: Int16Array, fromRate: number, toRate: number): Int16Array {
  if (!(fromRate > 0 && toRate > 0)) throw new RangeError("sample rates must be positive");
  if (fromRate === toRate || pcm.length === 0) return pcm.slice();
  const outLength = Math.round((pcm.length * toRate) / fromRate);
  const out = new Int16Array(outLength);
  const step = fromRate / toRate;
  const last = pcm.length - 1;
  for (let i = 0; i < outLength; i++) {
    const pos = i * step;
    const i0 = Math.min(Math.floor(pos), last);
    const i1 = Math.min(i0 + 1, last);
    const frac = pos - i0;
    out[i] = Math.round((pcm[i0] ?? 0) * (1 - frac) + (pcm[i1] ?? 0) * frac);
  }
  return out;
}
