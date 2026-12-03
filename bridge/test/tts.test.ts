import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { DOWNLINK_SAMPLE_RATE, OpusDecoder, concatPcm } from "../src/audio/opus.js";
import { pcmToWav } from "../src/audio/wav.js";
import { WhisperServerStt } from "../src/speech/stt.js";
import {
  isSpeakable,
  PiperHttpTts,
  speechToOpus,
  synthesizeOpus,
  TtsError,
} from "../src/speech/tts.js";
import { power, sine } from "./signal.js";

describe("isSpeakable", () => {
  it.each([
    ["Hello.", true],
    ["42", true],
    ["¿Qué?", true],
    ["", false],
    ["  \n", false],
    ["...", false],
    ["- * #", false],
  ])("%j -> %s", (text, speakable) => {
    expect(isSpeakable(text)).toBe(speakable);
  });
});

describe("speechToOpus", () => {
  it("resamples to 24 kHz and encodes 60 ms frames, padding the last", () => {
    // 1 s at 22.05 kHz -> 24000 samples -> 16.7 frames of 1440 -> 17 packets.
    const packets = speechToOpus({ pcm: sine(440, 22050, 1), sampleRate: 22050 });
    expect(packets).toHaveLength(17);

    const decoder = new OpusDecoder(DOWNLINK_SAMPLE_RATE);
    const pcm = concatPcm(packets.map((p) => decoder.decode(p)));
    expect(pcm.length).toBe(17 * 1440);
    // The tone survives at its frequency after resampling and the codec.
    const body = pcm.subarray(2400, 21600);
    expect(power(body, 440, DOWNLINK_SAMPLE_RATE)).toBeGreaterThan(
      10 * power(body, 880, DOWNLINK_SAMPLE_RATE),
    );
  });

  it("returns no packets for no audio", () => {
    expect(speechToOpus({ pcm: new Int16Array(0), sampleRate: 22050 })).toEqual([]);
  });
});

interface Received {
  method: string;
  path: string;
  body: unknown;
}

