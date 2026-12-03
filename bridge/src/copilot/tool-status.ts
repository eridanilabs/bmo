import type { SessionEvent } from "@github/copilot-sdk";

type ToolStart = Extract<SessionEvent, { type: "tool.execution_start" }>["data"];

/** Tools that are bookkeeping, not work worth a caption. */
const SILENT_TOOLS = new Set(["report_intent", "update_todo", "think"]);

/** Longest caption, in characters; the face has room for a short line. */
export const MAX_STATUS_LENGTH = 32;

/**
 * A short caption for what Copilot started doing, from the runtime's own title for the tool
 * ("Finding files", "Running command"), or undefined for bookkeeping tools.
 */
export function toolStatus(data: Pick<ToolStart, "toolName" | "toolTitle">): string | undefined {
  if (SILENT_TOOLS.has(data.toolName)) return undefined;
  return caption(data.toolTitle ?? "") ?? "Working";
}

/** Trims a caption to fit the face: no trailing ellipsis or full stop, at most one short line. */
export function caption(text: string): string | undefined {
  const line = text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(\.{3}|…|\.)$/u, "")
    .trim();
  if (!line) return undefined;
  if (line.length <= MAX_STATUS_LENGTH) return line;
  return `${line.slice(0, MAX_STATUS_LENGTH - 1).trimEnd()}…`;
}
