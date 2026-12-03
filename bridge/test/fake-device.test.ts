import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DOWNLINK_SAMPLE_RATE,
  OpusDecoder,
  OpusEncoder,
  UPLINK_SAMPLE_RATE,
} from "../src/audio/opus.js";
import { resampleLinear } from "../src/audio/resample.js";
import { wavToPcm } from "../src/audio/wav.js";
import { DOWNLINK_AUDIO } from "../src/device-socket.js";
import { FAKE_DEVICE_ID, FakeDevice, requestOta, type Received } from "../src/fake-device.js";
import { createLogger } from "../src/logger.js";
import { SessionRecorder } from "../src/recorder.js";
import { createBridgeServer, type BridgeServer } from "../src/server.js";
import { DeviceSession, type Utterance } from "../src/session.js";
import { power, rms, sine } from "./signal.js";

const TOKEN = "0123456789abcdef";
const logger = createLogger("silent");

let bridge: BridgeServer | undefined;
let tmp: string | undefined;

afterEach(async () => {
  await bridge?.close();
  bridge = undefined;
  if (tmp) await rm(tmp, { recursive: true, force: true });
  tmp = undefined;
});

/** Starts a bridge whose sessions echo each utterance back as TTS, like the M2 loopback. */
async function startEchoBridge(recordDir?: string) {
  const utterances: Utterance[] = [];
  let markClosed = () => {};
  const sessionClosed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });
  bridge = createBridgeServer(
    {
      host: "127.0.0.1",
      port: 0,
      publicHost: "127.0.0.1",
      deviceToken: TOKEN,
      allowedDevices: [FAKE_DEVICE_ID],
    },
    logger,
    {
      onDevice: (conn) => {
        const tap = recordDir
          ? new SessionRecorder({
              dir: recordDir,
              deviceId: conn.deviceId,
              sessionId: conn.sessionId,
              uplinkSampleRate: conn.hello.audio_params.sample_rate,
              downlinkSampleRate: DOWNLINK_AUDIO.sample_rate,
              logger,
            })
          : undefined;
        new DeviceSession(
          conn,
          {
            onUtterance: (session, u) => {
              utterances.push(u);
              const pcm = new OpusDecoder(UPLINK_SAMPLE_RATE).decodeAll(u.frames);
              const encoder = new OpusEncoder(DOWNLINK_SAMPLE_RATE);
              const up = resampleLinear(pcm, UPLINK_SAMPLE_RATE, DOWNLINK_SAMPLE_RATE);
              session.send({ type: "tts", state: "start" });
              session.send({ type: "tts", state: "sentence_start", text: "echo" });
              for (const p of [...encoder.push(up), ...encoder.flush()]) session.sendAudio(p);
              session.send({ type: "tts", state: "stop" });
            },
            onClose: () => {
              markClosed();
            },
          },
          tap ? { tap } : {},
        );
      },
    },
  );
  const addr = await bridge.listen();
  return { url: `http://127.0.0.1:${String(addr.port)}`, utterances, sessionClosed };
}

/** The OTA reply advertises the configured port (0 here), so tests use the real one. */
const wsUrl = (httpUrl: string) => `${httpUrl.replace("http", "ws")}/bmo/v1/`;

const isTtsStop = (m: Received) => m.type === "tts" && m.state === "stop";

