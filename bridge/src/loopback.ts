import {
  DOWNLINK_SAMPLE_RATE,
  FRAME_DURATION_MS,
  OpusDecoder,
  OpusEncoder,
  type OpusSampleRate,
} from "./audio/opus.js";
import { resampleLinear } from "./audio/resample.js";
import type { Endpointer } from "./endpointer.js";
import { playOpus, type PlaybackOptions } from "./playback.js";
import type { DeviceSession, SessionHandlers, Utterance } from "./session.js";

export interface LoopbackOptions {
  /** Paused while playing, so the device's mic (live in realtime mode) doesn't re-trigger it. */
  endpointer?: Endpointer;
  playback?: Omit<PlaybackOptions, "text" | "signal">;
}

/** Re-encodes an utterance (uplink Opus, usually 16 kHz) as downlink Opus at 24 kHz. */
export function uplinkToDownlink(frames: readonly Buffer[], uplinkSampleRate: number): Buffer[] {
  const pcm = new OpusDecoder(uplinkSampleRate as OpusSampleRate).decodeAll(frames);
  const encoder = new OpusEncoder(DOWNLINK_SAMPLE_RATE);
  const resampled = resampleLinear(pcm, uplinkSampleRate, DOWNLINK_SAMPLE_RATE);
  return [...encoder.push(resampled), ...encoder.flush()];
}

/**
 * Session handlers that play each utterance straight back to the device (LOOPBACK=1): the M2
 * audio-path test, with no speech services or Copilot involved.
 */
export function loopbackHandlers(options: LoopbackOptions = {}): SessionHandlers {
  let playing: AbortController | undefined;
  const cancel = () => {
    playing?.abort();
  };

  return {
    onUtterance: async (session: DeviceSession, utterance: Utterance) => {
      cancel();
      const controller = new AbortController();
      playing = controller;
      const packets = uplinkToDownlink(utterance.frames, session.uplinkSampleRate);
      const seconds = (packets.length * FRAME_DURATION_MS) / 1000;
      session.logger.info({ frames: packets.length, seconds }, "loopback: playing utterance back");
      options.endpointer?.pause();
      try {
        const result = await playOpus(session, packets, {
          ...options.playback,
          text: `Loopback: ${seconds.toFixed(1)} s`,
          signal: controller.signal,
        });
        session.logger.info({ result }, "loopback: done");
      } finally {
        // A newer utterance may have replaced this one; it resumes the endpointer when done.
        if (playing === controller) {
          playing = undefined;
          options.endpointer?.resume();
        }
      }
    },
    onAbort: cancel,
    onClose: cancel,
  };
}
