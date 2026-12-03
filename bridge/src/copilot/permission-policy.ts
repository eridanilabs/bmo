import type { PermissionRequest } from "@github/copilot-sdk";

export type PermissionKind = PermissionRequest["kind"];

// A record, so this fails to compile if the SDK adds a kind that isn't listed.
const KINDS: Record<PermissionKind, true> = {
  shell: true,
  write: true,
  read: true,
  url: true,
  mcp: true,
  memory: true,
  "custom-tool": true,
  hook: true,
  workflow: true,
  "extension-management": true,
  "extension-permission-access": true,
  "extension-env-access": true,
};

/** Every kind of permission request the runtime sends. */
export const PERMISSION_KINDS = Object.keys(KINDS) as PermissionKind[];

/** A deny rule: requests of `kind` whose subject (command, path, URL…) matches `pattern`. */
export interface DenyRule {
  kind: PermissionKind;
  /** Glob: `*` is any text, `?` one character. Unset: every request of the kind. */
  pattern?: string;
}

export interface PermissionPolicyConfig {
  /** Approved without asking. */
  allow: PermissionKind[];
  /** Asked about by voice. Kinds in neither list are declined. */
  ask: PermissionKind[];
  /** Declined outright, whatever `allow` and `ask` say. */
  deny: DenyRule[];
}

export const DEFAULT_PERMISSION_POLICY: PermissionPolicyConfig = {
  allow: ["read"],
  ask: ["shell", "write", "url"],
  deny: [
    { kind: "shell", pattern: "sudo *" },
    { kind: "shell", pattern: "rm -rf *" },
    { kind: "shell", pattern: "git push*" },
  ],
};

export type PermissionDecision =
  | { action: "allow" }
  /** Needs the user's yes. `managed`: organisation policy requires a human to decide. */
  | { action: "ask"; managed: boolean }
  | { action: "deny"; reason: "kind" | "rule"; rule?: string };

/** Kinds whose requests have a subject a `kind:pattern` deny rule can match (see `subjects`). */
export const PATTERN_KINDS: readonly PermissionKind[] = [
  "shell",
  "write",
  "read",
  "url",
  "mcp",
  "custom-tool",
  "hook",
];

const isKind = (v: string): v is PermissionKind =>
  (PERMISSION_KINDS as readonly string[]).includes(v);

/** Parses a comma-separated list of kinds, e.g. `shell,write`. Throws on an unknown kind. */
export function parseKinds(list: string): PermissionKind[] {
  const kinds = list
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);
  for (const k of kinds) {
    if (!isKind(k))
      throw new Error(`unknown permission kind "${k}" (${PERMISSION_KINDS.join(", ")})`);
  }
  return kinds.filter(isKind);
}

/** Parses comma-separated deny rules, `kind` or `kind:pattern`, e.g. `mcp,shell:sudo *`. */
export function parseDenyRules(list: string): DenyRule[] {
  return list
    .split(",")
    .map((r) => r.trim())
    .filter(Boolean)
    .map((rule) => {
      const colon = rule.indexOf(":");
      const kind = (colon < 0 ? rule : rule.slice(0, colon)).trim();
      const pattern = colon < 0 ? undefined : rule.slice(colon + 1).trim();
      if (!isKind(kind)) throw new Error(`deny rule "${rule}": unknown permission kind "${kind}"`);
      if (pattern === "") throw new Error(`deny rule "${rule}": empty pattern`);
      if (pattern !== undefined && !PATTERN_KINDS.includes(kind))
        throw new Error(
          `deny rule "${rule}": ${kind} requests can't be matched by pattern; use "${kind}" to deny them all`,
        );
      return pattern === undefined ? { kind } : { kind, pattern };
    });
}

export const formatDenyRule = (rule: DenyRule) =>
  rule.pattern === undefined ? rule.kind : `${rule.kind}:${rule.pattern}`;

function globToRegExp(glob: string): RegExp {
  const body = glob
    .split("")
    .map((c) => (c === "*" ? ".*" : c === "?" ? "." : c.replace(/[.+^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${body}$`, "s");
}

/**
 * What a request's deny rules are matched against: each command of a shell request (and the whole
 * command line), the file of a write or read (as given and resolved), the URL, an MCP tool as
 * `server/tool`, or a custom tool's or hook's tool name. Kinds not in `PATTERN_KINDS` have none.
 */
export function subjects(request: PermissionRequest): string[] {
  switch (request.kind) {
    case "shell":
      return [
        request.fullCommandText,
        ...(request.commandSegments ?? []).map((s) => s.fullCommandText),
      ].map((s) => s.trim());
    case "write":
      return [request.fileName, ...(request.resolvedPath ? [request.resolvedPath] : [])];
    case "read":
      return [request.path, ...(request.resolvedPath ? [request.resolvedPath] : [])];
    case "url":
      return [request.url];
    case "mcp":
      return [`${request.serverName}/${request.toolName}`];
    case "custom-tool":
    case "hook":
      return [request.toolName];
    default:
      return [];
  }
}

/**
 * Decides what to do with a Copilot permission request:
 * 1. a deny rule matches, or the kind is in neither `allow` nor `ask` → deny;
 * 2. organisation policy says a human must decide (`managedApprovalRequired`) → ask;
 * 3. the kind is in `allow` → allow, else ask.
 */
export class PermissionPolicy {
  readonly config: PermissionPolicyConfig;
  private readonly rules: { rule: DenyRule; match: RegExp | undefined }[];

  constructor(config: PermissionPolicyConfig = DEFAULT_PERMISSION_POLICY) {
    const both = config.allow.filter((k) => config.ask.includes(k));
    if (both.length > 0) {
      throw new Error(`permission kinds both allowed and asked: ${both.join(", ")}`);
    }
    const unmatchable = config.deny.find(
      (r) => r.pattern !== undefined && !PATTERN_KINDS.includes(r.kind),
    );
    if (unmatchable) {
      throw new Error(`deny rule "${formatDenyRule(unmatchable)}": kind has no pattern subject`);
    }
    this.config = config;
    this.rules = config.deny.map((rule) => ({
      rule,
      match: rule.pattern === undefined ? undefined : globToRegExp(rule.pattern),
    }));
  }

  decide(request: PermissionRequest): PermissionDecision {
    const subjectsOf = subjects(request);
    for (const { rule, match } of this.rules) {
      if (rule.kind !== request.kind) continue;
      if (!match || subjectsOf.some((s) => match.test(s))) {
        return { action: "deny", reason: "rule", rule: formatDenyRule(rule) };
      }
    }
    const allowed = this.config.allow.includes(request.kind);
    if (!allowed && !this.config.ask.includes(request.kind))
      return { action: "deny", reason: "kind" };
    const managed = request.managedApprovalRequired === true;
    return allowed && !managed ? { action: "allow" } : { action: "ask", managed };
  }
}