describe("FakeDevice", () => {
  it("does OTA, hello and a full utterance round trip against the bridge", async () => {
    const { url, utterances } = await startEchoBridge();

    const ota = await requestOta(url);
    expect(ota.websocket).toMatchObject({ token: TOKEN, version: 1 });
    expect(ota.websocket.url).toMatch(/\/bmo\/v1\/$/);
    const device = await FakeDevice.connect({ url: wsUrl(url), token: ota.websocket.token });
    expect(device.serverHello.audio_params.sample_rate).toBe(DOWNLINK_SAMPLE_RATE);

    device.listenStart("manual");
    const sent = await device.streamPcm(sine(440, UPLINK_SAMPLE_RATE, 1), { paceMs: 0 });
    device.listenStop();
    await device.waitFor(isTtsStop);

    expect(sent).toBe(17); // 1 s in 60 ms frames, last one padded
    expect(utterances).toHaveLength(1);
    expect(utterances[0]).toMatchObject({ mode: "manual", reason: "listen_stop" });
    expect(utterances[0]?.frames).toHaveLength(sent);
    expect(device.messages.map((m) => (m.type === "tts" ? m.state : m.type))).toEqual([
      "start",
      "sentence_start",
      "stop",
    ]);

    const { pcm, sampleRate } = device.downlinkPcm();
    expect(sampleRate).toBe(DOWNLINK_SAMPLE_RATE);
    expect(pcm.length / sampleRate).toBeCloseTo(1.02, 2);
    expect(rms(pcm)).toBeGreaterThan(2000);
    expect(power(pcm, 440, sampleRate)).toBeGreaterThan(50 * power(pcm, 1000, sampleRate));
    await device.close();
  });

  it("surfaces auth and allowlist failures", async () => {
    const { url } = await startEchoBridge();
    await expect(requestOta(url, { deviceId: "aa:bb:cc:dd:ee:ff" })).rejects.toThrow(/HTTP 403/);
    await expect(
      FakeDevice.connect({ url: wsUrl(url), token: "wrong-token-xxxx" }),
    ).rejects.toThrow(/HTTP 401/);
  });

  it("waitFor only matches messages from the given mark", async () => {
    const { url } = await startEchoBridge();
    const device = await FakeDevice.connect({ url: wsUrl(url), token: TOKEN });
    for (let turn = 0; turn < 2; turn++) {
      const mark = device.mark();
      device.listenStart();
      await device.streamPcm(sine(300, UPLINK_SAMPLE_RATE, 0.2), { paceMs: 0 });
      device.listenStop();
      await device.waitFor(isTtsStop, { since: mark });
    }
    expect(device.messages.filter(isTtsStop)).toHaveLength(2);
    await expect(device.waitFor(() => false, { timeoutMs: 20 })).rejects.toThrow(/20 ms/);
    await device.close();
  });
});

describe("SessionRecorder", () => {
  it("writes each session's uplink and downlink audio to WAV on close", async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "bmo-rec-"));
    const { url, sessionClosed } = await startEchoBridge(tmp);
    const device = await FakeDevice.connect({ url: wsUrl(url), token: TOKEN });
    device.listenStart();
    await device.streamPcm(sine(440, UPLINK_SAMPLE_RATE, 0.6), { paceMs: 0 });
    device.listenStop();
    await device.waitFor(isTtsStop);
    await device.close();
    await sessionClosed;

    // The recorder writes asynchronously after the session closes.
    let files: string[] = [];
    for (let i = 0; i < 50 && files.length < 2; i++) {
      files = (await readdir(tmp)).sort();
      if (files.length < 2) await new Promise((r) => setTimeout(r, 20));
    }
    const prefix = `_${FAKE_DEVICE_ID.replace(/:/g, "")}_${device.sessionId.slice(0, 8)}_`;
    expect(files).toHaveLength(2);
    expect(files[0]).toContain(`${prefix}downlink.wav`);
    expect(files[1]).toContain(`${prefix}uplink.wav`);

    const down = wavToPcm(await readFile(path.join(tmp, files[0] ?? "")));
    const up = wavToPcm(await readFile(path.join(tmp, files[1] ?? "")));
    expect(up.sampleRate).toBe(UPLINK_SAMPLE_RATE);
    expect(down.sampleRate).toBe(DOWNLINK_SAMPLE_RATE);
    expect(up.pcm.length / up.sampleRate).toBeCloseTo(0.6, 2);
    expect(power(up.pcm, 440, UPLINK_SAMPLE_RATE)).toBeGreaterThan(
      50 * power(up.pcm, 1000, UPLINK_SAMPLE_RATE),
    );
  });

  it("skips empty directions and caps packets per direction", async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "bmo-rec-"));
    const recorder = new SessionRecorder({
      dir: tmp,
      deviceId: FAKE_DEVICE_ID,
      sessionId: "12345678-aaaa",
      uplinkSampleRate: UPLINK_SAMPLE_RATE,
      downlinkSampleRate: DOWNLINK_SAMPLE_RATE,
      logger,
      maxPackets: 3,
      now: new Date("2026-01-02T03:04:05.678Z"),
    });
    const encoder = new OpusEncoder(UPLINK_SAMPLE_RATE);
    for (const p of encoder.push(sine(440, UPLINK_SAMPLE_RATE, 0.6))) recorder.uplink(p);

    const written = await recorder.close();
    expect(written.map((f) => path.basename(f))).toEqual([
      "2026-01-02T03-04-05-678Z_02b000000001_12345678_uplink.wav",
    ]);
    const { pcm } = wavToPcm(await readFile(written[0] ?? ""));
    expect(pcm.length).toBe(3 * 960);
    expect(await recorder.close()).toEqual([]);
  });
});
