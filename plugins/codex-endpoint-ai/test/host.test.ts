import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import hostEntry from "../host.ts";
import { configResult, createSandbox, json, messageResponse, providerEntry, startServer, type FakeServer, type Sandbox, waitUntilDead } from "./support.ts";

// The host entry reads process.env, so this file swaps in the sandbox env.
let sandbox: Sandbox;
let server: FakeServer;
let savedEnv: NodeJS.ProcessEnv;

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
  server.handler = (_req, res) => json(res, 200, messageResponse("Fix login bug"));
});
afterEach(async () => {
  // No process that a fake started may outlive its test, also on success.
  const pids = sandbox.startedPids();
  const allDead = await waitUntilDead(pids);
  process.env = savedEnv;
  sandbox.cleanup();
  expect(allDead).toBe(true);
});

it("returns text or a safe failure through the host RPC boundary", async () => {
  const harness = experimental_createHostEntryHarness(hostEntry);
  try {
    sandbox.writeConfig(
      configResult(providerEntry({ base_url: `${server.baseUrl}/v1`, experimental_bearer_token: "static-token" })),
    );
    const input = {
      prompt: "Write a title",
      model: "gpt-test",
      reasoningEffort: "low" as const,
      customInstructions: "Use English.",
      timeoutMs: 5_000,
    };
    expect(await harness.experimental_call("complete", input)).toEqual({ ok: true, text: "Fix login bug" });
    expect(JSON.parse(server.requests.at(-1)!.body).instructions).toContain("Use English.");
    expect(await harness.experimental_call("status", { timeoutMs: 3_000 })).toEqual({ ready: true });

    sandbox.writeConfig(configResult(null, "openai"));
    const refused = await harness.experimental_call("complete", input);
    expect(refused).toEqual({ ok: false, message: expect.stringContaining("built-in Codex service") });
  } finally {
    await harness.experimental_dispose();
  }
});
