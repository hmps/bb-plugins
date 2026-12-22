import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EndpointError } from "../lib/errors.ts";
import { transcribeAudio, type TranscribeOptions } from "../lib/service.ts";
import { audioFormat, TRANSCRIPTION_INSTRUCTIONS } from "../lib/transcription.ts";
import { chatResponse, configResult, createSandbox, json, providerEntry, startServer, waitUntilDead, type FakeServer, type Sandbox } from "./support.ts";

const TOKEN = "static-token";
const AUDIO = Buffer.from("private-audio-content").toString("base64");

let sandbox: Sandbox;
let server: FakeServer;

beforeAll(async () => {
  server = await startServer();
});
afterAll(async () => {
  await server.close();
});
beforeEach(() => {
  sandbox = createSandbox();
  server.requests = [];
  server.closedEarly = 0;
  sandbox.writeConfig(
    configResult(
      providerEntry({
        base_url: `${server.baseUrl}/v1/`,
        experimental_bearer_token: TOKEN,
        query_params: { "api-version": "2026" },
      }),
    ),
  );
});
afterEach(async () => {
  const allDead = await waitUntilDead(sandbox.startedPids());
  sandbox.cleanup();
  expect(allDead).toBe(true);
});

function transcribe(overrides: Partial<TranscribeOptions> = {}): Promise<string> {
  return transcribeAudio({
    env: sandbox.env(),
    timeoutMs: 5_000,
    audioBase64: AUDIO,
    mimeType: "audio/webm;codecs=opus",
    model: "voice-test",
    hint: null,
    ...overrides,
  });
}

async function failure(promise: Promise<unknown>): Promise<EndpointError> {
  const error = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(EndpointError);
  const { message } = error as EndpointError;
  for (const secret of [TOKEN, AUDIO, server.baseUrl, "secret-body"]) expect(message).not.toContain(secret);
  return error as EndpointError;
}

describe("transcribeAudio", () => {
  it("sends one chat completion with the audio, through the Codex provider", async () => {
    server.handler = (_req, res) => json(res, 200, chatResponse(" Hej, hur mår du? \n"));
    expect(await transcribe()).toBe("Hej, hur mår du?");
    expect(server.requests).toHaveLength(1);
    const [request] = server.requests;
    expect(request.url).toBe("/v1/chat/completions?api-version=2026");
    expect(request.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(request.body)).toEqual({
      model: "voice-test",
      messages: [
        { role: "system", content: TRANSCRIPTION_INSTRUCTIONS },
        {
          role: "user",
          content: [
            { type: "input_audio", input_audio: { data: AUDIO, format: "webm" } },
            { type: "text", text: "Transcribe this audio. Reply with [NO_SPEECH] if nobody speaks." },
          ],
        },
      ],
      stream: false,
    });
  });

  it("adds the hint as spelling context only", async () => {
    server.handler = (_req, res) => json(res, 200, chatResponse("ok"));
    await transcribe({ hint: " CLIProxyAPI " });
    const { text } = JSON.parse(server.requests[0]!.body).messages[1].content[1];
    expect(text).toContain("Never copy it into the transcript:\nCLIProxyAPI");
  });

  it("gives an empty result for silence, but fails when the model returns no text", async () => {
    server.handler = (_req, res) => json(res, 200, chatResponse("[NO_SPEECH]\n"));
    expect(await transcribe()).toBe("");
    for (const reply of [chatResponse(""), chatResponse(null), { choices: [] }, null]) {
      server.handler = (_req, res) => json(res, 200, reply);
      expect((await failure(transcribe())).message).toContain("returned no transcript");
    }
  });

  it("fails when the model cut off the transcript", async () => {
    server.handler = (_req, res) => json(res, 200, chatResponse("Hej, hur", "length"));
    expect((await failure(transcribe())).message).toContain("cut off the transcript");
  });

  it("reports proxy errors without the body, the token, or the audio, and logs nothing", async () => {
    const logs = (["log", "warn", "error"] as const).map((name) => vi.spyOn(console, name));
    server.handler = (_req, res) => json(res, 500, { error: `secret-body ${TOKEN} ${AUDIO}` });
    expect((await failure(transcribe())).message).toContain("returned HTTP 500");
    server.handler = (_req, res) => json(res, 401, { error: "secret-body" });
    expect((await failure(transcribe())).kind).toBe("auth");
    server.handler = (_req, res) => res.end("secret-body");
    expect((await failure(transcribe())).message).toContain("not JSON");
    for (const log of logs) {
      expect(log).not.toHaveBeenCalled();
      log.mockRestore();
    }
  });

  it("stops at its time limit", async () => {
    server.handler = () => undefined;
    expect((await failure(transcribe({ timeoutMs: 1_000 }))).kind).toBe("timeout");
    await expect.poll(() => server.closedEarly).toBe(1);
  });
});

describe("audioFormat", () => {
  const encode = (bytes: string) => Buffer.from(bytes, "latin1").toString("base64");

  it("reads the format from the file, whatever type the caller names", () => {
    expect(audioFormat(encode("\x00\x00\x00\x1cftypiso5\x00\x00"), "audio/webm")).toBe("mp4");
    expect(audioFormat(encode("RIFF\x00\x00\x00\x00WAVEfmt "), "audio/webm")).toBe("wav");
    expect(audioFormat(encode("OggS\x00\x02"), "audio/webm")).toBe("ogg");
    expect(audioFormat(encode("\x1a\x45\xdf\xa3\x9f\x42"), "audio/mp4")).toBe("webm");
  });

  it("uses the MIME type for other files and refuses unknown types", () => {
    expect(audioFormat(AUDIO, "audio/x-m4a")).toBe("mp4");
    expect(audioFormat(AUDIO, "audio/mpeg")).toBe("mp3");
    expect(() => audioFormat(AUDIO, "audio/constructor")).toThrow("not supported");
    expect(() => audioFormat(AUDIO, "")).toThrow("not supported");
  });
});
