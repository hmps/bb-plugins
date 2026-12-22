import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURES = fileURLToPath(new URL("./fixtures/", import.meta.url));

/** Secrets that must never reach a request or an error message. */
export const LOCAL_CHATGPT_TOKEN = "chatgpt-local-token-must-not-be-used";
export const LOCAL_API_KEY = "sk-local-must-not-be-used";

function installExecutable(source: string, target: string): void {
  writeFileSync(target, `#!${process.execPath}\n${readFileSync(path.join(FIXTURES, source), "utf8")}`);
  chmodSync(target, 0o755);
}

export interface Sandbox {
  root: string;
  binDir: string;
  codexHome: string;
  helperCwd: string;
  codexRecord: string;
  helperRecord: string;
  configFile: string;
  /** Pids of every fake codex, helper, and grandchild this sandbox started. */
  startedPids(): number[];
  env(extra?: Record<string, string>): NodeJS.ProcessEnv;
  writeConfig(result: unknown): void;
  readRecord<T>(file: string): T | null;
  cleanup(): void;
}

export function createSandbox(): Sandbox {
  const root = mkdtempSync(path.join(os.tmpdir(), "codex-endpoint-ai-test-"));
  const binDir = path.join(root, "bin");
  const codexHome = path.join(root, "codex-home");
  const helperCwd = path.join(root, "helper-cwd");
  for (const dir of [binDir, codexHome, helperCwd]) mkdirSync(dir);
  installExecutable("fake-codex.mjs", path.join(binDir, "codex"));
  installExecutable("fake-helper.mjs", path.join(binDir, "fake-helper"));
  // An expired local ChatGPT login. The plugin must never read it.
  writeFileSync(
    path.join(codexHome, "auth.json"),
    JSON.stringify({
      OPENAI_API_KEY: LOCAL_API_KEY,
      tokens: { access_token: LOCAL_CHATGPT_TOKEN, refresh_token: "expired", id_token: "expired" },
      last_refresh: "2020-01-01T00:00:00Z",
    }),
  );
  const codexRecord = path.join(root, "codex-record.json");
  const helperRecord = path.join(root, "helper-record.json");
  const configFile = path.join(root, "config-read.json");
  const pidLog = path.join(root, "pids.log");
  return {
    root,
    binDir,
    codexHome,
    helperCwd,
    codexRecord,
    helperRecord,
    configFile,
    startedPids: () =>
      existsSync(pidLog)
        ? readFileSync(pidLog, "utf8").split("\n").filter(Boolean).map(Number)
        : [],
    env: (extra = {}) => ({
      PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
      HOME: os.homedir(),
      CODEX_HOME: codexHome,
      FAKE_CODEX_CONFIG: configFile,
      FAKE_CODEX_RECORD: codexRecord,
      FAKE_PID_LOG: pidLog,
      OPENAI_API_KEY: LOCAL_API_KEY,
      ...extra,
    }),
    writeConfig: (result) => writeFileSync(configFile, JSON.stringify(result)),
    readRecord: <T>(file: string) => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : null),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** A provider entry shaped like Codex 0.177's normalized config/read output. */
export function providerEntry(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    name: "Corp",
    base_url: null,
    model_catalog_url: null,
    usage_url: null,
    env_key: null,
    env_key_instructions: null,
    experimental_bearer_token: null,
    auth: null,
    gateway_oauth: null,
    aws: null,
    project_id: null,
    location: null,
    credential_file: null,
    wire_api: "responses",
    capabilities: null,
    query_params: null,
    http_headers: null,
    env_http_headers: null,
    request_max_retries: null,
    stream_max_retries: null,
    stream_idle_timeout_ms: null,
    websocket_connect_timeout_ms: null,
    requires_openai_auth: false,
    supports_websockets: false,
    supports_standalone_web_search: false,
    ...overrides,
  };
}

export function configResult(provider: Record<string, unknown> | null, modelProvider: string | null = "corp") {
  return {
    config: {
      model: "gpt-6-luna",
      model_provider: modelProvider,
      model_providers: provider === null ? {} : { corp: provider },
    },
    origins: {},
  };
}

export interface RecordedRequest {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface FakeServer {
  baseUrl: string;
  requests: RecordedRequest[];
  /** Set per test. Receives the request after its body is read. */
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void;
  closedEarly: number;
  close(): Promise<void>;
}

export async function startServer(): Promise<FakeServer> {
  const state: FakeServer = {
    baseUrl: "",
    requests: [],
    handler: (_req, res) => res.end(),
    closedEarly: 0,
    close: async () => undefined,
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      state.requests.push({ url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      res.on("close", () => {
        if (!res.writableFinished) state.closedEarly += 1;
      });
      state.handler(req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  state.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return state;
}

export function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export function messageResponse(text: string) {
  return {
    id: "resp_1",
    object: "response",
    status: "completed",
    output: [
      { type: "reasoning", id: "rs_1", summary: [] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] },
    ],
  };
}

export function chatResponse(content: unknown, finishReason = "stop") {
  return {
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finishReason }],
  };
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function waitUntilDead(pids: readonly number[], timeoutMs = 3_000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pids.every((pid) => !isAlive(pid))) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return pids.every((pid) => !isAlive(pid));
}
