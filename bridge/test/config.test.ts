import { describe, expect, it } from "vitest";
import { ConfigError, describeConfig, loadConfig } from "../src/config.js";

const opts = { cwd: "/srv/bmo", lanAddress: () => "192.168.1.50" };

describe("loadConfig", () => {
  it("applies defaults when nothing is set", () => {
    expect(loadConfig({}, opts)).toEqual({
      port: 8000,
      host: "0.0.0.0",
      publicHost: "192.168.1.50",
      deviceToken: undefined,
      allowedDevices: undefined,
      copilotWorkdir: "/srv/bmo",
      copilotToken: undefined,
      copilotModel: undefined,
      brain: "copilot",
      sttUrl: "http://127.0.0.1:8080",
      sttTimeoutMs: 15000,
      ttsUrl: "http://127.0.0.1:5000",
      ttsVoice: undefined,
      ttsTimeoutMs: 15000,
      endpointer: {
        minLevelDb: -55,
        marginDb: 12,
        startMs: 180,
        silenceMs: 800,
        maxSpeechMs: 30000,
        noSpeechMs: 10000,
        prerollMs: 300,
        bargeIn: { enabled: false, marginDb: 18, startMs: 400 },
      },
      confirmTimeoutMs: 10000,
      permissions: {
        allow: ["read"],
        ask: ["shell", "write", "url"],
        deny: [
          { kind: "shell", pattern: "sudo *" },
          { kind: "shell", pattern: "rm -rf *" },
          { kind: "shell", pattern: "git push*" },
        ],
      },
      loopback: false,
      recordDir: undefined,
      logLevel: "info",
    });
  });

  it("treats empty values (as left by .env.example) as unset", () => {
    const c = loadConfig(
      { PORT: "", PUBLIC_HOST: "", DEVICE_TOKEN: " ", COPILOT_WORKDIR: "" },
      opts,
    );
    expect(c.port).toBe(8000);
    expect(c.publicHost).toBe("192.168.1.50");
    expect(c.deviceToken).toBeUndefined();
  });

  it("parses explicit values and resolves the workdir against cwd", () => {
    const c = loadConfig(
      {
        PORT: "9001",
        PUBLIC_HOST: "bmo.local",
        DEVICE_TOKEN: "0123456789abcdef",
        ALLOWED_DEVICES: "28:84:85:A2:4D:68, aa:bb:cc:dd:ee:ff",
        COPILOT_WORKDIR: "projects/demo",
        RECORD_DIR: "recordings",
        LOOPBACK: "1",
        TTS_VOICE: "en_US-ljspeech-medium",
        TTS_TIMEOUT_MS: "5000",
        VAD_MIN_DB: "-60",
        VAD_SILENCE_MS: "900",
        BARGE_IN: "true",
        PERMISSIONS_ALLOW: "read,mcp",
        PERMISSIONS_ASK: "",
        PERMISSIONS_DENY: "none",
        BARGE_IN_MARGIN_DB: "15",
        CONFIRM_TIMEOUT_MS: "20000",
        LOG_LEVEL: "debug",
      },
      opts,
    );
    expect(c).toMatchObject({
      port: 9001,
      publicHost: "bmo.local",
      deviceToken: "0123456789abcdef",
      allowedDevices: ["28:84:85:a2:4d:68", "aa:bb:cc:dd:ee:ff"],
      copilotWorkdir: "/srv/bmo/projects/demo",
      recordDir: "/srv/bmo/recordings",
      loopback: true,
      ttsVoice: "en_US-ljspeech-medium",
      ttsTimeoutMs: 5000,
      endpointer: {
        minLevelDb: -60,
        silenceMs: 900,
        startMs: 180,
        bargeIn: { enabled: true, marginDb: 15, startMs: 400 },
      },
      confirmTimeoutMs: 20000,
      permissions: { allow: ["read", "mcp"], ask: ["shell", "write", "url"], deny: [] },
      logLevel: "debug",
    });
  });

  it.each([
    [{ PORT: "70000" }, "PORT"],
    [{ PORT: "abc" }, "PORT"],
    [{ DEVICE_TOKEN: "short" }, "DEVICE_TOKEN"],
    [{ ALLOWED_DEVICES: "28:84:85:a2:4d" }, "ALLOWED_DEVICES"],
    [{ ALLOWED_DEVICES: " , " }, "ALLOWED_DEVICES"],
    [{ STT_URL: "not a url" }, "STT_URL"],
    [{ LOG_LEVEL: "loud" }, "LOG_LEVEL"],
    [{ VAD_MIN_DB: "10" }, "VAD_MIN_DB"],
    [{ LOOPBACK: "yes" }, "LOOPBACK"],
    [{ BARGE_IN: "on" }, "BARGE_IN"],
    [{ PERMISSIONS_ASK: "shell,exec" }, "PERMISSIONS_ASK"],
    [{ PERMISSIONS_DENY: "shell:" }, "PERMISSIONS_DENY"],
    [{ PERMISSIONS_ALLOW: "read,shell" }, "both allowed and asked: shell"],
    [{ VAD_SILENCE_MS: "-1" }, "VAD_SILENCE_MS"],
  ])("rejects invalid %o", (env, key) => {
    expect(() => loadConfig(env, opts)).toThrow(ConfigError);
    expect(() => loadConfig(env, opts)).toThrow(key);
  });
});

describe("Copilot token", () => {
  it("prefers COPILOT_GITHUB_TOKEN, then GH_TOKEN, then GITHUB_TOKEN", () => {
    const all = { COPILOT_GITHUB_TOKEN: "a", GH_TOKEN: "b", GITHUB_TOKEN: "c" };
    expect(loadConfig(all, opts).copilotToken).toBe("a");
    expect(loadConfig({ ...all, COPILOT_GITHUB_TOKEN: "" }, opts).copilotToken).toBe("b");
    expect(loadConfig({ GITHUB_TOKEN: "c" }, opts).copilotToken).toBe("c");
  });
});

describe("describeConfig", () => {
  it("masks the device token", () => {
    const c = loadConfig({ DEVICE_TOKEN: "0123456789abcdef" }, opts);
    expect(describeConfig(c).deviceToken).toBe("***");
    expect(JSON.stringify(describeConfig(c))).not.toContain("0123456789abcdef");
    expect(describeConfig(loadConfig({}, opts)).deviceToken).toBe("(unset)");
  });

  it("masks the Copilot token", () => {
    const c = loadConfig({ GH_TOKEN: "gho_secret" }, opts);
    expect(describeConfig(c).copilotToken).toBe("***");
    expect(JSON.stringify(describeConfig(c))).not.toContain("gho_secret");
  });
});
