import { isSpeakable } from "./tts.js";

/** What BMO says in place of a fenced code block. */
export const DEFAULT_CODE_SUMMARY = "I'll skip reading out the code.";

export interface ChunkerOptions {
  /** Spoken in place of each fenced code block (consecutive blocks say it once). */
  codeSummary?: string;
  /**
   * Prose longer than this with no sentence end is split at a comma or space, so one run-on
   * sentence can't hold up speech. Default 200 characters.
   */
  maxChars?: number;
}

const ABBREVIATIONS = new Set([
  "e.g",
  "i.e",
  "eg",
  "ie",
  "vs",
  "mr",
  "mrs",
  "ms",
  "dr",
  "jr",
  "sr",
  "approx",
  "fig",
  "cf",
]);

/** Sentence-ending punctuation, any closing quotes/brackets/emphasis, then whitespace. */
const SENTENCE_END = /[.!?…]+["'”’)\]*_`]*(?=\s)/g;

const FENCE = /^\s*(```|~~~)/;
const TABLE_RULE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const HORIZONTAL_RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
/** Heading, blockquote, list marker and task checkbox at the start of a line. */
const LINE_PREFIX = /^\s*(?:#{1,6}\s+|(?:>\s*)+|(?:[-*+]|\d{1,3}[.)])\s+(?:\[[ xX]\]\s+)?)?/;

/**
 * Splits streamed Markdown (e.g. chat output deltas) into speakable sentences as soon as each one
 * is complete. Lines are treated as blocks: headings, list items, table rows and paragraphs each
 * end a sentence. Fenced code blocks are replaced by a short spoken summary. Each sentence is
 * passed through `normalizeForSpeech`, and those with nothing to say are dropped.
 */
export class SentenceChunker {
  private readonly codeSummary: string;
  private readonly maxChars: number;
  /** Raw text of the current, incomplete line. */
  private line = "";
  /** How much of the current line's prose has already been emitted. */
  private emitted = 0;
  private inCode = false;
  private lastWasCode = false;

  constructor(options: ChunkerOptions = {}) {
    this.codeSummary = options.codeSummary ?? DEFAULT_CODE_SUMMARY;
    this.maxChars = options.maxChars ?? 200;
  }

  /** Adds streamed text; returns any sentences it completed. */
  push(delta: string): string[] {
    const out: string[] = [];
    const lines = delta.replace(/\r\n?/g, "\n").split("\n");
    for (let i = 0; i < lines.length; i++) {
      this.line += lines[i] ?? "";
      if (i < lines.length - 1) {
        this.endLine(out);
      } else {
        this.partialLine(out);
      }
    }
    return out;
  }

  /** Ends the stream; returns whatever is left as a final sentence. */
  flush(): string[] {
    const out: string[] = [];
    if (this.line) this.endLine(out);
    this.inCode = false;
    this.lastWasCode = false;
    return out;
  }

  /** Emits the complete sentences in the current line so far, if its kind is known. */
  private partialLine(out: string[]): void {
    if (this.inCode) return;
    const start = this.line.trimStart();
    // Could still become a fence, table row or rule, or the line prefix may be incomplete.
    if (/^[`~|]/.test(start) || HORIZONTAL_RULE.test(this.line)) return;
    if (!/\S\s/.test(start) && start.length < 8) return;
    const prose = this.line.replace(LINE_PREFIX, "");
    this.emitSentences(prose, false, out);
  }

  private endLine(out: string[]): void {
    const line = this.line;
    this.line = "";
    // Partial lines only emit prose, so `emitted` is 0 unless this line is prose.
    if (FENCE.test(line)) {
      if (!this.inCode && !this.lastWasCode) this.emit(this.codeSummary, out, true);
      this.inCode = !this.inCode;
      return;
    }
    if (this.inCode || TABLE_RULE.test(line) || HORIZONTAL_RULE.test(line)) return;
    if (/^\s*\|/.test(line)) {
      const cells = line
        .trim()
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((c) => c.trim())
        .filter(Boolean);
      this.emit(cells.join(", "), out);
      return;
    }
    this.emitSentences(line.replace(LINE_PREFIX, ""), true, out);
    this.emitted = 0;
  }

  /** Emits sentences from `prose` past `this.emitted`; at a line end, the rest too. */
  private emitSentences(prose: string, lineEnded: boolean, out: string[]): void {
    let from = this.emitted;
    for (const end of sentenceEnds(prose, from)) {
      this.emit(prose.slice(from, end), out);
      from = end;
    }
    if (lineEnded) {
      this.emit(prose.slice(from), out);
      from = prose.length;
    } else {
      while (prose.length - from > this.maxChars) {
        const cut = softBreak(prose, from, this.maxChars);
        this.emit(prose.slice(from, cut), out);
        from = cut;
      }
    }
    this.emitted = from;
  }

  private emit(raw: string, out: string[], isCode = false): void {
    const sentence = isCode ? raw : normalizeForSpeech(raw);
    if (!isSpeakable(sentence)) return;
    out.push(sentence);
    this.lastWasCode = isCode;
  }
}

