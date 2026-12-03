import type { PermissionRequest, PermissionRequestResult } from "@github/copilot-sdk";
import type { Logger } from "../logger.js";

/** What Copilot is told when the bridge declines a tool, so it can explain that to the user. */
export const DECLINED_FEEDBACK =
  "The user is talking to you through a voice device that can't ask them for approval yet, so " +
  "this was declined automatically. Don't retry it. Tell them briefly what you wanted to do so " +
  "they can do it themselves or approve it another way.";

/**
 * The permission policy until spoken approvals exist (#42, #43): Copilot may read files, which the
 * runtime asks about, and nothing else. Shell commands, file writes, URLs and MCP tools are
 * declined with feedback Copilot can pass on. Requests an organisation policy marks as needing a
 * human (`managedApprovalRequired`) are never approved automatically.
 */
export function readOnlyPermissions(logger: Logger) {
  return (request: PermissionRequest): PermissionRequestResult => {
    const managed = "managedApprovalRequired" in request && request.managedApprovalRequired;
    const approve = request.kind === "read" && !managed;
    logger.info(
      { kind: request.kind, intention: "intention" in request ? request.intention : undefined },
      approve ? "copilot: permission approved" : "copilot: permission declined",
    );
    return approve ? { kind: "approve-once" } : { kind: "reject", feedback: DECLINED_FEEDBACK };
  };
}
