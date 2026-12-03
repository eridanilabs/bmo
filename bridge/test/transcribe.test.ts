import { afterEach, describe, expect, it } from "vitest";
import { FakeDevice, type Received } from "../src/fake-device.js";
import { createLogger } from "../src/logger.js";
import { createBridgeServer, type BridgeServer } from "../src/server.js";
import { DeviceSession } from "../src/session.js";
import type { SpeechToText, TranscribeOptions } from "../src/speech/stt.js";
import { transcribeHandlers } from "../src/transcribe.js";
import { sine } from "./signal.js";

describe("transcribeHandlers", () => {
  let bridge: BridgeServer | undefined;
  afterEach(async () => {
    await bridge?.close();
    bridge = undefined;
  });

  async function start(stt: SpeechToText, transcripts: string[] = []) {
    bridge = createBridgeServer(
      {
        host: "127.0.0.1",
        port: 0,
        publicHost: "127.0.0.1",
        deviceToken: undefined,
        allowedDevices: undefined,
      },
      createLogger("silent"),
      {
        onDevice: (conn) => {
          new DeviceSession(
            conn,
            transcribeHandlers({
              stt,
              onTranscript: (_, text) => {
                transcripts.push(text);
              },
            }),
          );
        },
      },
    );
    const { port } = await bridge.listen();
    return FakeDevice.connect({ url: `ws://127.0.0.1:${String(port)}/bmo/v1/` });
  }

  /** One push-to-talk style utterance (manual mode ends it with listen stop). */
  async function speak(device: FakeDevice, seconds = 1) {
    device.listenStart("manual");
    await device.streamPcm(sine(220, 16000, seconds), { paceMs: 0 });
    device.listenStop();
  }

  const stubStt = (
    transcribe: (pcm: Int16Array, rate: number, o?: TranscribeOptions) => Promise<string>,
  ): SpeechToText => ({
    transcribe: async (pcm, rate, o) => ({
      text: await transcribe(pcm, rate, o),
      audioMs: (pcm.length / rate) * 1000,
      elapsedMs: 1,
    }),
  });

  it("sends the transcript to the device and passes it on", async () => {
    const heard: number[] = [];
    const transcripts: string[] = [];
    const device = await start(
      stubStt((pcm, rate) => {
        heard.push(pcm.length / rate);
        return Promise.resolve("hello BMO");
      }),
      transcripts,
    );
    await speak(device, 1.2);
    const stt = await device.waitFor((m) => m.type === "stt");
    expect(stt).toEqual({ type: "stt", text: "hello BMO" });
    expect(transcripts).toEqual(["hello BMO"]);
    expect(heard[0]).toBeCloseTo(1.2, 1);
    await device.close();
  });

  it("ignores empty transcripts", async () => {
    let calls = 0;
    const device = await start(
      stubStt(() => {
        calls++;
        return Promise.resolve(calls === 1 ? "" : "second");
      }),
    );
    await speak(device);
    await speak(device);
    await device.waitFor((m) => m.type === "stt");
    expect(device.messages.filter((m) => m.type === "stt")).toEqual([
      { type: "stt", text: "second" },
    ]);
    await device.close();
  });

  it("shows an alert when speech-to-text fails", async () => {
    const device = await start(stubStt(() => Promise.reject(new Error("connection refused"))));
    await speak(device);
    const alert = await device.waitFor((m: Received) => m.type === "alert");
    expect(alert).toMatchObject({ type: "alert", emotion: "sad" });
    await device.close();
  });

  it("cancels transcription when the device aborts", async () => {
    let signal: AbortSignal | undefined;
    const device = await start(
      stubStt(
        (_, __, o) =>
          new Promise((_resolve, reject) => {
            signal = o?.signal;
            o?.signal?.addEventListener("abort", () => {
              reject(new DOMException("aborted", "AbortError"));
            });
          }),
      ),
    );
    await speak(device);
    await expect.poll(() => signal).toBeDefined();
    device.abort();
    await expect.poll(() => signal?.aborted).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(device.messages.filter((m) => m.type === "alert" || m.type === "stt")).toEqual([]);
    await device.close();
  });
});
