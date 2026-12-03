import { describe, expect, it } from "vitest";
import {
  DEFAULT_CODE_SUMMARY,
  normalizeForSpeech,
  SentenceChunker,
  toSentences,
} from "../src/speech/chunker.js";

describe("normalizeForSpeech", () => {
  it.each([
    ["**Done!** All _three_ tests pass.", "Done! All three tests pass."],
    ["Run `npm test` first.", "Run npm test first."],
    ["See [the docs](https://example.com/docs) for more.", "See the docs for more."],
    ["![BMO waving](img/bmo.png)", "BMO waving"],
    ["Open https://www.github.com/eridanilabs/bmo/pull/94.", "Open a link to github.com."],
    ["Go to <https://example.com>", "Go to a link to example.com"],
    ["I edited bridge/src/speech/tts.ts and src/main.ts.", "I edited tts.ts and src/main.ts."],
    ["Logs are in /home/bill/.local/share/bmo/log.txt", "Logs are in log.txt"],
    ["Keep my_var and __init__ intact", "Keep my_var and init intact"],
    ["~~Old~~ new <b>bold</b> text", "Old new bold text"],
    ["All good ✅ 🎉", "All good"],
    ["Use a tool, e.g. ripgrep.", "Use a tool, for example ripgrep."],
    ["Tabs vs. spaces & more", "Tabs versus spaces and more"],
    ["Bugs, typos, etc.", "Bugs, typos, et cetera."],
    ["Bugs, etc., and typos", "Bugs, et cetera, and typos"],
    ["VS Code is open", "VS Code is open"],
    ["Pi is 3.14 and 2 * 3 = 6", "Pi is 3.14 and 2 * 3 = 6"],
    ["  lots   of\tspace ", "lots of space"],
  ])("%j -> %j", (input, expected) => {
    expect(normalizeForSpeech(input)).toBe(expected);
  });
});

describe("toSentences", () => {
  it.each<[string, string, string[]]>([
    ["single sentence", "Hello there.", ["Hello there."]],
    ["no final punctuation", "Hello there", ["Hello there"]],
    [
      "several sentences",
      "I found it! The test was flaky. Want me to fix it?",
      ["I found it!", "The test was flaky.", "Want me to fix it?"],
    ],
    [
      "decimals and versions",
      "It went from 1.5 s to 0.6 s in v1.2.3.",
      ["It went from 1.5 s to 0.6 s in v1.2.3."],
    ],
    [
      "abbreviations",
      "Use a linter, e.g. ESLint. Dr. Who agrees. Ask J. R. R. Tolkien.",
      ["Use a linter, for example ESLint.", "Dr. Who agrees.", "Ask J. R. R. Tolkien."],
    ],
    [
      "etc. mid-sentence",
      "Fix lint, tests, etc. and push.",
      ["Fix lint, tests, et cetera and push."],
    ],
    [
      "etc. ending a sentence",
      "Fix lint, tests, etc. Then push.",
      ["Fix lint, tests, et cetera.", "Then push."],
    ],
    ["I. ends a sentence", "So do I. Then what?", ["So do I.", "Then what?"]],
    ["ellipsis", "Hmm... let me look.", ["Hmm...", "let me look."]],
    [
      "closing quotes and emphasis",
      'He said "go." **Done.** Next',
      ['He said "go."', "Done.", "Next"],
    ],
    [
      "headings and paragraphs",
      "## Summary\n\nTests pass now.\n\nNext steps",
      ["Summary", "Tests pass now.", "Next steps"],
    ],
    [
      "bulleted, numbered and task lists",
      "Changes:\n- Fixed the bug\n* Added tests.\n1. Build\n2) Deploy\n- [x] Lint",
      ["Changes:", "Fixed the bug", "Added tests.", "Build", "Deploy", "Lint"],
    ],
    ["blockquote", "> Note: this is quoted.", ["Note: this is quoted."]],
    [
      "code block",
      "Here's the fix:\n```ts\nconst x = 1. + 2;\nfoo();\n```\nThat should do it.",
      ["Here's the fix:", DEFAULT_CODE_SUMMARY, "That should do it."],
    ],
    [
      "consecutive code blocks summarized once",
      "```sh\nnpm i\n```\n\n~~~\nnpm test\n~~~\nDone.",
      [DEFAULT_CODE_SUMMARY, "Done."],
    ],
    ["unclosed code block", "Try:\n```\nrm -rf build", ["Try:", DEFAULT_CODE_SUMMARY]],
    ["table", "| File | Status |\n| --- | :---: |\n| `a.ts` | ok |", ["File, Status", "a.ts, ok"]],
    ["horizontal rules and blank lines", "One.\n\n---\n***\n\nTwo.", ["One.", "Two."]],
    ["nothing speakable", "---\n\n```\ncode\n```\n✅", [DEFAULT_CODE_SUMMARY]],
    ["CRLF line endings", "One.\r\nTwo.\r\n", ["One.", "Two."]],
  ])("%s", (_, markdown, sentences) => {
    expect(toSentences(markdown)).toEqual(sentences);
  });

  it("uses a custom code summary", () => {
    expect(toSentences("```\nx\n```", { codeSummary: "Code's on screen." })).toEqual([
      "Code's on screen.",
    ]);
  });

  it("splits run-on prose at a comma or space", () => {
    const words = Array.from({ length: 30 }, (_, i) => `word${String(i)}`);
    const text = `${words.slice(0, 15).join(" ")}, ${words.slice(15).join(" ")}`;
    const sentences = toSentences(`${text} and more`, { maxChars: 120 });
    expect(sentences[0]).toBe(`${words.slice(0, 15).join(" ")},`);
    expect(sentences.every((s) => s.length <= 120)).toBe(true);
    expect(sentences.join(" ")).toBe(`${text} and more`);
  });
});

