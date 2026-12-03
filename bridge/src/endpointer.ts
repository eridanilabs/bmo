import { OpusDecoder, type OpusSampleRate } from "./audio/opus.js";
import { EnergyVad, type VadConfig } from "./audio/vad.js";
import type { DeviceSession, ListenMode } from "./session.js";

export interface EndpointerConfig extends VadConfig {
  /** Audio kept from before speech started, so the first syllable isn't clipped. */
  prerollMs: number;
}

export interface EndpointerEvents {
  onSpeechStart?: (session: DeviceSession) => void;
  /** Nothing was said within `noSpeechMs` of listening starting (or of the last utterance). */
  onNoSpeech?: (session: DeviceSession) => void;
}

/**
 * Server-side end-of-speech detection. In `auto` and `realtime` listen modes the firmware streams
 * the mic without ever sending `listen stop`; this runs a VAD over the uplink and calls
 * `session.endUtterance()` when the user stops talking. Manual (push-to-talk) mode is left alone.
 *
 * One instance per session. Use `onListenStart` and `onAudioFrame` as the session's handlers.
 */
export class Endpointer {
  private readonly vad: EnergyVad;
  private readonly prerollMs: number;
  private readonly events: EndpointerEvents;
  private decoder: OpusDecoder | undefined;
  private active = false;
  private paused = false;

  constructor(config: EndpointerConfig, events: EndpointerEvents = {}) {
    this.vad = new EnergyVad(config);
    this.prerollMs = config.prerollMs;
    this.events = events;
  }

  get inSpeech(): boolean {
    return this.vad.inSpeech;
  }

  /**
   * Stops detection and discards uplink audio, e.g. while the device plays a reply in realtime
   * mode (its mic keeps streaming). Barge-in (#41) will replace this.
   */
  pause(): void {
    this.paused = true;
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.vad.reset();
  }

  readonly onListenStart = (session: DeviceSession, mode: ListenMode | undefined): void => {
    this.active = mode === "auto" || mode === "realtime";
    this.vad.reset();
    if (this.active && !this.decoder) {
      this.decoder = new OpusDecoder(session.uplinkSampleRate as OpusSampleRate);
    }
  };

  readonly onAudioFrame = (session: DeviceSession, frame: Buffer): void => {
    if (!this.active || !this.decoder) return;
    if (this.paused) {
      session.trimBuffer(0);
      return;
    }
    let pcm: Int16Array;
    try {
      pcm = this.decoder.decode(frame);
    } catch (err) {
      session.logger.debug({ err }, "endpointer: undecodable frame");
      return;
    }
    const frameMs = (pcm.length / this.decoder.sampleRate) * 1000;
    const event = this.vad.process(pcm, this.decoder.sampleRate);

    if (!this.vad.inSpeech && event?.type !== "speech_end") {
      // Waiting for speech: keep only the pre-roll plus the voiced run that may become speech.
      const keepMs = this.prerollMs + this.vad.config.startMs;
      session.trimBuffer(Math.ceil(keepMs / frameMs));
    }
    switch (event?.type) {
      case "speech_start":
        session.logger.debug({ noiseFloorDb: this.vad.noiseFloorDb }, "endpointer: speech start");
        this.events.onSpeechStart?.(session);
        return;
      case "speech_end":
        session.logger.debug({ ...event }, "endpointer: speech end");
        session.endUtterance("endpoint");
        return;
      case "no_speech":
        session.logger.debug("endpointer: no speech");
        session.trimBuffer(0);
        this.events.onNoSpeech?.(session);
        return;
      case undefined:
        return;
    }
  };
}
