import { OpusDecoder, type OpusSampleRate } from "./audio/opus.js";
import type { SpeechToText } from "./speech/stt.js";
import type { DeviceSession, SessionHandlers, Utterance } from "./session.js";

export interface TranscribeHandlerOptions {
  stt: SpeechToText;
  /** Called with each non-empty transcript, e.g. to start a turn. */
  onTranscript?: (session: DeviceSession, text: string) => void | Promise<void>;
}

/**
 * Session handlers that transcribe each utterance and show the text on the device (`stt` message).
 * Empty transcripts (noise, coughs) are dropped. On STT failure the device shows an alert.
 */
export function transcribeHandlers(options: TranscribeHandlerOptions): SessionHandlers {
  const pending = new Set<AbortController>();
  const cancelAll = () => {
    for (const c of pending) c.abort();
  };

  return {
    onUtterance: async (session: DeviceSession, utterance: Utterance) => {
      const controller = new AbortController();
      pending.add(controller);
      try {
        const rate = session.uplinkSampleRate;
        const pcm = new OpusDecoder(rate as OpusSampleRate).decodeAll(utterance.frames);
        const { text, audioMs, elapsedMs } = await options.stt.transcribe(pcm, rate, {
          signal: controller.signal,
        });
        const timing = { audioMs: Math.round(audioMs), elapsedMs: Math.round(elapsedMs) };
        if (!text) {
          session.logger.info(timing, "stt: no speech");
          return;
        }
        session.logger.info({ ...timing, text }, "stt: transcript");
        session.send({ type: "stt", text });
        await options.onTranscript?.(session, text);
      } catch (err) {
        if (controller.signal.aborted) return;
        session.logger.error({ err }, "stt: failed");
        session.send({
          type: "alert",
          status: "Error",
          message: "Speech-to-text isn't available",
          emotion: "sad",
        });
      } finally {
        pending.delete(controller);
      }
    },
    onAbort: cancelAll,
    onClose: cancelAll,
  };
}
