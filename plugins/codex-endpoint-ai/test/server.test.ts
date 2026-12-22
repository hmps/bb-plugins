import type { PluginAiServiceDeclaration } from "@get-bb/plugin-sdk";
import { createFakePluginHost, type ExperimentalFakeHostRpcCall } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hostContract } from "../contract.ts";
import hostEntry from "../host.ts";
import { buildInstructions } from "../lib/responses.ts";
import { MAX_AUDIO_BYTES } from "../lib/transcription.ts";
import plugin, { COMMIT_SERVICE_ID, DEFAULT_MODEL, DEFAULT_VOICE_MODEL, TITLE_SERVICE_ID, VOICE_SERVICE_ID } from "../server.ts";
import { chatResponse, configResult, createSandbox, json, messageResponse, providerEntry, startServer, type FakeServer, type Sandbox, waitUntilDead } from "./support.ts";

// The server registers two text services and one voice service. bb's complete() does not name its task,
// so the only routing is the service the user picked for each task. These
// tests call both registered complete callbacks through the fake plugin host,
// forward its host RPC into the real host entry, and read the Responses
// request that reaches the fake endpoint.

const PRIMARY_HOST = "host-primary";
const TITLE_PROMPT = "Write a short title for this thread.\n\nUser: fix the login bug";
const COMMIT_PROMPT = "Write a commit message for this diff.\n\ndiff --git a/x b/x";

let sandbox: Sandbox;
let server: FakeServer;
let savedEnv: NodeJS.ProcessEnv;
let hostHarness: ReturnType<typeof experimental_createHostEntryHarness>;

beforeAll(async () => {
  server = await startServer();
});
afterAll(async () => {
  await server.close();
});
beforeEach(() => {
  sandbox = createSandbox();
  savedEnv = process.env;
  process.env = { ...sandbox.env() };
  sandbox.writeConfig(
    configResult(providerEntry({ base_url: `${server.baseUrl}/v1`, experimental_bearer_token: "static-token" })),
  );
  server.handler = (_req, res) => json(res, 200, messageResponse("Fix login bug"));
  hostHarness = experimental_createHostEntryHarness(hostEntry);
});
afterEach(async () => {
  await hostHarness.experimental_dispose();
  const allDead = await waitUntilDead(sandbox.startedPids());
  process.env = savedEnv;
  sandbox.cleanup();
  expect(allDead).toBe(true);
});

function loadPlugin(settings: Record<string, string> = {}) {
  const hostCalls: ExperimentalFakeHostRpcCall[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "codex-endpoint-ai",
    settings,
    sdk: { system: { config: async () => ({ primaryHostId: PRIMARY_HOST }) } } as never,
    experimental_callHostRpc: (call) => {
      hostCalls.push(call);
      return hostHarness.experimental_call(call.method as "complete", call.input as never);
    },
  });
  plugin(bb);
  const [title, commit, voice] = harness.registrations.aiServiceRegistrations;
  return { harness, hostCalls, title: title!, commit: commit!, voice: voice! };
}

/** The Responses body that one complete() call sent to the endpoint. */
async function completeThrough(service: PluginAiServiceDeclaration, prompt: string) {
  const before = server.requests.length;
  const text = await service.complete!(prompt, { signal: new AbortController().signal } as never);
  expect(server.requests.length).toBe(before + 1);
  return { text, body: JSON.parse(server.requests.at(-1)!.body) };
}

