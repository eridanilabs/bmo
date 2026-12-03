import { OpusDecoder, type OpusSampleRate } from "./audio/opus.js";
import type { Brain, ConfirmAnswer } from "./brain.js";
import type { Endpointer } from "./endpointer.js";
import type { PlaybackOptions } from "./playback.js";
import type { Emotion, ServerMessage } from "./protocol.js";
import { SpeechQueue } from "./speech-queue.js";
import { SentenceChunker } from "./speech/chunker.js";
import { parseYesNo } from "./speech/yes-no.js";
import type { SpeechToText } from "./speech/stt.js";
import type { TextToSpeech } from "./speech/tts.js";
import type { DeviceSession, SessionHandlers, Utterance } from "./session.js";
import { BUSY_STATES, TurnStateMachine, type TurnTransition } from "./turn-state.js";
import { TurnTimer } from "./turn-timer.js";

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
  /**
   * How long to wait for the answer to a question (e.g. "Can I run npm test?") after asking it,
   * before taking it as a no. Restarted while the user is talking or holds to talk. Default
   * `DEFAULT_CONFIRM_TIMEOUT_MS`.
   */
  confirmTimeoutMs?: number;
}

/** The caption shown while BMO waits for a yes or no. */
export const CONFIRM_STATUS = "Yes or no?";
export const DEFAULT_CONFIRM_TIMEOUT_MS = 10_000;

/** What BMO says after the user answers a question, before the brain carries on. */
export const ACKNOWLEDGEMENTS: Record<Exclude<ConfirmAnswer, "cancelled">, string> = {
  yes: "Okay.",
  no: "Okay, I won't.",
  unclear: "I didn't catch a yes, so I won't.",
  timeout: "I didn't hear an answer, so I won't.",
};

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
 * - The face: entering `thinking` sends `{"type":"llm","emotion":"thinking"}`. A brain status
 *   (Copilot started a tool) sends `thinking` again with that `status` caption, and the face stays
 *   `thinking` until the brain writes more text: sentences spoken meanwhile, like "Let me run the
 *   tests.", keep it. Otherwise a sentence starting to play switches it to `happy`. The firmware
 *   itself returns to `neutral` when the reply ends.
 * - The device's `abort`, the user talking over the reply (barge-in, see `Endpointer`), a new
 *   `listen start` mid-turn, or the session closing cancel STT, the brain and playback. Playback
 *   that had started ends with `tts stop`, which puts the device back to listening.
 * - A question from the brain (Copilot asking permission) is spoken after what came before it, then
 *   `tts stop` opens the mic (auto/realtime; in manual mode the user holds to talk) and the face
 *   turns `confused` with the caption "Yes or no?". The next utterance is the answer, not a new
 *   turn. Silence for `confirmTimeoutMs` counts as no. BMO acknowledges the answer and the reply
 *   carries on.
 * - Failures show an alert on the device and end the turn.
 * - Every turn ends with a `turn: latency` log line: how it ended and when each stage was reached
 *   (see `TurnTimer`), plus `heardToAudioMs`, the delay the user perceives from finishing
 *   speaking to hearing the reply.
 */
