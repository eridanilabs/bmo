import { readFileSync } from "node:fs";

/** `prompts/voice.md`, relative to both `src/copilot/` and the compiled `dist/copilot/`. */
export const VOICE_PROMPT_FILE = new URL("../../prompts/voice.md", import.meta.url);

/**
 * The voice instructions appended to Copilot's system message: short spoken answers, no
 * Markdown or code read aloud, a spoken preamble before tool work. HTML comments (notes for
 * maintainers) are removed.
 */
export function loadVoicePrompt(file: URL | string = VOICE_PROMPT_FILE): string {
  return readFileSync(file, "utf8")
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();
}