describe("server registration and routing", () => {
  it("accepts surrounding model spaces without transforming the saved setting", async () => {
    const { title, harness } = loadPlugin();
    await harness.behavior.setSettings({ model: " gpt-6-luna " });
    expect((await completeThrough(title, TITLE_PROMPT)).body.model).toBe("gpt-6-luna");
    await expect(harness.behavior.setSettings({ model: "   " })).rejects.toThrow("Enter a model id");
  });

  it("registers a titles service and a commits service with their own instructions settings", () => {
    const { harness } = loadPlugin();
    const services = harness.registrations.aiServiceRegistrations;
    expect(services.map((service) => [service.id, service.displayName])).toEqual([
      [TITLE_SERVICE_ID, "Codex titles"],
      [COMMIT_SERVICE_ID, "Codex commits"],
      [VOICE_SERVICE_ID, "Codex voice"],
    ]);
    expect(services[2]!.complete).toBeUndefined();
    expect(typeof services[2]!.transcribe).toBe("function");
    for (const service of services.slice(0, 2)) {
      expect(typeof service.complete).toBe("function");
      expect(service.transcribe).toBeUndefined();
    }
    // No shared setting is left that the services would accept and ignore.
    const descriptors = harness.registrations.settingsDescriptors;
    expect(Object.keys(descriptors).sort()).toEqual(
      ["commitInstructions", "model", "reasoningEffort", "titleInstructions", "voiceModel"].sort(),
    );
    expect(descriptors.titleInstructions).toMatchObject({ label: "Title instructions", default: "", experimental_multiline: true });
    expect(descriptors.commitInstructions).toMatchObject({ label: "Commit instructions", default: "", experimental_multiline: true });
  });

  it("sends only the title instructions for titles and only the commit instructions for commits", async () => {
    const { title, commit, hostCalls } = loadPlugin({
      titleInstructions: "Write titles in Swedish.\nUse at most 6 words.",
      commitInstructions: "Use Conventional Commits.",
    });

    const titleResult = await completeThrough(title, TITLE_PROMPT);
    expect(titleResult.text).toBe("Fix login bug");
    const commitResult = await completeThrough(commit, COMMIT_PROMPT);

    // Each service reaches the primary machine with its own instructions only.
    expect(hostCalls.map((call) => [call.method, call.hostId])).toEqual([
      ["complete", PRIMARY_HOST],
      ["complete", PRIMARY_HOST],
    ]);
    expect(hostCalls[0]!.input).toMatchObject({
      prompt: TITLE_PROMPT,
      model: DEFAULT_MODEL,
      reasoningEffort: "low",
      customInstructions: "Write titles in Swedish.\nUse at most 6 words.",
    });
    expect(hostCalls[1]!.input).toMatchObject({
      prompt: COMMIT_PROMPT,
      model: DEFAULT_MODEL,
      reasoningEffort: "low",
      customInstructions: "Use Conventional Commits.",
    });

    // The endpoint gets bb's prompt unchanged in input and the task's own
    // instructions, never the other task's.
    expect(titleResult.body.input).toEqual([{ role: "user", content: [{ type: "input_text", text: TITLE_PROMPT }] }]);
    expect(titleResult.body.instructions).toBe(buildInstructions("Write titles in Swedish.\nUse at most 6 words."));
    expect(titleResult.body.instructions).not.toContain("Conventional Commits");
    expect(commitResult.body.input).toEqual([{ role: "user", content: [{ type: "input_text", text: COMMIT_PROMPT }] }]);
    expect(commitResult.body.instructions).toBe(buildInstructions("Use Conventional Commits."));
    expect(commitResult.body.instructions).not.toContain("Swedish");
  });

  it("keeps one task's request the same when the other task's instructions change", async () => {
    const { title, commit, harness } = loadPlugin({ titleInstructions: "Write in English." });
    const titleBefore = (await completeThrough(title, TITLE_PROMPT)).body;
    const commitBefore = (await completeThrough(commit, COMMIT_PROMPT)).body;

    await harness.behavior.setSettings({ commitInstructions: "Use Conventional Commits." });
    expect((await completeThrough(title, TITLE_PROMPT)).body).toEqual(titleBefore);
    const commitAfter = (await completeThrough(commit, COMMIT_PROMPT)).body;
    expect(commitAfter.instructions).toBe(buildInstructions("Use Conventional Commits."));

    await harness.behavior.setSettings({ titleInstructions: "Write in Swedish." });
    expect((await completeThrough(commit, COMMIT_PROMPT)).body).toEqual(commitAfter);
    expect((await completeThrough(title, TITLE_PROMPT)).body.instructions).toBe(buildInstructions("Write in Swedish."));
    expect(commitBefore.instructions).toBe(buildInstructions(""));
  });

  it("sends the default request for both tasks when both instructions are empty", async () => {
    const { title, commit, hostCalls } = loadPlugin();
    const titleBody = (await completeThrough(title, TITLE_PROMPT)).body;
    const commitBody = (await completeThrough(commit, COMMIT_PROMPT)).body;
    expect(hostCalls.map((call) => (call.input as { customInstructions: string }).customInstructions)).toEqual(["", ""]);
    for (const [body, prompt] of [[titleBody, TITLE_PROMPT], [commitBody, COMMIT_PROMPT]] as const) {
      expect(body.instructions).toBe(buildInstructions(""));
      expect(body.input).toEqual([{ role: "user", content: [{ type: "input_text", text: prompt }] }]);
      expect(body).toMatchObject({ model: DEFAULT_MODEL, reasoning: { effort: "low" }, stream: false, store: false });
    }
  });

  it("passes a host failure message through both services", async () => {
    const { title, commit } = loadPlugin();
    sandbox.writeConfig(configResult(null, "openai"));
    for (const service of [title, commit]) {
      await expect(service.complete!(TITLE_PROMPT, { signal: new AbortController().signal } as never)).rejects.toThrow(
        "built-in Codex service",
      );
      expect(await service.status!()).toMatchObject({ ready: false, message: expect.stringContaining("built-in Codex service") });
    }
  });
});

