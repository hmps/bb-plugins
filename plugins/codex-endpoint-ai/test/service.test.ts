import { realpathSync } from "node:fs";
import os from "node:os";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EndpointError } from "../lib/errors.ts";
import { checkStatus, completeText, type CompleteOptions } from "../lib/service.ts";
import {
  configResult,
  createSandbox,
  json,
  LOCAL_API_KEY,
  LOCAL_CHATGPT_TOKEN,
  messageResponse,
  providerEntry,
  startServer,
  waitUntilDead,
  type FakeServer,
  type Sandbox,
} from "./support.ts";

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
  server.handler = (_req, res) => json(res, 200, messageResponse("Fix login bug"));
});
afterEach(async () => {
  // No process that a fake started may outlive its test, also on success.
  const pids = sandbox.startedPids();
  const allDead = await waitUntilDead(pids);
  sandbox.cleanup();
  expect(allDead).toBe(true);
});

interface CodexRecord {
  pid: number;
  grandchildPid: number;
  argv: string[];
  cwd: string;
  codexHome: string | null;
}
interface HelperRecord {
  argv: string[];
  cwd: string;
  pid: number;
  grandchildPid: number | null;
}

function helperAuth(mode: string, value = "", extra: Record<string, unknown> = {}) {
  return {
    command: "fake-helper",
    args: [mode, sandbox.helperRecord, value],
    timeout_ms: 5_000,
    refresh_interval_ms: 300_000,
    cwd: sandbox.helperCwd,
    ...extra,
  };
}

function useProvider(overrides: Record<string, unknown>, modelProvider: string | null = "corp"): void {
  sandbox.writeConfig(
    configResult(providerEntry({ base_url: `${server.baseUrl}/v1`, ...overrides }), modelProvider),
  );
}

function complete(overrides: Partial<CompleteOptions> = {}): Promise<string> {
  return completeText({
    env: sandbox.env(),
    timeoutMs: 5_000,
    prompt: "Write a title for: the login page loops",
    model: "gpt-test",
    reasoningEffort: "low",
    ...overrides,
  });
}

async function failure(promise: Promise<unknown>): Promise<EndpointError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(EndpointError);
    return error as EndpointError;
  }
  throw new Error("expected the call to fail");
}

/** Error text must not leak credentials, the endpoint, or helper details. */
function expectSafe(message: string, secrets: readonly string[] = []): void {
  for (const secret of [LOCAL_CHATGPT_TOKEN, LOCAL_API_KEY, server.baseUrl, "fake-helper", ...secrets]) {
    expect(message).not.toContain(secret);
  }
}

