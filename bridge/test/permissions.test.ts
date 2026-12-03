import type { PermissionRequest } from "@github/copilot-sdk";
import { describe, expect, it } from "vitest";
import { PermissionPolicy, parseDenyRules, parseKinds } from "../src/copilot/permission-policy.js";
import {
  DECLINED_FEEDBACK,
  DENIED_FEEDBACK,
  permissionHandler,
} from "../src/copilot/permissions.js";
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

describe("permissionHandler", () => {
  const handle = permissionHandler(new PermissionPolicy(), createLogger("silent"));
  const invocation = { sessionId: "s" };

  it("approves, declines what needs a yes, and denies with different feedback", async () => {
    expect(await handle(request({ kind: "read", path: "/w" }), invocation)).toEqual({
      kind: "approve-once",
    });
    expect(await handle(shell("npm test"), invocation)).toEqual({
      kind: "reject",
      feedback: DECLINED_FEEDBACK,
    });
    expect(await handle(shell("sudo reboot"), invocation)).toEqual({
      kind: "reject",
      feedback: DENIED_FEEDBACK,
    });
  });
});
