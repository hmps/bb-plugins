import os from "node:os";
import { errnoCode, spawnChild, superviseChild } from "./child.ts";
import type { Deadline } from "./deadline.ts";
import { EndpointError } from "./errors.ts";

const INITIALIZE_ID = 1;
const CONFIG_READ_ID = 2;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const MAX_STDOUT_BYTES = 8 * 1024 * 1024;

function configError(reason: string): EndpointError {
  return new EndpointError(
    "not_ready",
    `Could not read the Codex config on the primary machine: ${reason}`,
  );
}

interface ReadCodexConfigArgs {
  env: NodeJS.ProcessEnv;
  deadline: Deadline;
  /** Defaults to `codex` on PATH. */
  command?: string;
}

/**
 * Asks `codex app-server` for its effective config with `config/read`. Codex
 * resolves CODEX_HOME, profiles, managed settings, and provider defaults
 * itself. This starts no thread or turn, so no AGENTS.md, tools, MCP servers,
 * or hooks load. The result can hold secrets: it is never logged or returned.
 */
export function readCodexConfig(args: ReadCodexConfigArgs): Promise<unknown> {
  const timeoutMs = args.deadline.remainingMs();
  const child = spawnChild({
    command: args.command ?? "codex",
    args: ["app-server"],
    // A neutral directory, never a thread's repository.
    cwd: os.homedir(),
    env: args.env,
    stdin: "pipe",
  });
  return superviseChild<unknown>({
    child,
    deadline: args.deadline,
    timeoutMs,
    timeoutError: () => args.deadline.error(),
    spawnError: (error) =>
      errnoCode(error) === "ENOENT"
        ? configError("the Codex CLI was not found. Install Codex or put `codex` on PATH.")
        : configError("the Codex CLI could not start."),
    onSuccess: "close-stdin-then-kill",
    run: ({ resolve, reject }) => {
      child.once("close", (code: number | null) =>
        reject(configError(`codex app-server exited early (code ${code ?? "none"}).`)),
      );
      let total = 0;
      let pending = "";
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        total += Buffer.byteLength(chunk);
        if (total > MAX_STDOUT_BYTES) {
          reject(configError("codex app-server sent too much output."));
          return;
        }
        pending += chunk;
        let newline = pending.indexOf("\n");
        while (newline !== -1) {
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          handleLine(line);
          newline = pending.indexOf("\n");
        }
        if (Buffer.byteLength(pending) > MAX_LINE_BYTES) {
          reject(configError("codex app-server sent an oversized reply."));
        }
      });
      const handleLine = (line: string): void => {
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          return;
        }
        if (typeof message !== "object" || message === null) return;
        const reply = message as { id?: unknown; method?: unknown; result?: unknown; error?: unknown };
        if (reply.method !== undefined || reply.id === undefined) return;
        const id = Number(reply.id);
        if (reply.error !== undefined && reply.error !== null) {
          reject(
            configError(
              `codex app-server rejected ${id === CONFIG_READ_ID ? "config/read" : "initialize"}. Update Codex and retry.`,
            ),
          );
        } else if (id === CONFIG_READ_ID) {
          resolve(reply.result);
        }
      };
      // Keep stdin open until the config/read reply: Codex drops queued
      // replies when stdin ends early.
      const send = (value: unknown): void => {
        child.stdin?.write(`${JSON.stringify(value)}\n`);
      };
      send({
        jsonrpc: "2.0",
        id: INITIALIZE_ID,
        method: "initialize",
        params: {
          clientInfo: {
            name: "bb-codex-endpoint-ai",
            title: "bb Codex endpoint AI",
            version: "0.1.0",
          },
        },
      });
      send({ jsonrpc: "2.0", id: CONFIG_READ_ID, method: "config/read", params: {} });
    },
  });
}
