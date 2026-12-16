import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { checkStatus, completeText } from "../lib/service.ts";
import { createSandbox, json, messageResponse, startServer, type FakeServer, waitUntilDead } from "./support.ts";

// Uses the installed Codex CLI with a throwaway CODEX_HOME, to prove the real
// config/read normalization and stdin handling. Skipped where Codex is absent.
function findCodex(): string | null {
  try {
    return execFileSync("which", ["codex"], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}
const codex = findCodex();

let server: FakeServer;
beforeAll(async () => {
  server = await startServer();
});
afterAll(async () => {
  await server.close();
});

it.skipIf(codex === null)("reads a custom provider from the real codex app-server", async () => {
  const sandbox = createSandbox();
  try {
    writeFileSync(
      path.join(sandbox.codexHome, "config.toml"),
      [
        'model_provider = "corp"',
        "[model_providers.corp]",
        'name = "Corp"',
        `base_url = "${server.baseUrl}/v1"`,
        'wire_api = "responses"',
        'http_headers = { "X-Static" = "1" }',
        "[model_providers.corp.auth]",
        'command = "fake-helper"',
        `args = ["token", ${JSON.stringify(sandbox.helperRecord)}, "real-codex-token"]`,
        `cwd = ${JSON.stringify(sandbox.helperCwd)}`,
      ].join("\n"),
    );
    server.handler = (_req, res) => json(res, 200, messageResponse("Real config works"));
    const env = sandbox.env();
    expect(await checkStatus({ env, timeoutMs: 5_000, codexCommand: codex! })).toEqual({ ready: true });
    const text = await completeText({
      env,
      timeoutMs: 8_000,
      codexCommand: codex!,
      prompt: "Write a title",
      model: "gpt-test",
      reasoningEffort: "default",
    });
    expect(text).toBe("Real config works");
    expect(server.requests.at(-1)?.headers.authorization).toBe("Bearer real-codex-token");
    expect(server.requests.at(-1)?.headers["x-static"]).toBe("1");
    expect(await waitUntilDead(sandbox.startedPids())).toBe(true);
  } finally {
    sandbox.cleanup();
  }
});
