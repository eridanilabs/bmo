import type { PermissionHandler, PermissionRequest } from "@github/copilot-sdk";
import type { Logger } from "../logger.js";
import { PermissionPolicy } from "./permission-policy.js";

/** What Copilot is told when a request needed the user's yes, which the bridge can't ask for yet. */
export const DECLINED_FEEDBACK =
  "The user is talking to you through a voice device that can't ask them for approval yet, so " +
  "this was declined automatically. Don't retry it. Tell them briefly what you wanted to do so " +
  "they can do it themselves or approve it another way.";

/** What Copilot is told when the policy forbids a request outright. */
export const DENIED_FEEDBACK =
  "The user's voice assistant settings don't allow this, so it was declined. Don't retry it or " +
  "try to work around it. Tell them briefly what you wanted to do so they can do it themselves.";

const intention = (request: PermissionRequest) =>
  "intention" in request && typeof request.intention === "string" ? request.intention : undefined;

/**
 * Answers Copilot's permission requests with a `PermissionPolicy` (#43): approves what it allows,
 * and declines what it denies with feedback Copilot can pass on. Requests that need the user's yes
 * are declined too until spoken confirmation exists (#44).
 */
export function permissionHandler(policy: PermissionPolicy, logger: Logger): PermissionHandler {
  return (request) => {
    const decision = policy.decide(request);
    const fields = { kind: request.kind, intention: intention(request), ...decision };
    switch (decision.action) {
      case "allow":
        logger.info(fields, "copilot: permission approved");
        return { kind: "approve-once" };
      case "deny":
        logger.info(fields, "copilot: permission denied by policy");
        return { kind: "reject", feedback: DENIED_FEEDBACK };
      case "ask":
        logger.info(fields, "copilot: permission declined (can't ask by voice yet)");
        return { kind: "reject", feedback: DECLINED_FEEDBACK };
    }
  };
}