describe("PiperHttpTts", () => {
  const servers: ReturnType<typeof createServer>[] = [];
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (s) =>
          new Promise((resolve) => {
            s.closeAllConnections();
            s.close(resolve);
          }),
      ),
    );
  });

  /** A stand-in Piper server; `reply` decides the response to each request. */
  async function fakeServer(reply: (req: Received, res: ServerResponse) => void) {
    const received: Received[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const r = {
          method: req.method ?? "",
          path: req.url ?? "",
          body: JSON.parse(Buffer.concat(chunks).toString()) as unknown,
        };
        received.push(r);
        reply(r, res);
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${String(port)}`, received };
  }

  /** Replies like Piper: a 22.05 kHz WAV labelled text/html. */
  const wavReply = (pcm: Int16Array) => (_: Received, res: ServerResponse) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(pcmToWav(pcm, 22050));
  };

  it("posts the text to /synthesize and returns the WAV's PCM", async () => {
    const tone = sine(300, 22050, 0.5);
    const { url, received } = await fakeServer(wavReply(tone));
    const tts = new PiperHttpTts({ url: `${url}/`, voice: "en_US-kristin-medium" });

    const speech = await tts.synthesize("  Hello there!\n");
    expect(received).toEqual([
      {
        method: "POST",
        path: "/synthesize",
        body: { text: "Hello there!", voice: "en_US-kristin-medium" },
      },
    ]);
    expect(speech.sampleRate).toBe(22050);
    expect(speech.pcm).toEqual(tone);
    expect(speech.elapsedMs).toBeGreaterThan(0);
  });

  it("sends length_scale when set and omits unset options", async () => {
    const { url, received } = await fakeServer(wavReply(sine(300, 22050, 0.1)));
    await new PiperHttpTts({ url, lengthScale: 0.9 }).synthesize("Hi.");
    await new PiperHttpTts({ url }).synthesize("Hi.");
    expect(received.map((r) => r.body)).toEqual([
      { text: "Hi.", length_scale: 0.9 },
      { text: "Hi." },
    ]);
  });

  it("produces downlink Opus frames via synthesizeOpus", async () => {
    const { url } = await fakeServer(wavReply(sine(300, 22050, 0.3)));
    const packets = await synthesizeOpus(new PiperHttpTts({ url }), "Hi.");
    expect(packets).toHaveLength(5); // 0.3 s = 5 frames of 60 ms
    expect(packets.every((p) => p.length > 0)).toBe(true);
  });

  it("skips text with nothing to say without a request", async () => {
    const { url, received } = await fakeServer(wavReply(sine(300, 22050, 0.1)));
    const tts = new PiperHttpTts({ url });
    for (const text of ["", "  ", "...", "**"]) {
      const speech = await tts.synthesize(text);
      expect(speech.pcm.length).toBe(0);
      expect(await synthesizeOpus(tts, text)).toEqual([]);
    }
    expect(received).toHaveLength(0);
  });

  it.each([
    [
      "HTTP errors",
      (_: Received, res: ServerResponse) => {
        res.writeHead(500, { "content-type": "text/html" });
        res.end("<!doctype html><title>500 Internal Server Error</title>");
      },
      "Piper returned HTTP 500",
    ],
    [
      "non-WAV bodies",
      (_: Received, res: ServerResponse) => {
        res.end("<html>oops</html>");
      },
      "isn't a 16-bit PCM WAV",
    ],
    [
      "stereo audio",
      (_: Received, res: ServerResponse) => {
        res.end(pcmToWav(new Int16Array(200), 22050, 2));
      },
      "Piper sent 2 channels",
    ],
  ])("reports %s as TtsError", async (_, reply, message) => {
    const { url } = await fakeServer(reply);
    const err: unknown = await new PiperHttpTts({ url }).synthesize("Hi.").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TtsError);
    expect((err as Error).message).toContain(message);
  });

  it("times out", async () => {
    const { url } = await fakeServer(() => {
      // never replies
    });
    await expect(new PiperHttpTts({ url, timeoutMs: 100 }).synthesize("Hi.")).rejects.toThrow(
      "Piper timed out after 100 ms",
    );
  });

  it("can be cancelled: the caller's abort comes through as an AbortError", async () => {
    let requested!: () => void;
    const arrived = new Promise<void>((resolve) => (requested = resolve));
    const { url } = await fakeServer(() => {
      requested();
    });
    const controller = new AbortController();
    const pending = new PiperHttpTts({ url }).synthesize("Hi.", { signal: controller.signal });
    await arrived;
    controller.abort();
    const err: unknown = await pending.catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(TtsError);
    expect((err as Error).name).toBe("AbortError");
  });

  it("reports an unreachable server", async () => {
    await expect(new PiperHttpTts({ url: "http://127.0.0.1:9" }).synthesize("Hi.")).rejects.toThrow(
      "Piper request to http://127.0.0.1:9/synthesize failed",
    );
  });
});

// Against a real Piper server (scripts/piper-server.sh). Skipped when none is running.
const up = (url: string) =>
  fetch(url, { signal: AbortSignal.timeout(500) }).then(
    (r) => r.ok,
    () => false,
  );
const ttsUrl = process.env.TTS_TEST_URL ?? "http://127.0.0.1:5000";
const sttUrl = process.env.STT_TEST_URL ?? "http://127.0.0.1:8080";
const [ttsUp, sttUp] = await Promise.all([up(`${ttsUrl}/voices`), up(sttUrl)]);

describe.skipIf(!ttsUp)(`Piper at ${ttsUrl}`, () => {
  const tts = new PiperHttpTts({ url: ttsUrl });
  const sentence = "Hello, I am BMO. Let's play video games!";

  it("synthesizes speech into downlink frames", async () => {
    const speech = await tts.synthesize(sentence);
    expect(speech.pcm.length / speech.sampleRate).toBeGreaterThan(1);
    const packets = speechToOpus(speech);
    expect(packets.length).toBeGreaterThan(15);
  });

  it.skipIf(!sttUp)("round-trips through whisper-server", async () => {
    const speech = await tts.synthesize(sentence);
    const { text } = await new WhisperServerStt({ url: sttUrl }).transcribe(
      speech.pcm,
      speech.sampleRate,
    );
    expect(text.toLowerCase()).toContain("video games");
  });
});
