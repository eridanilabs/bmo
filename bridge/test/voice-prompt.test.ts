import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadVoicePrompt } from "../src/copilot/voice-prompt.js";

describe("loadVoicePrompt", () => {
  it("loads the shipped prompt without maintainer comments", () => {
    const prompt = loadVoicePrompt();
    expect(prompt).toMatch(/^# Voice mode/);
    expect(prompt).not.toContain("<!--");
  });

  it("strips every HTML comment and surrounding blank space", () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "bmo-prompt-")), "p.md");
    writeFileSync(file, "<!-- a -->\n\nSpeak briefly.\n<!--\nb\n-->\nNo code.\n");
    expect(loadVoicePrompt(file)).toBe("Speak briefly.\n\nNo code.");
  });
});