export function turnHandlers(options: TurnPipelineOptions): SessionHandlers {
  const { endpointer } = options;
  const confirmTimeoutMs = options.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS;
  let machine: TurnStateMachine | undefined;
  let turn: { controller: AbortController; queue?: SpeechQueue } | undefined;
  /** Set while confirming: takes the user's answer instead of starting a turn. */
  let answerWith: ((utterance: Utterance) => void) | undefined;
  /** Set while confirming: restarts the answer timeout. */
  let stillAnswering: (() => void) | undefined;

  const cancelTurn = () => {
    turn?.controller.abort();
    turn?.queue?.flush();
    turn = undefined;
  };

  /** The emotion last sent. */
  let face: Emotion | undefined;
  /** The brain reported a status and hasn't written text since. */
  let working = false;
  const showFace = (session: DeviceSession, emotion: Emotion, status?: string) => {
    face = emotion;
    session.send({ type: "llm", emotion, ...(status ? { status } : {}) });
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
    if (t.to === "thinking") {
      working = false;
      showFace(session, "thinking");
    }
    if (t.to === "speaking") {
      endpointer?.pause(() => {
        session.logger.info("turn: barge-in");
        const m = machineFor(session);
        if (m.busy) m.dispatch({ type: "abort" });
      });
    } else if (t.to === "confirming") {
      endpointer?.resume();
    } else if (BUSY_STATES.has(t.to)) {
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
    const timer = new TurnTimer();
    let outcome: "done" | "no_speech" | "error" | "cancelled" = "cancelled";
    const controller = new AbortController();
    const current = { controller } as { controller: AbortController; queue?: SpeechQueue };
    turn = current;
    const { signal } = controller;
    const live = () => !signal.aborted && m.turn === turnNumber;
    // Reports the first failure and ends the turn, which stops the other stages.
    const fail = (err: unknown) => {
      if (!live()) return;
      outcome = "error";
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
      timer.mark("transcript");
      if (!live()) return;
      if (!text) {
        outcome = "no_speech";
        m.dispatch({ type: "no_speech" });
        return;
      }
      session.send({ type: "stt", text });
      m.dispatch({ type: "transcript", text });

      /** Sentences spoken before the current queue's (an earlier part of the reply). */
      let spoken = 0;
      // A queue per part of the reply: a question ends one with `tts stop`, to hear the answer.
      const newQueue = () => {
        const offset = spoken;
        const q = new SpeechQueue(session, {
          tts: options.tts,
          logger: session.logger,
          ...(options.playback ? { playback: options.playback } : {}),
          onSentence: (sentence, index) => {
            timer.mark("firstAudio");
            session.logger.info({ index: offset + index, text: sentence }, "turn: speaking");
            if (!live()) return;
            if (index === 0) m.dispatch({ type: "reply_start" });
            if (face === "thinking" && !working) showFace(session, "happy");
          },
          // Don't wait for the brain to finish before telling the user.
          onError: (err) => {
            fail(new StageError("tts", err));
          },
        });
        current.queue = q;
        return q;
      };
      let queue = newQueue();
      const say = (sentences: Iterable<string>) => {
        for (const sentence of sentences) {
          timer.mark("firstSentence");
          queue.push(sentence);
        }
      };
      const chunker = new SentenceChunker();

      /** Asks the user a yes/no question; the brain waits for the answer. */
      const confirm = async (question: string): Promise<ConfirmAnswer> => {
        timer.mark("question");
        say(chunker.push("\n"));
        say([question]);
        let result;
        try {
          result = await queue.end();
        } catch (err) {
          throw new StageError("tts", err);
        }
        spoken += queue.length;
        if (result !== "done" || !live()) return "cancelled";
        m.dispatch({ type: "confirm" });
        showFace(session, "confused", CONFIRM_STATUS);
        const answer = await listenForAnswer(session, signal);
        session.logger.info({ question, answer }, "turn: answered");
        if (!live()) return "cancelled";
        m.dispatch({ type: "answered" });
        queue = newQueue();
        if (answer !== "cancelled") say([ACKNOWLEDGEMENTS[answer]]);
        return answer;
      };

      try {
        for await (const output of options.brain.reply(text, {
          signal,
          deviceId: session.deviceId,
        })) {
          if (!live()) break;
          if (typeof output !== "string" && "question" in output) {
            let answer: ConfirmAnswer = "cancelled";
            try {
              answer = await confirm(output.question);
            } finally {
              output.answer(answer);
            }
            continue;
          }
          if (typeof output !== "string") {
            session.logger.info({ status: output.status }, "turn: working");
            working = true;
            showFace(session, "thinking", output.status);
            // The brain paused: speak what it said so far rather than wait for its next text.
            say(chunker.push("\n"));
            continue;
          }
          timer.mark("firstDelta");
          if (output.trim()) working = false;
          say(chunker.push(output));
        }
      } catch (err) {
        if (!live()) return;
        queue.flush();
        throw err instanceof StageError ? err : new StageError("brain", err);
      }
      if (!live()) return;
      say(chunker.flush());
      timer.mark("brainDone");
      session.logger.info({ sentences: spoken + queue.length }, "turn: reply complete");

      let result;
      try {
        result = await queue.end();
      } catch (err) {
        throw new StageError("tts", err);
      }
      if (result === "done" && live()) {
        outcome = "done";
        m.dispatch({ type: "reply_done" });
      }
    } catch (err) {
      fail(err);
    } finally {
      if (turn === current) turn = undefined;
      timer.mark("end");
      const timings = timer.timings();
      const endpointMs = utterance.endpointDelayMs ?? 0;
      session.logger.info(
        {
          outcome,
          endpointMs,
          ...timings,
          ...(timings.firstAudioMs === undefined
            ? {}
            : { heardToAudioMs: endpointMs + timings.firstAudioMs }),
        },
        "turn: latency",
      );
    }
  };

  /**
   * Waits for the user's answer to a question: the next utterance, transcribed and read as yes or
   * no. `timeout` if they don't start answering within `confirmTimeoutMs`.
   */
  const listenForAnswer = (session: DeviceSession, signal: AbortSignal) =>
    new Promise<ConfirmAnswer>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const done = (answer: ConfirmAnswer) => {
        clearTimeout(timer);
        if (answerWith === take) answerWith = undefined;
        if (stillAnswering === arm) stillAnswering = undefined;
        signal.removeEventListener("abort", cancel);
        resolve(answer);
      };
      const cancel = () => {
        done("cancelled");
      };
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (endpointer?.inSpeech) arm();
          else done("timeout");
        }, confirmTimeoutMs);
      };
      const take = (utterance: Utterance) => {
        clearTimeout(timer);
        answerWith = undefined;
        stillAnswering = undefined;
        endpointer?.pause();
        transcribe(session, utterance, signal).then(
          (text) => {
            if (signal.aborted) return;
            if (text) session.send({ type: "stt", text });
            done(parseYesNo(text));
          },
          (err: unknown) => {
            if (signal.aborted) return;
            session.logger.warn({ err }, "turn: couldn't transcribe the answer");
            done("unclear");
          },
        );
      };
      if (signal.aborted) {
        resolve("cancelled");
        return;
      }
      signal.addEventListener("abort", cancel, { once: true });
      answerWith = take;
      stillAnswering = arm;
      arm();
    });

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
      stillAnswering?.();
      machineFor(session).dispatch({ type: "listen_start", mode });
    },
    onAudioFrame: (session, frame) => {
      endpointer?.onAudioFrame(session, frame);
    },
    onUtterance: (session, utterance) => {
      if (answerWith) {
        answerWith(utterance);
        return;
      }
      return runTurn(session, utterance);
    },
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