/** Offsets just past each sentence end in `text` after `from` (only where the end is certain). */
function sentenceEnds(text: string, from: number): number[] {
  const ends: number[] = [];
  SENTENCE_END.lastIndex = from;
  for (let m = SENTENCE_END.exec(text); m; m = SENTENCE_END.exec(text)) {
    const end = m.index + m[0].length;
    if (m[0].startsWith(".") && !m[0].startsWith("..") && isAbbreviation(text, m.index, end)) {
      continue;
    }
    ends.push(end);
  }
  return ends;
}

function isAbbreviation(text: string, dot: number, end: number): boolean {
  const word = /([A-Za-z][A-Za-z.]*)$/.exec(text.slice(Math.max(0, dot - 12), dot))?.[1];
  if (!word) return false;
  if (word.length === 1 && word !== "I") return true; // an initial, as in "J. R. R. Tolkien"
  const lower = word.toLowerCase();
  if (ABBREVIATIONS.has(lower)) return true;
  if (lower === "etc") {
    // "etc." ends the sentence only if a capitalized word follows; wait until one does.
    const next = /^\s*(\S)/.exec(text.slice(end))?.[1];
    return !next || next.toLowerCase() === next;
  }
  return false;
}

/** Where to split an over-long run of prose: the last comma/semicolon/colon, else the last space. */
function softBreak(text: string, from: number, maxChars: number): number {
  const window = text.slice(from, from + maxChars);
  const punct = Math.max(
    window.lastIndexOf(", "),
    window.lastIndexOf("; "),
    window.lastIndexOf(": "),
  );
  if (punct > maxChars / 3) return from + punct + 1;
  const space = window.lastIndexOf(" ");
  return space > 0 ? from + space : from + maxChars;
}

/**
 * Turns one sentence of Markdown into plain text for TTS. It keeps link text and drops the URL,
 * replaces bare URLs with "a link to <host>", shortens long paths to the file name, removes
 * emphasis, inline-code backticks, HTML tags and emoji, and expands a few abbreviations.
 */
export function normalizeForSpeech(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<(https?:\/\/[^>\s]+)>/g, "$1")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "")
    .replace(/`+([^`]+)`+/g, "$1")
    .replace(
      /\bhttps?:\/\/([^/\s)]+?)(?:\/[^\s)]*?)?([.,;:!?]*)(?=[\s)]|$)/g,
      (_, host: string, trail: string) => `a link to ${host.replace(/^www\./, "")}${trail}`,
    )
    .replace(/(?:~|\.{1,2})?(?:[\w.@-]*\/){2,}([\w.@-]+)/g, "$1")
    .replace(/\*\*|__|~~/g, "")
    .replace(/(^|[\s(])[*_](?=\S)/g, "$1")
    .replace(/(?<=\S)[*_](?=$|[\s.,!?;:)])/g, "")
    .replace(/\p{Extended_Pictographic}\uFE0F?/gu, "")
    .replace(/\be\.g\.(?=\s|,|$)/gi, "for example")
    .replace(/\bi\.e\.(?=\s|,|$)/gi, "that is")
    .replace(/\betc\.(?=\s*$)/gi, "et cetera.")
    .replace(/\betc\./gi, "et cetera")
    .replace(/\bvs\.(?=\s)/g, "versus")
    .replace(/\s&\s/g, " and ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Splits a complete Markdown text into speakable sentences. */
export function toSentences(markdown: string, options?: ChunkerOptions): string[] {
  const chunker = new SentenceChunker(options);
  return [...chunker.push(markdown), ...chunker.flush()];
}
