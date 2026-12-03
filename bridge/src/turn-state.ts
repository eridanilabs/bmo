import type { Logger } from "./logger.js";
import type { ListenMode } from "./session.js";

export type TurnState =
  | "idle"
  | "listening"
  | "transcribing"
  | "thinking"
  | "speaking"
  /** Asked the user a yes/no question mid-reply (e.g. to approve a command) and waiting for it. */
  | "confirming";

export type TurnEvent =
  /** The device started listening (`listen start`). */
  | { type: "listen_start"; mode: ListenMode | undefined }
  /** An utterance ended (`listen stop` or the endpointer) and is being transcribed. */
  | { type: "utterance" }
  /** STT returned text; the brain is working on a reply. */
  | { type: "transcript"; text: string }
  /** STT found no speech. */
  | { type: "no_speech" }
  /** The first sentence of the reply started playing. */
  | { type: "reply_start" }
  /** A question to the user was spoken; now listening for the answer. */
  | { type: "confirm" }
  /** The user answered (or didn't in time); the brain carries on. */
  | { type: "answered" }
  /** The reply finished playing (or there was nothing to say). */
  | { type: "reply_done" }
  /** The device sent `abort` (e.g. the user tapped the screen), or the user talked over the reply. */
  | { type: "abort" }
  /** STT, the brain or TTS failed. */
  | { type: "error"; message: string }
  /** The session closed. */
  | { type: "close" };

export type TurnEventType = TurnEvent["type"];

export interface TurnTransition {
  readonly from: TurnState;
  readonly to: TurnState;
  readonly event: TurnEvent;
  /** Turn number (see `TurnStateMachine.turn`) the transition belongs to. */
  readonly turn: number;
}

/**
 * Where a turn ends up when it finishes, fails or is aborted. It mirrors the firmware: on
 * `tts stop` it goes back to listening in auto and realtime modes, and to idle in manual mode.
 */
const REST = Symbol("rest");
type Target = TurnState | typeof REST;

/** States that belong to a turn in flight. */
export const BUSY_STATES: ReadonlySet<TurnState> = new Set([
  "transcribing",
  "thinking",
  "speaking",
  "confirming",
]);

/**
 * Valid transitions. `listen_start` and `close` are valid in every state and handled separately;
 * anything not listed here is logged and ignored.
 */
const TRANSITIONS: Record<TurnState, Partial<Record<TurnEventType, Target>>> = {
  idle: {},
  listening: { utterance: "transcribing", abort: "listening" },
  transcribing: { transcript: "thinking", no_speech: REST, abort: REST, error: REST },
  thinking: {
    reply_start: "speaking",
    confirm: "confirming",
    reply_done: REST,
    abort: REST,
    error: REST,
  },
  speaking: {
    reply_start: "speaking",
    confirm: "confirming",
    reply_done: REST,
    abort: REST,
    error: REST,
  },
  confirming: { answered: "thinking", abort: REST, error: REST },
};

export interface TurnStateMachineOptions {
  logger?: Logger;
  /** Called after every state change (not for ignored events or no-op self transitions). */
  onTransition?: (transition: TurnTransition) => void;
}

/**
 * Per-device conversation state: idle → listening → transcribing → thinking → speaking → back to
 * listening (or idle in manual mode). Mid-reply, thinking or speaking can go to confirming while the
 * user answers a question, then back to thinking. It decides which inputs are accepted: an utterance only
 * while listening, a transcript only while transcribing, and so on. Invalid events are logged and
 * ignored, which also drops late results from a turn that was aborted.
 *
 * It has no side effects of its own; the turn pipeline (#31) reacts to transitions, e.g. sending
 * the `thinking` emotion on entering `thinking` and cancelling work when a busy state is left early.
 */
export class TurnStateMachine {
  private _state: TurnState = "idle";
  private _mode: ListenMode | undefined;
  private _turn = 0;
  private readonly logger: Logger | undefined;
  private readonly onTransition: TurnStateMachineOptions["onTransition"];

  constructor(options: TurnStateMachineOptions = {}) {
    this.logger = options.logger;
    this.onTransition = options.onTransition;
  }

  get state(): TurnState {
    return this._state;
  }

  /** The device's listen mode, from the last `listen_start`. */
  get mode(): ListenMode | undefined {
    return this._mode;
  }

  /** Increases with each utterance, so async work can tell whether its turn is still current. */
  get turn(): number {
    return this._turn;
  }

  get busy(): boolean {
    return BUSY_STATES.has(this._state);
  }

  /** True if `event` would be accepted in the current state. */
  accepts(event: TurnEventType): boolean {
    if (event === "listen_start" || event === "close") return true;
    return TRANSITIONS[this._state][event] !== undefined;
  }

  /**
   * Applies an event. Returns true if it was accepted (even when the state stays the same), false
   * if it was invalid in the current state and ignored.
   */
  dispatch(event: TurnEvent): boolean {
    const from = this._state;
    let to: TurnState;
    switch (event.type) {
      case "listen_start":
        // Valid anywhere: in manual mode the user may press to talk again mid-reply. While
        // confirming, that's how they answer.
        this._mode = event.mode;
        to = from === "confirming" ? from : "listening";
        break;
      case "close":
        to = "idle";
        break;
      default: {
        const target = TRANSITIONS[from][event.type];
        if (target === undefined) {
          this.logger?.warn({ state: from, event: event.type }, "turn: ignoring event");
          return false;
        }
        to = target === REST ? this.restState() : target;
      }
    }
    if (event.type === "utterance") this._turn++;
    if (to === from) return true;
    this._state = to;
    this.logger?.debug({ from, to, event: event.type, turn: this._turn }, "turn: state");
    this.onTransition?.({ from, to, event, turn: this._turn });
    return true;
  }

  private restState(): TurnState {
    return this._mode === "auto" || this._mode === "realtime" ? "listening" : "idle";
  }
}
