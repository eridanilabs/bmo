import type { PermissionRequest } from "@github/copilot-sdk";
import { describe, expect, it, vi } from "vitest";
import { PermissionPolicy, parseDenyRules, parseKinds } from "../src/copilot/permission-policy.js";
import {
  CANCELLED_FEEDBACK,
  DECLINED_FEEDBACK,
  DENIED_FEEDBACK,
  REFUSED_FEEDBACK,
  UNANSWERED_FEEDBACK,
  permissionHandler,
  questionFor,
} from "../src/copilot/permissions.js";
import type { ConfirmAnswer } from "../src/brain.js";
import { createLogger } from "../src/logger.js";

const request = (r: Record<string, unknown>) => r as unknown as PermissionRequest;
const shell = (fullCommandText: string, segments = [fullCommandText]) =>
  request({
    kind: "shell",
    fullCommandText,
    commandSegments: segments.map((s) => ({ fullCommandText: s, identifier: s.split(" ")[0] })),
    intention: "Run a command",
  });

describe("PermissionPolicy (defaults)", () => {
  const policy = new PermissionPolicy();

  it("allows reads and asks about commands, writes and URLs", () => {
    expect(policy.decide(request({ kind: "read", path: "/w/a.txt" }))).toEqual({ action: "allow" });
    for (const r of [
      shell("npm test"),
      request({ kind: "write", fileName: "/w/note.txt" }),
      request({ kind: "url", url: "https://example.com" }),
    ]) {
      expect(policy.decide(r)).toEqual({ action: "ask", managed: false });
    }
  });

  it("declines kinds it neither allows nor asks about", () => {
    for (const kind of ["mcp", "memory", "custom-tool", "hook"]) {
      expect(policy.decide(request({ kind }))).toEqual({ action: "deny", reason: "kind" });
    }
  });

  it("denies matching commands, also inside a compound command line", () => {
    expect(policy.decide(shell("sudo apt install x"))).toMatchObject({
      action: "deny",
      rule: "shell:sudo *",
    });
    expect(policy.decide(shell("cd /w && rm -rf build", ["cd /w", "rm -rf build"]))).toMatchObject({
      action: "deny",
      rule: "shell:rm -rf *",
    });
    expect(policy.decide(shell("git push origin main"))).toMatchObject({ action: "deny" });
    expect(policy.decide(shell("git status"))).toMatchObject({ action: "ask" });
    expect(policy.decide(shell("echo sudo rm -rf"))).toMatchObject({ action: "ask" });
  });

  it("asks a human when organisation policy requires one, even for allowed kinds", () => {
    expect(
      policy.decide(request({ kind: "read", path: "/w", managedApprovalRequired: true })),
    ).toEqual({ action: "ask", managed: true });
  });
});

describe("PermissionPolicy (configured)", () => {
  it("matches deny rules against paths, URLs and MCP and custom tools", () => {
    const policy = new PermissionPolicy({
      allow: ["read", "mcp", "custom-tool"],
      ask: ["write", "url"],
      deny: parseDenyRules(
        "write:*.env, read:/etc/*, url:http://*, mcp:github/delete_?ranch, custom-tool:deploy*",
      ),
    });
    expect(policy.decide(request({ kind: "write", fileName: "/w/.env" }))).toMatchObject({
      action: "deny",
      rule: "write:*.env",
    });
    expect(
      policy.decide(request({ kind: "write", fileName: "link.txt", resolvedPath: "/w/prod.env" })),
    ).toMatchObject({ action: "deny" });
    expect(policy.decide(request({ kind: "read", path: "/etc/passwd" }))).toMatchObject({
      action: "deny",
    });
    expect(
      policy.decide(request({ kind: "read", path: "/w/link", resolvedPath: "/etc/shadow" })),
    ).toMatchObject({ action: "deny" });
    expect(policy.decide(request({ kind: "url", url: "http://x.test/" }))).toMatchObject({
      action: "deny",
    });
    expect(policy.decide(request({ kind: "url", url: "https://x.test/" }))).toMatchObject({
      action: "ask",
    });
    const mcp = (toolName: string) => request({ kind: "mcp", serverName: "github", toolName });
    expect(policy.decide(mcp("delete_branch"))).toMatchObject({ action: "deny" });
    expect(policy.decide(mcp("get_issue"))).toEqual({ action: "allow" });
    const tool = (toolName: string) => request({ kind: "custom-tool", toolName });
    expect(policy.decide(tool("deploy_prod"))).toMatchObject({ action: "deny" });
    expect(policy.decide(tool("lint"))).toEqual({ action: "allow" });
  });

  it("denies a whole kind with a bare rule, even if it is allowed", () => {
    const policy = new PermissionPolicy({ allow: ["read"], ask: [], deny: parseDenyRules("read") });
    expect(policy.decide(request({ kind: "read", path: "/w" }))).toEqual({
      action: "deny",
      reason: "rule",
      rule: "read",
    });
  });

  it("treats glob characters literally otherwise", () => {
    const policy = new PermissionPolicy({
      allow: [],
      ask: ["shell"],
      deny: parseDenyRules("shell:a.b"),
    });
    expect(policy.decide(shell("a.b"))).toMatchObject({ action: "deny" });
    expect(policy.decide(shell("axb"))).toMatchObject({ action: "ask" });
  });

  it("rejects a kind that is both allowed and asked about", () => {
    expect(() => new PermissionPolicy({ allow: ["read"], ask: ["read"], deny: [] })).toThrow(
      "both allowed and asked: read",
    );
  });
});

