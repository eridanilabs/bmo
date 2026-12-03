export interface BrainContext {
  /** Aborted when the turn is cancelled (the device's `abort`, a new turn, the session closing). */
  signal: AbortSignal;
  deviceId: string;
}

/**
 * The brain started on something that takes a while before it says more (e.g. Copilot running a
 * tool), with a short caption for the device's face, e.g. "Finding files".
 */
export interface BrainStatus {
  status: string;
}

/** Part of a reply: Markdown text, or a status update between pieces of text, in order. */
export type BrainOutput = string | BrainStatus;

/**
 * Whatever answers the user: Copilot (#36), or `EchoBrain` for testing the voice loop. A reply is
 * streamed as Markdown text deltas, which the turn pipeline splits into sentences and speaks as they
 * arrive, with optional status updates in between.
 */
export interface Brain {
  reply(text: string, context: BrainContext): AsyncIterable<BrainOutput>;
}

/** Says back what it heard. Exercises the whole turn pipeline without Copilot. */
export class EchoBrain implements Brain {
  // eslint-disable-next-line @typescript-eslint/require-await -- an async stream, like a real brain
  async *reply(text: string): AsyncIterable<string> {
    yield "You said: ";
    yield text;
  }
}
