import { basename } from "node:path";
import {
  createAttributedPermissionResult,
  type AttributedPermissionResult,
  type PermissionHandler,
  type PermissionRequest,
  type PermissionRequestResult,
} from "@github/copilot-sdk";
import type { ConfirmAnswer } from "../brain.js";
import type { Logger } from "../logger.js";
import { PermissionPolicy } from "./permission-policy.js";

/** What Copilot is told when a request needed the user's yes, which the bridge can't ask for. */
export const DECLINED_FEEDBACK =
  "The user is talking to you through a voice device that can't ask them for approval right " +
  "now, so this was declined automatically. Don't retry it. Tell them briefly what you wanted to " +
  "do so they can do it themselves or approve it another way.";

/** What Copilot is told when the policy forbids a request outright. */
export const DENIED_FEEDBACK =
  "The user's voice assistant settings don't allow this, so it was declined. Don't retry it or " +
  "try to work around it. Tell them briefly what you wanted to do so they can do it themselves.";

/** What Copilot is told when the user said no. */
export const REFUSED_FEEDBACK =
  "The user said no when asked by voice. Don't retry it or try to work around it; ask them what " +
  "they'd like instead if it matters.";

/** What Copilot is told when the user didn't clearly say yes in time. */
export const UNANSWERED_FEEDBACK =
  "The user was asked by voice but didn't clearly say yes, so this was declined. Don't retry it " +
  "unless they ask you to. Tell them briefly what you wanted to do.";

/** What Copilot is told when the user interrupted before answering. */
export const CANCELLED_FEEDBACK = "The user interrupted before answering, so this was cancelled.";

/** Asks the user of Copilot session `sessionId` a yes/no question by voice. */
export type AskUser = (sessionId: string, question: string) => Promise<ConfirmAnswer>;

const intention = (request: PermissionRequest) =>
  "intention" in request && typeof request.intention === "string" ? request.intention : undefined;

const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

/** Longest command line read out as is; longer ones (or ones full of symbols) are described. */
const SPOKEN_COMMAND_MAX = 60;

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname || url;
  } catch {
    return url;
  }
};

/** A short spoken question asking to go ahead with `request`, e.g. "Can I run npm test?". */
export function questionFor(request: PermissionRequest): string {
  const why = intention(request)?.trim().replace(/\.$/, "");
  let ask: string;
  switch (request.kind) {
    case "shell": {
      const command = request.fullCommandText.trim();
      const speakable = command.length <= SPOKEN_COMMAND_MAX && !/[|&;<>$`\\\n]/.test(command);
      ask = speakable
        ? `Can I run ${command}?`
        : why
          ? `Can I run a command to ${lowerFirst(why)}?`
          : "Can I run a command?";
      break;
    }
    case "write":
      ask = `Can I change ${basename(request.fileName)}?`;
      break;
    case "read":
      ask = `Can I read ${basename(request.path)}?`;
      break;
    case "url":
      ask = `Can I open ${hostOf(request.url)}?`;
      break;
    case "mcp":
      ask = `Can I use ${request.toolTitle || request.toolName} from ${request.serverName}?`;
      break;
    case "custom-tool":
    case "hook":
      ask = `Can I use the ${request.toolName} tool?`;
      break;
    default:
      ask = why ? `Can I ${lowerFirst(why)}?` : `Can I go ahead with a ${request.kind} request?`;
  }
  return `${ask} Say yes or no.`;
}

type Attribution = Parameters<typeof createAttributedPermissionResult>[1];

const byPolicy = (outcome: Attribution["outcome"]): Attribution => ({
  outcome,
  source: "host_policy",
  surface: "sdk",
});

const result = (r: PermissionRequestResult, attribution: Attribution): AttributedPermissionResult =>
  createAttributedPermissionResult(r, attribution);

/**
 * Answers Copilot's permission requests with a `PermissionPolicy` (#43): approves what it allows,
 * declines what it denies with feedback Copilot can pass on, and asks the user by voice (`ask`,
 * #44) about the rest. A spoken yes or no is attributed to the user, so it counts as a human
 * decision. Without `ask`, requests that need a yes are declined.
 */
export function permissionHandler(
  policy: PermissionPolicy,
  logger: Logger,
  ask?: AskUser,
): PermissionHandler {
  return async (request, invocation) => {
    const decision = policy.decide(request);
    const fields = { kind: request.kind, intention: intention(request), ...decision };
    switch (decision.action) {
      case "allow":
        logger.info(fields, "copilot: permission approved");
        return result({ kind: "approve-once" }, byPolicy("auto_approved"));
      case "deny":
        logger.info(fields, "copilot: permission denied by policy");
        return result({ kind: "reject", feedback: DENIED_FEEDBACK }, byPolicy("autopilot_denied"));
      case "ask":
        break;
    }
    if (!ask) {
      logger.info(fields, "copilot: permission declined (can't ask by voice)");
      return result(
        { kind: "reject", feedback: DECLINED_FEEDBACK },
        { outcome: "autopilot_denied", source: "unattended_fallback", surface: "sdk" },
      );
    }
    const question = questionFor(request);
    logger.info({ ...fields, question }, "copilot: asking for permission");
    let answer: ConfirmAnswer;
    try {
      answer = await ask(invocation.sessionId, question);
    } catch (err) {
      logger.warn({ err }, "copilot: couldn't ask for permission");
      answer = "cancelled";
    }
    logger.info({ ...fields, answer }, "copilot: permission answered");
    const human: Attribution = {
      outcome: "prompted_user",
      source: "human_response",
      surface: "sdk",
      responseCapability: "interactive",
    };
    const unanswered: Attribution = {
      outcome: "autopilot_denied",
      source: "unattended_fallback",
      surface: "sdk",
      responseCapability: "interactive",
    };
    switch (answer) {
      case "yes":
        return result({ kind: "approve-once" }, human);
      case "no":
        return result({ kind: "reject", feedback: REFUSED_FEEDBACK }, human);
      case "unclear":
      case "timeout":
        return result({ kind: "reject", feedback: UNANSWERED_FEEDBACK }, unanswered);
      case "cancelled":
        return result({ kind: "reject", feedback: CANCELLED_FEEDBACK }, unanswered);
    }
  };
}
