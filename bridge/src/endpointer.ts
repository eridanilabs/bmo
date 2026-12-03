import { OpusDecoder, type OpusSampleRate } from "./audio/opus.js";
import { EnergyVad, type VadConfig } from "./audio/vad.js";
import type { DeviceSession, ListenMode } from "./session.js";

export interface BargeInConfig {
  /** Interrupt a reply when the user talks over it (realtime mode). Off: only measure. */
  enabled: boolean;
  /**
   * dB above the noise floor a frame must be to count as the user talking. Stricter than the
   * endpointer's, so what's left of BMO's own voice after the device's echo cancellation doesn't.
   */
  marginDb: number;
  /** Voiced time (consecutive) before the user counts as talking over the reply. */
  startMs: number;
}

export const DEFAULT_BARGE_IN: BargeInConfig = { enabled: false, marginDb: 18, startMs: 400 };

export interface EndpointerConfig extends VadConfig {
  /** Audio kept from before speech started, so the first syllable isn't clipped. */
  prerollMs: number;
  /** Talking over a reply. Default: `DEFAULT_BARGE_IN` (off). */
  bargeIn?: BargeInConfig | undefined;
}

/** What the mic heard while a reply played, logged when it ends to help tune barge-in. */
interface ReplyMonitor {
  onBargeIn: (session: DeviceSession) => void;
  ms: number;
  maxDb: number;
  voicedMs: number;
  longestVoicedMs: number;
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
 * While a turn is busy the turn pipeline pauses it. Pausing for a reply with `onBargeIn` also
 * listens for the user talking over BMO (realtime mode only: the device's echo cancellation keeps
 * the mic live while it speaks). When they do, it calls `onBargeIn` and carries on listening with
 * that speech as the start of the next utterance.
 *
 * One instance per session. Use `onListenStart` and `onAudioFrame` as the session's handlers.
 */
export class Endpointer {
  private readonly vad: EnergyVad;
  /** Detects talking over a reply. Kept across replies, so its noise floor includes BMO's echo. */
  private readonly bargeVad: EnergyVad;
  private readonly bargeIn: BargeInConfig;
  private readonly prerollMs: number;
  private readonly events: EndpointerEvents;
  private decoder: OpusDecoder | undefined;
  private mode: ListenMode | undefined;
  private active = false;
  private paused = false;
  private reply: ReplyMonitor | undefined;
  private session: DeviceSession | undefined;

  constructor(config: EndpointerConfig, events: EndpointerEvents = {}) {
    const { prerollMs, bargeIn = DEFAULT_BARGE_IN, ...vad } = config;
    this.vad = new EnergyVad(vad);
    this.bargeVad = new EnergyVad({
      ...vad,
      marginDb: bargeIn.marginDb,
      startMs: bargeIn.startMs,
      noSpeechMs: Infinity,
    });
    this.bargeIn = bargeIn;
    this.prerollMs = prerollMs;
    this.events = events;
  }

  get inSpeech(): boolean {
    return this.vad.inSpeech;
  }

  /**
   * Stops detection and discards uplink audio while a turn is busy. Pass `onBargeIn` while a reply
   * plays: in realtime mode the mic is then monitored, and if barge-in is enabled, the user talking
   * over the reply calls it and resumes listening.
   */
  pause(onBargeIn?: (session: DeviceSession) => void): void {
    this.paused = true;
    if (!onBargeIn) return;
    if (this.reply) {
      this.reply.onBargeIn = onBargeIn;
      return;
    }
    this.bargeVad.reset();
    this.reply = { onBargeIn, ms: 0, maxDb: -Infinity, voicedMs: 0, longestVoicedMs: 0 };
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.endReply(false);
    this.vad.reset();
  }

  readonly onListenStart = (session: DeviceSession, mode: ListenMode | undefined): void => {
    this.session = session;
    this.mode = mode;
    this.active = mode === "auto" || mode === "realtime";
    this.vad.reset();
    if (this.active && !this.decoder) {
      this.decoder = new OpusDecoder(session.uplinkSampleRate as OpusSampleRate);
    }
  };

  readonly onAudioFrame = (session: DeviceSession, frame: Buffer): void => {
    if (!this.active || !this.decoder) return;
    if (this.paused && !(this.reply && this.mode === "realtime")) {
      session.trimBuffer(0);
      return;
    }
    let pcm: Int16Array;
    try {
      pcm = this.decoder.decode(frame);
    } catch (err) {
      session.logger.debug({ err }, "endpointer: undecodable frame");
      if (this.paused) session.trimBuffer(0);
      return;
    }
    const frameMs = (pcm.length / this.decoder.sampleRate) * 1000;
    if (this.paused) {
      this.monitorReply(session, pcm, frameMs);
      return;
    }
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
        session.endUtterance(
          "endpoint",
          event.reason === "silence" ? this.vad.config.silenceMs : 0,
        );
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

  /** Paused while a reply plays (realtime): measures the mic and listens for barge-in. */
  private monitorReply(session: DeviceSession, pcm: Int16Array, frameMs: number) {
    const reply = this.reply;
    if (!reply || !this.decoder) return;
    const event = this.bargeVad.process(pcm, this.decoder.sampleRate);
    reply.ms += frameMs;
    reply.maxDb = Math.max(reply.maxDb, this.bargeVad.lastLevelDb);
    reply.voicedMs = this.bargeVad.lastVoiced ? reply.voicedMs + frameMs : 0;
    reply.longestVoicedMs = Math.max(reply.longestVoicedMs, reply.voicedMs);

    if (event?.type === "speech_start" && this.bargeIn.enabled) {
      this.paused = false;
      this.endReply(true);
      // The voiced run that triggered this is the start of the next utterance.
      this.vad.startSpeech(reply.voicedMs);
      reply.onBargeIn(session);
      return;
    }
    // Keep the start of anything that might turn out to be the user talking over the reply.
    const keepMs = this.bargeIn.enabled ? this.prerollMs + this.bargeIn.startMs : 0;
    session.trimBuffer(Math.ceil(keepMs / frameMs));
  }

  private endReply(bargedIn: boolean) {
    const reply = this.reply;
    this.reply = undefined;
    if (!reply || reply.ms === 0) return;
    this.session?.logger.info(
      {
        ms: Math.round(reply.ms),
        maxDb: Math.round(reply.maxDb),
        noiseFloorDb: Math.round(this.bargeVad.noiseFloorDb),
        longestVoicedMs: Math.round(reply.longestVoicedMs),
        bargeIn: this.bargeIn.enabled ? { ...this.bargeIn, bargedIn } : false,
      },
      bargedIn ? "endpointer: barge-in" : "endpointer: mic during reply",
    );
  }
}