describe("parsing", () => {
  it("parses kind lists and deny rules", () => {
    expect(parseKinds(" shell, write ,")).toEqual(["shell", "write"]);
    expect(parseDenyRules("mcp, shell: sudo *")).toEqual([
      { kind: "mcp" },
      { kind: "shell", pattern: "sudo *" },
    ]);
  });

  it("rejects unknown kinds and empty patterns", () => {
    expect(() => parseKinds("shell,exec")).toThrow('unknown permission kind "exec"');
    expect(() => parseDenyRules("exec:rm *")).toThrow('unknown permission kind "exec"');
    expect(() => parseDenyRules("shell:")).toThrow("empty pattern");
  });

  it("rejects patterns for kinds that have nothing to match them against", () => {
    expect(() => parseDenyRules("memory:*")).toThrow('use "memory" to deny them all');
    expect(
      () =>
        new PermissionPolicy({ allow: [], ask: [], deny: [{ kind: "workflow", pattern: "*" }] }),
    ).toThrow('deny rule "workflow:*"');
  });
});

describe("questionFor", () => {
  it("reads out short commands and describes the rest", () => {
    expect(questionFor(shell("npm test"))).toBe("Can I run npm test? Say yes or no.");
    expect(
      questionFor(
        request({
          kind: "shell",
          fullCommandText: "cd /w && npm ci",
          intention: "Install dependencies.",
        }),
      ),
    ).toBe("Can I run a command to install dependencies? Say yes or no.");
    expect(questionFor(request({ kind: "shell", fullCommandText: "x".repeat(61) }))).toBe(
      "Can I run a command? Say yes or no.",
    );
  });

  it("names the file, host or tool", () => {
    expect(questionFor(request({ kind: "write", fileName: "/w/src/app.ts" }))).toBe(
      "Can I change app.ts? Say yes or no.",
    );
    expect(questionFor(request({ kind: "url", url: "https://example.com/a?b" }))).toBe(
      "Can I open example.com? Say yes or no.",
    );
    expect(
      questionFor(
        request({ kind: "mcp", serverName: "github", toolName: "create_issue", toolTitle: "" }),
      ),
    ).toBe("Can I use create_issue from github? Say yes or no.");
  });
});

describe("permissionHandler", () => {
  const invocation = { sessionId: "s" };
  const unwrap = (r: unknown) => (r as { result: unknown }).result;
  const attribution = (r: unknown) =>
    (r as { decisionContext: { outcome: string; source: string } }).decisionContext;

  it("approves, denies, and declines what needs a yes when it can't ask", async () => {
    const handle = permissionHandler(new PermissionPolicy(), createLogger("silent"));
    const read = await handle(request({ kind: "read", path: "/w" }), invocation);
    expect(unwrap(read)).toEqual({ kind: "approve-once" });
    expect(attribution(read)).toMatchObject({ outcome: "auto_approved", source: "host_policy" });
    expect(unwrap(await handle(shell("npm test"), invocation))).toEqual({
      kind: "reject",
      feedback: DECLINED_FEEDBACK,
    });
    expect(unwrap(await handle(shell("sudo reboot"), invocation))).toEqual({
      kind: "reject",
      feedback: DENIED_FEEDBACK,
    });
  });

  it("asks by voice and attributes a yes or no to the user", async () => {
    const ask = vi.fn<(sessionId: string, question: string) => Promise<ConfirmAnswer>>();
    const handle = permissionHandler(new PermissionPolicy(), createLogger("silent"), ask);

    ask.mockResolvedValueOnce("yes");
    const yes = await handle(shell("npm test"), invocation);
    expect(ask).toHaveBeenCalledWith("s", "Can I run npm test? Say yes or no.");
    expect(unwrap(yes)).toEqual({ kind: "approve-once" });
    expect(attribution(yes)).toMatchObject({ outcome: "prompted_user", source: "human_response" });

    const answers: [ConfirmAnswer, string, string][] = [
      ["no", REFUSED_FEEDBACK, "human_response"],
      ["unclear", UNANSWERED_FEEDBACK, "unattended_fallback"],
      ["timeout", UNANSWERED_FEEDBACK, "unattended_fallback"],
      ["cancelled", CANCELLED_FEEDBACK, "unattended_fallback"],
    ];
    for (const [answer, feedback, source] of answers) {
      ask.mockResolvedValueOnce(answer);
      const r = await handle(shell("npm test"), invocation);
      expect(unwrap(r), answer).toEqual({ kind: "reject", feedback });
      expect(attribution(r).source, answer).toBe(source);
    }

    ask.mockRejectedValueOnce(new Error("gone"));
    expect(unwrap(await handle(shell("npm test"), invocation))).toMatchObject({
      feedback: CANCELLED_FEEDBACK,
    });
  });

  it("never asks about what the policy allows or denies", async () => {
    const ask = vi.fn<(sessionId: string, question: string) => Promise<ConfirmAnswer>>();
    const handle = permissionHandler(new PermissionPolicy(), createLogger("silent"), ask);
    await handle(request({ kind: "read", path: "/w" }), invocation);
    await handle(shell("sudo reboot"), invocation);
    expect(ask).not.toHaveBeenCalled();
  });
});
