/** Minimal 16-bit PCM WAV read/write, for STT/TTS adapters and debugging captures. */

export interface PcmAudio {
  pcm: Int16Array;
  sampleRate: number;
  channels: number;
}

export function pcmToWav(pcm: Int16Array, sampleRate: number, channels = 1): Buffer {
  const dataBytes = pcm.length * 2;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataBytes, 40);
  const data = Buffer.from(pcm.buffer, pcm.byteOffset, dataBytes);
  return Buffer.concat([header, data]);
}

/** Parses a 16-bit PCM WAV, skipping non-audio chunks (LIST, etc.). Throws on anything else. */
export function wavToPcm(wav: Uint8Array): PcmAudio {
  const buf = Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength);
  if (buf.length < 12 || buf.toString("ascii", 0, 4) !== "RIFF") {
    throw new Error("wav: not a RIFF file");
  }
  if (buf.toString("ascii", 8, 12) !== "WAVE") throw new Error("wav: not a WAVE file");

  let fmt: { channels: number; sampleRate: number } | undefined;
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    let size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === "fmt ") {
      const format = buf.readUInt16LE(body);
      const bits = buf.readUInt16LE(body + 14);
      if (format !== 1 || bits !== 16) {
        throw new Error(
          `wav: only 16-bit PCM is supported (format ${String(format)}, ${String(bits)} bits)`,
        );
      }
      fmt = { channels: buf.readUInt16LE(body + 2), sampleRate: buf.readUInt32LE(body + 4) };
    } else if (id === "data") {
      if (!fmt) throw new Error("wav: data chunk before fmt chunk");
      // Streaming writers (e.g. some TTS servers) leave the size as 0 or 0xffffffff.
      if (size === 0 || size === 0xffffffff || body + size > buf.length) size = buf.length - body;
      const samples = Math.floor(size / 2);
      const pcm = new Int16Array(samples);
      for (let i = 0; i < samples; i++) pcm[i] = buf.readInt16LE(body + i * 2);
      return { pcm, ...fmt };
    }
    offset = body + size + (size % 2);
  }
  throw new Error("wav: no data chunk");
}