describe("voice service", () => {
  const signal = () => new AbortController().signal;

  it("sends the recording to the primary machine with its own model and time limit", async () => {
    const { voice, hostCalls, harness } = loadPlugin();
    server.handler = (_req, res) => json(res, 200, chatResponse("Hej där"));
    const audio = new File(["voice-bytes"], "recording.mp4", { type: "audio/mp4" });
    expect(await voice.transcribe!(audio, { signal: signal(), hint: "Radar" })).toBe("Hej där");
    expect(hostCalls[0]).toMatchObject({
      method: "transcribe",
      hostId: PRIMARY_HOST,
      input: { model: DEFAULT_VOICE_MODEL, mimeType: "audio/mp4", hint: "Radar" },
    });
    expect((hostCalls[0]!.input as { timeoutMs: number }).timeoutMs).toBeGreaterThan(60_000);
    expect((hostCalls[0]!.input as { timeoutMs: number }).timeoutMs).toBeLessThan(65_000);
    expect(JSON.parse(server.requests.at(-1)!.body).model).toBe(DEFAULT_VOICE_MODEL);

    await harness.behavior.setSettings({ voiceModel: "other-voice" });
    await voice.transcribe!(audio, { signal: signal(), hint: null });
    expect(JSON.parse(server.requests.at(-1)!.body).model).toBe("other-voice");
  });

  it("keeps the 6 second limit for titles and commits", async () => {
    const { title, hostCalls } = loadPlugin();
    await completeThrough(title, TITLE_PROMPT);
    expect((hostCalls[0]!.input as { timeoutMs: number }).timeoutMs).toBeLessThanOrEqual(5_500);
  });

  it("refuses a recording that is too large without a host call, and accepts one at the limit", async () => {
    const { voice, hostCalls } = loadPlugin();
    const large = new File([new Uint8Array(MAX_AUDIO_BYTES + 1)], "recording.webm", { type: "audio/webm" });
    await expect(voice.transcribe!(large, { signal: signal(), hint: null })).rejects.toThrow("over 20 MB");
    expect(hostCalls).toHaveLength(0);

    // The SDK host fake stops at 8 MB; bb itself allows 32 MB. So check the
    // largest recording against the contract and bb's limit.
    const audioBase64 = Buffer.alloc(MAX_AUDIO_BYTES).toString("base64");
    const input = { audioBase64, mimeType: "audio/webm", model: "m", hint: null, timeoutMs: 64_500 };
    expect(hostContract.transcribe.input.safeParse(input).success).toBe(true);
    expect(JSON.stringify(input).length).toBeLessThan(32 * 1024 * 1024);
  });

  it("passes a proxy failure on as a safe message", async () => {
    const { voice } = loadPlugin();
    server.handler = (_req, res) => json(res, 503, { error: "secret-body" });
    const audio = new File(["voice-bytes"], "recording.webm", { type: "audio/webm" });
    await expect(voice.transcribe!(audio, { signal: signal(), hint: null })).rejects.toThrow(
      'Codex model provider "corp" returned HTTP 503.',
    );
  });
});