describe("completeText", () => {
  it("answers through Codex's custom provider with the helper token, ignoring the local ChatGPT login", async () => {
    useProvider({
      auth: helperAuth("token", "helper-token-1"),
      query_params: { "api-version": "2026" },
      http_headers: { "X-Static": "static-value" },
      env_http_headers: { "X-From-Env": "FAKE_HEADER_ENV", "X-Unset": "FAKE_UNSET_ENV" },
    });

    const text = await complete({ env: sandbox.env({ FAKE_HEADER_ENV: "env-value" }) });

    expect(text).toBe("Fix login bug");
    expect(server.requests).toHaveLength(1);
    const [request] = server.requests;
    expect(request.url).toBe("/v1/responses?api-version=2026");
    expect(request.headers.authorization).toBe("Bearer helper-token-1");
    expect(request.headers["x-static"]).toBe("static-value");
    expect(request.headers["x-from-env"]).toBe("env-value");
    expect(request.headers["x-unset"]).toBeUndefined();
    expect(JSON.stringify(request)).not.toContain(LOCAL_CHATGPT_TOKEN);
    expect(JSON.stringify(request)).not.toContain(LOCAL_API_KEY);
    const body = JSON.parse(request.body);
    expect(body).toMatchObject({ model: "gpt-test", stream: false, store: false, reasoning: { effort: "low" } });
    expect(body.input[0].content[0].text).toBe("Write a title for: the login page loops");
    expect(body.tools).toBeUndefined();

    // The helper got its exact argv and cwd.
    const helper = sandbox.readRecord<HelperRecord>(sandbox.helperRecord);
    expect(helper?.argv).toEqual(["token", sandbox.helperRecord, "helper-token-1"]);
    expect(helper?.cwd).toBe(realpathSync(sandbox.helperCwd));

    // Codex ran as `codex app-server` from a neutral cwd with CODEX_HOME kept,
    // and nothing it started outlives the request.
    const codex = sandbox.readRecord<CodexRecord>(sandbox.codexRecord);
    expect(codex?.argv).toEqual(["app-server"]);
    expect(codex?.cwd).toBe(realpathSync(os.homedir()));
    expect(codex?.codexHome).toBe(sandbox.codexHome);
    expect(await waitUntilDead([codex!.pid, codex!.grandchildPid])).toBe(true);
  });

  it("uses env_key, a static bearer token, or no auth as Codex normalizes them", async () => {
    useProvider({ env_key: "CORP_API_KEY" });
    await complete({ env: sandbox.env({ CORP_API_KEY: "env-key-token" }) });
    expect(server.requests.at(-1)?.headers.authorization).toBe("Bearer env-key-token");

    useProvider({ experimental_bearer_token: "static-token" });
    await complete();
    expect(server.requests.at(-1)?.headers.authorization).toBe("Bearer static-token");

    useProvider({});
    await complete();
    expect(server.requests.at(-1)?.headers.authorization).toBeUndefined();

    await complete({ reasoningEffort: "default" });
    expect(JSON.parse(server.requests.at(-1)!.body).reasoning).toBeUndefined();
  });

  it("adds custom instructions beside bb's prompt and keeps the default when they are empty", async () => {
    useProvider({ experimental_bearer_token: "static-token" });
    const prompt = "Write a short git commit message for this diff. Reply with the message only.\n\n+fix";

    await complete({ prompt, customInstructions: "  Write in Swedish.\nUse at most 6 words.  " });
    const custom = JSON.parse(server.requests.at(-1)!.body);
    expect(custom.input).toEqual([{ role: "user", content: [{ type: "input_text", text: prompt }] }]);
    expect(custom.instructions).toContain("Reply with plain text only.");
    expect(custom.instructions).toContain("do not conflict with the output format");
    expect(custom.instructions.endsWith("Write in Swedish.\nUse at most 6 words.")).toBe(true);

    await complete({ prompt, customInstructions: " \n " });
    const empty = JSON.parse(server.requests.at(-1)!.body);
    await complete({ prompt });
    const omitted = JSON.parse(server.requests.at(-1)!.body);
    expect(empty).toEqual(omitted);
    expect(omitted.instructions).toBe("Follow the user's request. Reply with plain text only.");
    expect(omitted.input[0].content[0].text).toBe(prompt);
  });

  it("fails without a request when the env_key variable is missing", async () => {
    useProvider({ env_key: "CORP_API_KEY" });
    const error = await failure(complete());
    expect(error.kind).toBe("not_ready");
    expect(error.message).toContain("CORP_API_KEY");
    expect(server.requests).toHaveLength(0);
  });

  it.each([
    ["the built-in openai provider", configResult(null, "openai"), "built-in Codex service"],
    ["no model_provider (Codex default)", configResult(null, null), "built-in Codex service"],
    ["a provider missing from model_providers", configResult(null, "ollama"), "not a custom provider"],
    ["requires_openai_auth", configResult(providerEntry({ base_url: "http://x/v1", requires_openai_auth: true })), "ChatGPT"],
    ["a chat wire_api", configResult(providerEntry({ base_url: "http://x/v1", wire_api: "chat" })), "wire_api"],
    ["an aws provider", configResult(providerEntry({ base_url: "http://x/v1", aws: { profile: "p" } })), "cloud auth"],
    ["no base_url", configResult(providerEntry({})), "no base_url"],
  ])("refuses %s without a request or a login fallback", async (_name, result, expected) => {
    sandbox.writeConfig(result);
    const error = await failure(complete());
    expect(error.kind).toBe("not_ready");
    expect(error.message).toContain(expected);
    expect(server.requests).toHaveLength(0);
  });

  it.each([
    ["an unexpected config/read result", { FAKE_CODEX_MODE: "malformed" }, "unexpected config/read result"],
    ["a config/read error", { FAKE_CODEX_MODE: "rpc-error" }, "rejected config/read"],
    ["an app-server that exits", { FAKE_CODEX_MODE: "exit" }, "exited early"],
  ])("fails clearly on %s", async (_name, env, expected) => {
    useProvider({ experimental_bearer_token: "static-token" });
    const error = await failure(complete({ env: sandbox.env(env) }));
    expect(error.message).toContain(expected);
    expect(server.requests).toHaveLength(0);
  });

  it("fails clearly when Codex is not installed", async () => {
    useProvider({});
    const error = await failure(complete({ codexCommand: "codex-not-installed-xyz" }));
    expect(error.message).toContain("Codex CLI was not found");
  });

  it.each([
    ["non-JSON", (res: Parameters<FakeServer["handler"]>[1]) => res.end("<html>oops</html>"), "not JSON"],
    ["no message output", (res: Parameters<FakeServer["handler"]>[1]) => json(res, 200, { output: [{ type: "reasoning" }] }), "no output text"],
    ["HTTP 500", (res: Parameters<FakeServer["handler"]>[1]) => json(res, 500, { error: { message: "secret-body" } }), "HTTP 500"],
  ])("fails clearly on a %s reply without echoing it", async (_name, reply, expected) => {
    useProvider({ experimental_bearer_token: "static-token" });
    server.handler = (_req, res) => reply(res);
    const error = await failure(complete());
    expect(error.kind).toBe("request");
    expect(error.message).toContain(expected);
    expectSafe(error.message, ["static-token", "secret-body", "oops"]);
  });

  it("reports rejected credentials without the token", async () => {
    useProvider({ auth: helperAuth("token", "helper-token-2") });
    server.handler = (_req, res) => json(res, 401, { error: { message: "bad token helper-token-2" } });
    const error = await failure(complete());
    expect(error.kind).toBe("auth");
    expect(error.message).toContain("HTTP 401");
    expectSafe(error.message, ["helper-token-2"]);
  });

  it("does not follow a redirect with the credentials", async () => {
    const other = await startServer();
    try {
      useProvider({ auth: helperAuth("token", "helper-token-3") });
      server.handler = (_req, res) => {
        res.writeHead(307, { location: `${other.baseUrl}/v1/responses` });
        res.end();
      };
      const error = await failure(complete());
      expect(error.message).toContain("redirects are not followed");
      expect(other.requests).toHaveLength(0);
      expectSafe(error.message, ["helper-token-3", other.baseUrl]);
    } finally {
      await other.close();
    }
  });

  it("reports a failing helper without its command, args, or output", async () => {
    useProvider({ auth: helperAuth("fail", "helper-secret-arg") });
    const error = await failure(complete());
    expect(error.kind).toBe("auth");
    expect(error.message).toContain("exited with code 2");
    expectSafe(error.message, ["helper-secret-arg", "secret-stderr", sandbox.helperRecord]);
    expect(server.requests).toHaveLength(0);
  });

  it("bounds helper output and the HTTP response", async () => {
    useProvider({ auth: helperAuth("flood") });
    const flood = await failure(complete());
    expect(flood.message).toContain("printed too much output");
    expect(server.requests).toHaveLength(0);

    useProvider({ experimental_bearer_token: "static-token" });
    server.handler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(`{"pad":"${"x".repeat(2 * 1024 * 1024)}"}`);
    };
    const large = await failure(complete());
    expect(large.message).toContain("too large");
  });

  it("reads the text from an event-stream reply", async () => {
    useProvider({ experimental_bearer_token: "static-token" });
    server.handler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "Fix " })}\n\n`);
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "login" })}\n\n`);
      res.end(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: messageResponse("Fix login") })}\n\n`);
    };
    expect(await complete()).toBe("Fix login");
  });

  it("stops at once on cancellation and kills the app-server tree", async () => {
    useProvider({});
    const controller = new AbortController();
    const pending = failure(complete({ env: sandbox.env({ FAKE_CODEX_MODE: "hang" }), signal: controller.signal }));
    // Abort once Codex runs: a loaded machine can need more than a fixed delay.
    await expect.poll(() => sandbox.readRecord<CodexRecord>(sandbox.codexRecord)?.grandchildPid, { timeout: 4_500 }).toBeTruthy();
    const started = performance.now();
    controller.abort();
    const error = await pending;
    expect(error.kind).toBe("cancelled");
    expect(performance.now() - started).toBeLessThan(1_500);
    const codex = sandbox.readRecord<CodexRecord>(sandbox.codexRecord);
    expect(await waitUntilDead([codex!.pid, codex!.grandchildPid])).toBe(true);
  });

  it("times out inside the budget and kills a hanging helper tree", async () => {
    useProvider({ auth: helperAuth("hang", "", { timeout_ms: 60_000 }) });
    const started = performance.now();
    const error = await failure(complete({ timeoutMs: 1_000 }));
    expect(error.kind).toBe("timeout");
    expect(performance.now() - started).toBeLessThan(1_800);
    const helper = sandbox.readRecord<HelperRecord>(sandbox.helperRecord);
    expect(await waitUntilDead([helper!.pid, helper!.grandchildPid!])).toBe(true);
    expect(server.requests).toHaveLength(0);
  });

  it("honors the helper's own timeout_ms", async () => {
    useProvider({ auth: helperAuth("hang", "", { timeout_ms: 300 }) });
    const error = await failure(complete());
    expect(error.kind).toBe("auth");
    expect(error.message).toContain("timed out after 300ms");
    const helper = sandbox.readRecord<HelperRecord>(sandbox.helperRecord);
    expect(await waitUntilDead([helper!.pid, helper!.grandchildPid!])).toBe(true);
  });

  it("aborts a hanging HTTP request at the deadline", async () => {
    useProvider({ experimental_bearer_token: "static-token" });
    server.handler = () => undefined;
    const started = performance.now();
    const error = await failure(complete({ timeoutMs: 1_000 }));
    expect(error.kind).toBe("timeout");
    expect(performance.now() - started).toBeLessThan(1_800);
    await expect.poll(() => server.closedEarly).toBe(1);
  });
});

describe("checkStatus", () => {
  const status = (env?: Record<string, string>, codexCommand?: string) =>
    checkStatus({ env: sandbox.env(env), timeoutMs: 3_000, codexCommand });

  it("is ready for a supported provider without running its helper", async () => {
    useProvider({ auth: helperAuth("token", "never-run") });
    expect(await status()).toEqual({ ready: true });
    expect(sandbox.readRecord(sandbox.helperRecord)).toBeNull();
    expect(server.requests).toHaveLength(0);
  });

  it("is not ready, with a reason, for a missing helper, env key, Codex, or the built-in provider", async () => {
    useProvider({ auth: { ...helperAuth("token"), command: "helper-not-installed-xyz" } });
    expect(await status()).toEqual({ ready: false, message: expect.stringContaining("not found on PATH") });

    useProvider({ env_key: "CORP_API_KEY" });
    expect(await status()).toEqual({ ready: false, message: expect.stringContaining("CORP_API_KEY") });
    expect(await status({ CORP_API_KEY: "set" })).toEqual({ ready: true });

    expect(await status({}, "codex-not-installed-xyz")).toEqual({
      ready: false,
      message: expect.stringContaining("Codex CLI was not found"),
    });

    sandbox.writeConfig(configResult(null, "openai"));
    expect(await status()).toEqual({ ready: false, message: expect.stringContaining("built-in Codex service") });
  });
});
