import { describe, expect, it } from "vitest";
import { parseYesNo } from "../src/speech/yes-no.js";

describe("parseYesNo", () => {
  it.each([
    ["Yes.", "yes"],
    ["Yeah, go ahead!", "yes"],
    ["Sure", "yes"],
    ["Okay, do it.", "yes"],
    ["All right.", "yes"],
    ["No.", "no"],
    ["Nope", "no"],
    ["Don’t do that.", "no"],
    ["Yes. No, wait!", "no"],
    ["I'm not sure", "no"],
    ["Yeah, I would rather you didn't.", "no"],
    ["Okay, but I wouldn’t.", "no"],
    ["I won't allow that, okay?", "no"],
    ["Isn't that dangerous? Okay.", "no"],
    ["Sure, it cant hurt", "no"],
    ["Yes, I want you to do it.", "yes"],
    ["", "unclear"],
    ["Thank you.", "unclear"],
    ["I know", "unclear"],
    ["[BLANK_AUDIO]", "unclear"],
  ])("%j is %s", (text, expected) => {
    expect(parseYesNo(text)).toBe(expected);
  });
});
