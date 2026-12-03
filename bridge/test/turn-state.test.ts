import { describe, expect, it, vi } from "vitest";
import type { Logger } from "../src/logger.js";
import type { ListenMode } from "../src/session.js";
import {
  TurnStateMachine,
  type TurnEvent,
  type TurnEventType,
  type TurnState,
  type TurnTransition,
} from "../src/turn-state.js";

const EVENTS: Record<TurnEventType, TurnEvent> = {
  listen_start: { type: "listen_start", mode: "realtime" },
  utterance: { type: "utterance" },
  transcript: { type: "transcript", text: "hi" },
  no_speech: { type: "no_speech" },
  reply_start: { type: "reply_start" },
  confirm: { type: "confirm" },
  answered: { type: "answered" },
  reply_done: { type: "reply_done" },
  abort: { type: "abort" },
  error: { type: "error", message: "boom" },
  close: { type: "close" },
};

/** Events that take a machine (in realtime mode) from idle to each state. */
const PATH_TO: Record<TurnState, TurnEventType[]> = {
  idle: [],
  listening: ["listen_start"],
  transcribing: ["listen_start", "utterance"],
  thinking: ["listen_start", "utterance", "transcript"],
  speaking: ["listen_start", "utterance", "transcript", "reply_start"],
  confirming: ["listen_start", "utterance", "transcript", "confirm"],
};

function machineIn(state: TurnState, mode: ListenMode | null = "realtime") {
  const warn = vi.fn();
  const logger = { warn, debug: vi.fn() } as unknown as Logger;
  const transitions: TurnTransition[] = [];
  const m = new TurnStateMachine({ logger, onTransition: (t) => transitions.push(t) });
  for (const type of PATH_TO[state]) {
    m.dispatch(type === "listen_start" ? { type, mode: mode ?? undefined } : EVENTS[type]);
  }
  expect(m.state).toBe(state);
  transitions.length = 0;
  return { m, warn, transitions };
}

// Expected next state for every (state, event) pair in realtime mode; null = invalid, ignored.
const TABLE: Record<TurnState, Record<TurnEventType, TurnState | null>> = {
  idle: {
    listen_start: "listening",
    utterance: null,
    transcript: null,
    no_speech: null,
    reply_start: null,
    confirm: null,
    answered: null,
    reply_done: null,
    abort: null,
    error: null,
    close: "idle",
  },
  listening: {
    listen_start: "listening",
    utterance: "transcribing",
    transcript: null,
    no_speech: null,
    reply_start: null,
    confirm: null,
    answered: null,
    reply_done: null,
    abort: "listening",
    error: null,
    close: "idle",
  },
  transcribing: {
    listen_start: "listening",
    utterance: null,
    transcript: "thinking",
    no_speech: "listening",
    reply_start: null,
    confirm: null,
    answered: null,
    reply_done: null,
    abort: "listening",
    error: "listening",
    close: "idle",
  },
  thinking: {
    listen_start: "listening",
    utterance: null,
    transcript: null,
    no_speech: null,
    reply_start: "speaking",
    confirm: "confirming",
    answered: null,
    reply_done: "listening",
    abort: "listening",
    error: "listening",
    close: "idle",
  },
  speaking: {
    listen_start: "listening",
    utterance: null,
    transcript: null,
    no_speech: null,
    reply_start: "speaking",
    confirm: "confirming",
    answered: null,
    reply_done: "listening",
    abort: "listening",
    error: "listening",
    close: "idle",
  },
  confirming: {
    listen_start: "confirming",
    utterance: null,
    transcript: null,
    no_speech: null,
    reply_start: null,
    confirm: null,
    answered: "thinking",
    reply_done: null,
    abort: "listening",
    error: "listening",
    close: "idle",
  },
};

describe("TurnStateMachine", () => {
  const cases = Object.entries(TABLE).flatMap(([state, row]) =>
    Object.entries(row).map(([event, next]) => [state, event, next] as const),
  );

  it.each(cases)("%s + %s -> %s", (state, event, next) => {
    const { m, warn, transitions } = machineIn(state as TurnState);
    expect(m.accepts(event as TurnEventType)).toBe(next !== null);
    const accepted = m.dispatch(EVENTS[event as TurnEventType]);
    expect(accepted).toBe(next !== null);
    expect(m.state).toBe(next ?? state);
    if (next === null) {
      expect(warn).toHaveBeenCalledWith({ state, event }, "turn: ignoring event");
      expect(transitions).toEqual([]);
    } else {
      expect(warn).not.toHaveBeenCalled();
      expect(transitions).toHaveLength(next === state ? 0 : 1);
    }
  });

  it.each<[ListenMode | undefined, TurnState]>([
    ["realtime", "listening"],
    ["auto", "listening"],
    ["manual", "idle"],
    [undefined, "idle"],
  ])("in %s mode a finished, failed or aborted turn rests in %s", (mode, rest) => {
    for (const [state, event] of [
      ["speaking", "reply_done"],
      ["thinking", "reply_done"],
      ["transcribing", "no_speech"],
      ["thinking", "error"],
      ["speaking", "abort"],
      ["confirming", "abort"],
    ] as const) {
      const { m } = machineIn(state, mode ?? null);
      m.dispatch(EVENTS[event]);
      expect(m.state, `${state} + ${event}`).toBe(rest);
    }
  });

  it("runs a full turn, reporting each transition with its turn number", () => {
    const transitions: TurnTransition[] = [];
    const m = new TurnStateMachine({ onTransition: (t) => transitions.push(t) });
    expect(m.turn).toBe(0);
    for (const type of ["utterance", "transcript", "reply_start", "reply_done"] as const) {
      if (type === "utterance") m.dispatch({ type: "listen_start", mode: "realtime" });
      m.dispatch(EVENTS[type]);
    }
    expect(transitions.map((t) => `${t.from}>${t.to}@${String(t.turn)}`)).toEqual([
      "idle>listening@0",
      "listening>transcribing@1",
      "transcribing>thinking@1",
      "thinking>speaking@1",
      "speaking>listening@1",
    ]);
    expect(transitions[2]?.event).toEqual({ type: "transcript", text: "hi" });
    expect(m.busy).toBe(false);

    m.dispatch(EVENTS.utterance);
    expect(m.turn).toBe(2);
    expect(m.busy).toBe(true);
  });

  it("ignores late results from an aborted turn", () => {
    const { m } = machineIn("transcribing");
    const turn = m.turn;
    m.dispatch(EVENTS.abort);
    expect(m.dispatch(EVENTS.transcript)).toBe(false);
    expect(m.state).toBe("listening");

    m.dispatch(EVENTS.utterance);
    expect(m.turn).toBe(turn + 1);
    // The old turn's transcript would be accepted by state alone; callers compare turn numbers.
    expect(m.accepts("transcript")).toBe(true);
  });

  it("remembers the listen mode from the latest listen_start", () => {
    const { m } = machineIn("listening", "manual");
    expect(m.mode).toBe("manual");
    m.dispatch({ type: "listen_start", mode: "auto" });
    expect(m.mode).toBe("auto");
  });
});