describe("a long first sentence", () => {
  const clause = "I checked all twelve files in the source folder and the tests,";
  const long = `${clause} and three of them still need more unit tests written for them.`;

  it("is split at a clause break so speech starts sooner; later ones aren't", () => {
    expect(toSentences(`${long} ${long}`)).toEqual([clause, long.slice(clause.length + 1), long]);
    expect(toSentences("Sure, I'll take a look. Done.")).toEqual([
      "Sure, I'll take a look.",
      "Done.",
    ]);
  });

  it("isn't split inside inline code or a link", () => {
    const link =
      "The main entry point is [the session handler, in session.ts](https://github.com/foo/bar/blob/main/src/session.ts) which wires everything up.";
    expect(toSentences(link)).toEqual([
      "The main entry point is the session handler, in session.ts which wires everything up.",
    ]);
    const code =
      'You can run `git log --format="%h, %s" --since=yesterday` to see what changed in the repository today.';
    expect(toSentences(code)).toEqual([code.replaceAll("`", "")]);
    const streamed = new SentenceChunker();
    const out = Array.from(code).flatMap((c) => streamed.push(c));
    expect([...out, ...streamed.flush()]).toEqual(toSentences(code));
  });

  it("gives up its first clause while still streaming", () => {
    const chunker = new SentenceChunker();
    expect(chunker.push(clause)).toEqual([]);
    expect(chunker.push(" and three of them still")).toEqual([clause]);
    expect(chunker.push(" need more unit tests written for them.")).toEqual([]);
    expect(chunker.flush()).toEqual([long.slice(clause.length + 1)]);
  });
});

describe("SentenceChunker streaming", () => {
  const reply = [
    "## Done!\n\nI ran the tests, e.g. `npm test`. Two failed... I fixed them.\n",
    "- Updated **bridge/src/speech/tts.ts**\n- Added 3.5 s timeout\n\n",
    "```ts\nconst a = 1. + 2;\n```\n",
    "See [PR](https://github.com/x/y/pull/1). Anything else?",
  ].join("");

  it("gives the same sentences however the text is split", () => {
    const whole = toSentences(reply);
    for (const size of [1, 2, 3, 7, 16]) {
      const chunker = new SentenceChunker();
      const streamed: string[] = [];
      for (let i = 0; i < reply.length; i += size) {
        streamed.push(...chunker.push(reply.slice(i, i + size)));
      }
      streamed.push(...chunker.flush());
      expect(streamed, `chunk size ${String(size)}`).toEqual(whole);
    }
    expect(whole).toEqual([
      "Done!",
      "I ran the tests, for example npm test.",
      "Two failed...",
      "I fixed them.",
      "Updated tts.ts",
      "Added 3.5 s timeout",
      DEFAULT_CODE_SUMMARY,
      "See PR.",
      "Anything else?",
    ]);
  });

  it("emits each sentence as soon as the next one starts, before the line ends", () => {
    const chunker = new SentenceChunker();
    expect(chunker.push("Sure, I'll take a look")).toEqual([]);
    expect(chunker.push(".")).toEqual([]);
    expect(chunker.push(" Running")).toEqual(["Sure, I'll take a look."]);
    expect(chunker.push(" tests now.")).toEqual([]);
    expect(chunker.flush()).toEqual(["Running tests now."]);
  });

  it("waits for the line kind before emitting", () => {
    const chunker = new SentenceChunker();
    expect(chunker.push("``")).toEqual([]);
    expect(chunker.push("`\nx. y. z.\n")).toEqual([DEFAULT_CODE_SUMMARY]);
    expect(chunker.push("```\n| a. b. | c |")).toEqual([]);
    expect(chunker.push("\n")).toEqual(["a. b., c"]);
  });

  it("can be reused after flush", () => {
    const chunker = new SentenceChunker();
    expect(chunker.push("```\nunclosed")).toEqual([DEFAULT_CODE_SUMMARY]);
    expect(chunker.flush()).toEqual([]);
    expect([...chunker.push("Fresh start."), ...chunker.flush()]).toEqual(["Fresh start."]);
  });
});
