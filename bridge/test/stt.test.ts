import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { wavToPcm } from "../src/audio/wav.js";
import { cleanTranscript, SttError, WhisperServerStt } from "../src/speech/stt.js";
import { noise, silence, sine } from "./signal.js";

describe("cleanTranscript", () => {
  it.each([
    [" And so my fellow Americans ask not\n", "And so my fellow Americans ask not"],
    ["  hello\n  world ", "hello world"],
    ["[BLANK_AUDIO]", ""],
    [" (wind blowing)\n", ""],
    ["[Music] ♪♪ *laughs*", ""],
    ["[BLANK_AUDIO] what time is it? [BLANK_AUDIO]", "what time is it?"],
    ["...", ""],
    ["Run 3 tests", "Run 3 tests"],
    ["", ""],
  ])("%j -> %j", (raw, clean) => {
    expect(cleanTranscript(raw)).toBe(clean);
  });
});

interface Received {
  path: string;
  /** Multipart form fields by name. */
  fields: Map<string, { filename?: string; data: Buffer }>;
}

function parseMultipart(body: Buffer, contentType: string): Received["fields"] {
  const boundary = /boundary=("?)([^";]+)\1/.exec(contentType)?.[2];
  if (!boundary) throw new Error(`not multipart: ${contentType}`);
  const fields: Received["fields"] = new Map();
  const delimiter = Buffer.from(`\r\n--${boundary}`);
  // Prepend CRLF so the first delimiter matches like the rest.
  const parts = Buffer.concat([Buffer.from("\r\n"), body]);
  let at = parts.indexOf(delimiter);
  while (at !== -1) {
    const next = parts.indexOf(delimiter, at + delimiter.length);
    if (next === -1) break;
    const part = parts.subarray(at + delimiter.length + 2, next);
    const split = part.indexOf("\r\n\r\n");
    const headers = part.subarray(0, split).toString();
    const name = /name="([^"]*)"/.exec(headers)?.[1] ?? "";
    const filename = /filename="([^"]*)"/.exec(headers)?.[1];
    fields.set(name, { ...(filename ? { filename } : {}), data: part.subarray(split + 4) });
    at = next;
  }
  return fields;
}

describe("WhisperServerStt", () => {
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

  /** A stand-in whisper-server; `reply` decides the response to each request. */
  async function fakeServer(reply: (req: Received, res: ServerResponse) => void) {
    const received: Received[] = [];
    const server = createServer((req: IncomingMessage, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const fields = parseMultipart(Buffer.concat(chunks), req.headers["content-type"] ?? "");
        const r = { path: req.url ?? "", fields };
        received.push(r);
        reply(r, res);
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${String(port)}`, received };
  }

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  };

  it("posts a 16 kHz WAV to /inference and returns the cleaned text", async () => {
    const { url, received } = await fakeServer((_, res) => {
      json(res, 200, { text: " Hello BMO.\n" });
    });
    const stt = new WhisperServerStt({ url: `${url}/` });
    const pcm = sine(220, 16000, 1);
    const result = await stt.transcribe(pcm, 16000);

    expect(result.text).toBe("Hello BMO.");
    expect(result.audioMs).toBe(1000);
    expect(result.elapsedMs).toBeGreaterThan(0);
    const [req] = received;
    expect(req?.path).toBe("/inference");
    expect(req?.fields.get("response_format")?.data.toString()).toBe("json");
    const file = req?.fields.get("file");
    expect(file?.filename).toBe("utterance.wav");
    const wav = wavToPcm(file?.data ?? Buffer.alloc(0));
    expect(wav.sampleRate).toBe(16000);
    expect(wav.channels).toBe(1);
    expect(wav.pcm).toEqual(pcm);
  });

  it("resamples other rates to 16 kHz", async () => {
    const { url, received } = await fakeServer((_, res) => {
      json(res, 200, { text: "ok" });
    });
    await new WhisperServerStt({ url }).transcribe(sine(220, 24000, 0.5), 24000);
    const wav = wavToPcm(received[0]?.fields.get("file")?.data ?? Buffer.alloc(0));
    expect(wav.sampleRate).toBe(16000);
    expect(wav.pcm.length).toBe(8000);
  });

  it("skips very short audio without a request", async () => {
    const { url, received } = await fakeServer((_, res) => {
      json(res, 200, { text: "should not be called" });
    });
    const result = await new WhisperServerStt({ url }).transcribe(silence(0.2), 16000);
    expect(result).toEqual({ text: "", audioMs: 200, elapsedMs: 0 });
    expect(received).toHaveLength(0);
  });

  it("reports HTTP errors, error bodies and bad responses as SttError", async () => {
    const replies: [number, unknown][] = [
      [400, "Invalid request"],
      [200, { error: "failed to process audio" }],
      [200, { nope: 1 }],
    ];
    const { url } = await fakeServer((_, res) => {
      const [status, body] = replies.shift() ?? [500, ""];
      if (typeof body === "string") res.writeHead(status).end(body);
      else json(res, status, body);
    });
    const stt = new WhisperServerStt({ url });
    const pcm = silence(1);
    await expect(stt.transcribe(pcm, 16000)).rejects.toThrow(
      new SttError("whisper-server returned HTTP 400: Invalid request"),
    );
    await expect(stt.transcribe(pcm, 16000)).rejects.toThrow(
      "whisper-server error: failed to process audio",
    );
    await expect(stt.transcribe(pcm, 16000)).rejects.toThrow("unexpected response");
  });

  it("times out", async () => {
    const { url } = await fakeServer(() => {
      // never replies
    });
    const stt = new WhisperServerStt({ url, timeoutMs: 100 });
    await expect(stt.transcribe(silence(1), 16000)).rejects.toThrow(
      "whisper-server timed out after 100 ms",
    );
  });

  it("passes the caller's abort through as an AbortError, not an SttError", async () => {
    const { url } = await fakeServer(() => {
      // never replies
    });
    const controller = new AbortController();
    const pending = new WhisperServerStt({ url }).transcribe(silence(1), 16000, {
      signal: controller.signal,
    });
    controller.abort();
    const err: unknown = await pending.catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(SttError);
    expect((err as Error).name).toBe("AbortError");
  });

  it("reports an unreachable server", async () => {
    const stt = new WhisperServerStt({ url: "http://127.0.0.1:9" });
    await expect(stt.transcribe(silence(1), 16000)).rejects.toThrow(
      "whisper-server request to http://127.0.0.1:9/inference failed",
    );
  });
});

// Against a real whisper-server (scripts/whisper-server.sh). Skipped when none is running.
const sttUrl = process.env.STT_TEST_URL ?? "http://127.0.0.1:8080";
const sttUp = await fetch(sttUrl, { signal: AbortSignal.timeout(500) }).then(
  (r) => r.ok,
  () => false,
);

describe.skipIf(!sttUp)(`whisper-server at ${sttUrl}`, () => {
  const stt = new WhisperServerStt({ url: sttUrl });

  it("transcribes speech", async () => {
    const { pcm, sampleRate } = wavToPcm(
      readFileSync(new URL("fixtures/jfk-5s.wav", import.meta.url)),
    );
    const { text } = await stt.transcribe(pcm, sampleRate);
    expect(text.toLowerCase()).toMatch(/and so,? my fellow americans,? ask not/);
  });

  it.each([
    ["silence", silence(2)],
    ["noise", noise(16000, 2, -45)],
  ])("returns empty text for %s", async (_, pcm) => {
    expect((await stt.transcribe(pcm, 16000)).text).toBe("");
  });
});
