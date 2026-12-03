import { OpusDecoder, type OpusSampleRate } from "./audio/opus.js";
import type { Brain } from "./brain.js";
import type { Endpointer } from "./endpointer.js";
import type { PlaybackOptions } from "./playback.js";
import type { ServerMessage } from "./protocol.js";
import { SpeechQueue } from "./speech-queue.js";
import { SentenceChunker } from "./speech/chunker.js";
import type { SpeechToText } from "./speech/stt.js";
import type { TextToSpeech } from "./speech/tts.js";
import type { DeviceSession, SessionHandlers, Utterance } from "./session.js";
import { BUSY_STATES, TurnStateMachine, type TurnTransition } from "./turn-state.js";

export interface TurnPipelineOptions {
  stt: SpeechToText;
  tts: TextToSpeech;
  brain: Brain;
  /**
   * End-of-speech detection for auto/realtime modes. Paused while a turn is in flight, so BMO
   * doesn't hear itself (barge-in is #41).
   */
  endpointer?: Endpointer;
  playback?: Omit<PlaybackOptions, "text" | "signal" | "onSentence">;
}

type Alert = Omit<Extract<ServerMessage, { type: "alert" }>, "type" | "session_id">;

const ALERTS = {
  stt: { status: "Error", message: "Speech-to-text isn't available", emotion: "sad" },
  brain: { status: "Error", message: "I couldn't come up with an answer", emotion: "sad" },
  tts: { status: "Error", message: "Text-to-speech isn't available", emotion: "sad" },
} satisfies Record<string, Alert>;

class StageError extends Error {
  constructor(
    readonly stage: keyof typeof ALERTS,
    cause: unknown,
  ) {
    super(`${stage} failed`, { cause });
  }
}

/**
 * Session handlers for a full conversational turn: utterance → STT → `stt` message → brain →
 * sentences → TTS → device, driven by a `TurnStateMachine` per session.
 *
 * - Entering `thinking` sends `{"type":"llm","emotion":"thinking"}`.
 * - The device's `abort`, a new `listen start` mid-turn, or the session closing cancel STT, the
 *   brain and playback.
 * - Failures show an alert on the device and end the turn.
 */
export function turnHandlers(options: TurnPipelineOptions): SessionHandlers {
  const { endpointer } = options;
  let machine: TurnStateMachine | undefined;
  let turn: { controller: AbortController; queue?: SpeechQueue } | undefined;

  const cancelTurn = () => {
    turn?.controller.abort();
    turn?.queue?.flush();
    turn = undefined;
  };

  const machineFor = (session: DeviceSession) => {
    machine ??= new TurnStateMachine({
      logger: session.logger,
      onTransition: (t: TurnTransition) => {
        onTransition(session, t);
      },
    });
    return machine;
  };

  const onTransition = (session: DeviceSession, t: TurnTransition) => {
    session.logger.info({ from: t.from, to: t.to, event: t.event.type, turn: t.turn }, "turn");
    if (t.to === "thinking") session.send({ type: "llm", emotion: "thinking" });
    if (BUSY_STATES.has(t.to)) {
      endpointer?.pause();
    } else {
      endpointer?.resume();
    }
    // Left a turn before it finished (abort, listen start, close): stop its work.
    const finished = t.event.type === "reply_done" || t.event.type === "no_speech";
    if (BUSY_STATES.has(t.from) && !BUSY_STATES.has(t.to) && !finished) cancelTurn();
  };

  const runTurn = async (session: DeviceSession, utterance: Utterance) => {
    const m = machineFor(session);
    if (!m.dispatch({ type: "utterance" })) return;
    const turnNumber = m.turn;
    const controller = new AbortController();
    const current = { controller } as { controller: AbortController; queue?: SpeechQueue };
    turn = current;
    const { signal } = controller;
    const live = () => !signal.aborted && m.turn === turnNumber;
    // Reports the first failure and ends the turn, which stops the other stages.
    const fail = (err: unknown) => {
      if (!live()) return;
      const stage = err instanceof StageError ? err.stage : "brain";
      session.logger.error(
        { err: err instanceof StageError ? err.cause : err, stage },
        "turn: failed",
      );
      session.send({ type: "alert", ...ALERTS[stage] });
      m.dispatch({ type: "error", message: `${stage} failed` });
      controller.abort();
    };

    try {
      const text = await transcribe(session, utterance, signal);
      if (!live()) return;
      if (!text) {
        m.dispatch({ type: "no_speech" });
        return;
      }
      session.send({ type: "stt", text });
      m.dispatch({ type: "transcript", text });

      const queue = new SpeechQueue(session, {
        tts: options.tts,
        logger: session.logger,
        ...(options.playback ? { playback: options.playback } : {}),
        onSentence: (sentence, index) => {
          session.logger.info({ index, text: sentence }, "turn: speaking");
          if (index === 0 && live()) m.dispatch({ type: "reply_start" });
        },
        // Don't wait for the brain to finish before telling the user.
        onError: (err) => {
          fail(new StageError("tts", err));
        },
      });
      current.queue = queue;
      const chunker = new SentenceChunker();
      const started = performance.now();
      let firstDeltaMs: number | undefined;
      try {
        for await (const delta of options.brain.reply(text, {
          signal,
          deviceId: session.deviceId,
        })) {
          if (!live()) break;
          firstDeltaMs ??= performance.now() - started;
          for (const sentence of chunker.push(delta)) queue.push(sentence);
        }
      } catch (err) {
        if (!live()) return;
        queue.flush();
        throw new StageError("brain", err);
      }
      if (!live()) return;
      for (const sentence of chunker.flush()) queue.push(sentence);
      session.logger.info(
        {
          sentences: queue.length,
          firstDeltaMs: firstDeltaMs === undefined ? undefined : Math.round(firstDeltaMs),
          replyMs: Math.round(performance.now() - started),
        },
        "turn: reply complete",
      );

      let result;
      try {
        result = await queue.end();
      } catch (err) {
        throw new StageError("tts", err);
      }
      if (result === "done" && live()) m.dispatch({ type: "reply_done" });
    } catch (err) {
      fail(err);
    } finally {
      if (turn === current) turn = undefined;
    }
  };

  const transcribe = async (
    session: DeviceSession,
    utterance: Utterance,
    signal: AbortSignal,
  ): Promise<string> => {
    try {
      const rate = session.uplinkSampleRate;
      const pcm = new OpusDecoder(rate as OpusSampleRate).decodeAll(utterance.frames);
      const result = await options.stt.transcribe(pcm, rate, { signal });
      const timing = {
        audioMs: Math.round(result.audioMs),
        elapsedMs: Math.round(result.elapsedMs),
      };
      if (result.text) session.logger.info({ ...timing, text: result.text }, "stt: transcript");
      else session.logger.info(timing, "stt: no speech");
      return result.text;
    } catch (err) {
      throw new StageError("stt", err);
    }
  };

  return {
    onListenStart: (session, mode) => {
      endpointer?.onListenStart(session, mode);
      machineFor(session).dispatch({ type: "listen_start", mode });
    },
    onAudioFrame: (session, frame) => {
      endpointer?.onAudioFrame(session, frame);
    },
    onUtterance: (session, utterance) => runTurn(session, utterance),
    onAbort: (session) => {
      const m = machineFor(session);
      if (m.busy) m.dispatch({ type: "abort" });
    },
    onClose: (session) => {
      machineFor(session).dispatch({ type: "close" });
      cancelTurn();
    },
  };
}
