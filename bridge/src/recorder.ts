import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { OpusDecoder, type OpusSampleRate } from "./audio/opus.js";
import { pcmToWav } from "./audio/wav.js";
import type { Logger } from "./logger.js";

/** Sees every Opus packet a session receives and sends. */
export interface AudioTap {
  uplink(packet: Buffer): void;
  downlink(packet: Buffer): void;
  /** Called once when the session closes. */
  close(): unknown;
}

export interface RecorderOptions {
  dir: string;
  deviceId: string;
  sessionId: string;
  uplinkSampleRate: number;
  downlinkSampleRate: number;
  logger: Logger;
  /** Per direction; packets beyond this are not recorded. Default 20000 (20 min at 60 ms). */
  maxPackets?: number;
  now?: Date;
}

const OPUS_RATES = new Set([8000, 12000, 16000, 24000, 48000]);

/**
 * Keeps a session's uplink and downlink Opus packets and, when the session closes, writes each
 * direction to a WAV file under `dir` (enabled with RECORD_DIR). Packets are concatenated, so
 * gaps between utterances and between replies are not preserved.
 */
export class SessionRecorder implements AudioTap {
  private readonly options: RecorderOptions;
  private readonly maxPackets: number;
  private readonly up: Buffer[] = [];
  private readonly down: Buffer[] = [];
  private readonly started: Date;
  private closed = false;
  private warnedFull = false;

  constructor(options: RecorderOptions) {
    this.options = options;
    this.maxPackets = options.maxPackets ?? 20_000;
    this.started = options.now ?? new Date();
  }

  uplink(packet: Buffer): void {
    this.keep(this.up, packet);
  }

  downlink(packet: Buffer): void {
    this.keep(this.down, packet);
  }

  /** Writes the WAV files and returns their paths. Directions with no audio are skipped. */
  async close(): Promise<string[]> {
    if (this.closed) return [];
    this.closed = true;
    const { dir, deviceId, sessionId, logger } = this.options;
    const stamp = this.started.toISOString().replace(/[:.]/g, "-");
    const base = `${stamp}_${deviceId.replace(/:/g, "")}_${sessionId.slice(0, 8)}`;
    const written: string[] = [];
    for (const [name, packets, rate] of [
      ["uplink", this.up, this.options.uplinkSampleRate],
      ["downlink", this.down, this.options.downlinkSampleRate],
    ] as const) {
      if (packets.length === 0) continue;
      if (!OPUS_RATES.has(rate)) {
        logger.warn({ direction: name, sampleRate: rate }, "recorder: unsupported sample rate");
        continue;
      }
      let corrupt = 0;
      const pcm = new OpusDecoder(rate as OpusSampleRate).decodeAll(packets, () => {
        corrupt++;
      });
      const file = path.join(dir, `${base}_${name}.wav`);
      await mkdir(dir, { recursive: true });
      await writeFile(file, pcmToWav(pcm, rate));
      written.push(file);
      logger.info(
        { file, packets: packets.length, corrupt, seconds: pcm.length / rate },
        "recorder: wrote session audio",
      );
    }
    return written;
  }

  private keep(list: Buffer[], packet: Buffer) {
    if (this.closed) return;
    if (list.length < this.maxPackets) {
      list.push(packet);
    } else if (!this.warnedFull) {
      this.warnedFull = true;
      this.options.logger.warn({ maxPackets: this.maxPackets }, "recorder: full, dropping audio");
    }
  }
}
