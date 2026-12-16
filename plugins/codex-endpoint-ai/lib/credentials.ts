import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import path from "node:path";
import { spawnChild, superviseChild } from "./child.ts";
import type { Deadline } from "./deadline.ts";
import { EndpointError } from "./errors.ts";
import type { EndpointProvider, ProviderAuth } from "./provider.ts";

const HELPER_STDOUT_MAX_BYTES = 16 * 1024;

function helperError(providerId: string, reason: string): EndpointError {
  return new EndpointError(
    "auth",
    `The auth command of Codex model provider "${providerId}" ${reason}. Check the provider's auth settings in the Codex config on the primary machine.`,
  );
}

function envKeyMissing(providerId: string, envKey: string): EndpointError {
  return new EndpointError(
    "not_ready",
    `Codex model provider "${providerId}" reads its API key from ${envKey}, which is not set for bb on the primary machine.`,
  );
}

/**
 * Runs the provider's credential helper as Codex does: the exact argv and
 * cwd, no shell, and the trimmed stdout is the bearer token. Errors name only
 * the provider and the failure kind, never the command, args, or output.
 */
export function runAuthCommand(
  providerId: string,
  auth: Extract<ProviderAuth, { type: "command" }>,
  env: NodeJS.ProcessEnv,
  deadline: Deadline,
): Promise<string> {
  const remainingMs = deadline.remainingMs();
  const helperBound = auth.timeoutMs < remainingMs;
  const child = spawnChild({
    command: auth.command,
    args: auth.args,
    cwd: auth.cwd,
    env,
    stdin: "ignore",
  });
  return superviseChild<string>({
    child,
    deadline,
    timeoutMs: helperBound ? auth.timeoutMs : remainingMs,
    timeoutError: () =>
      helperBound ? helperError(providerId, `timed out after ${auth.timeoutMs}ms`) : deadline.error(),
    spawnError: () => helperError(providerId, "could not start"),
    onSuccess: "leave",
    run: ({ resolve, reject }) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      child.stdout?.on("data", (chunk: Buffer) => {
        bytes += chunk.byteLength;
        if (bytes > HELPER_STDOUT_MAX_BYTES) {
          reject(helperError(providerId, "printed too much output"));
          return;
        }
        chunks.push(chunk);
      });
      child.once("close", (code: number | null, signal: NodeJS.Signals | null) => {
        if (code !== 0) {
          reject(
            helperError(
              providerId,
              code === null ? `was stopped by ${signal ?? "a signal"}` : `exited with code ${code}`,
            ),
          );
          return;
        }
        const token = Buffer.concat(chunks).toString("utf8").trim();
        if (token.length === 0) {
          reject(helperError(providerId, "did not print a token"));
          return;
        }
        resolve(token);
      });
    },
  });
}

/** The bearer token for one request, or null for a provider without auth. */
export async function resolveToken(
  provider: EndpointProvider,
  env: NodeJS.ProcessEnv,
  deadline: Deadline,
): Promise<string | null> {
  const { auth } = provider;
  switch (auth.type) {
    case "command":
      return runAuthCommand(provider.id, auth, env, deadline);
    case "bearer":
      return auth.token;
    case "env": {
      const value = env[auth.envKey];
      if (value === undefined || value.length === 0) throw envKeyMissing(provider.id, auth.envKey);
      return value;
    }
    case "none":
      return null;
  }
}

async function isExecutableFile(file: string): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) return false;
    if (process.platform !== "win32") await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Finds a command the way spawn without a shell does, without running it. */
async function commandExists(command: string, cwd: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (command.includes("/") || command.includes("\\")) {
    return isExecutableFile(path.resolve(cwd, command));
  }
  const extensions =
    process.platform === "win32" ? ["", ...(env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";")] : [""];
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (dir.length === 0) continue;
    for (const extension of extensions) {
      if (await isExecutableFile(path.join(dir, command + extension))) return true;
    }
  }
  return false;
}

/**
 * Checks that the provider's credentials can be produced, without running
 * the helper and without reading any token store.
 */
export async function checkAuthAvailable(provider: EndpointProvider, env: NodeJS.ProcessEnv): Promise<void> {
  const { auth } = provider;
  if (auth.type === "env") {
    const value = env[auth.envKey];
    if (value === undefined || value.length === 0) throw envKeyMissing(provider.id, auth.envKey);
    return;
  }
  if (auth.type !== "command") return;
  let cwdOk = false;
  try {
    cwdOk = (await stat(auth.cwd)).isDirectory();
  } catch {
    cwdOk = false;
  }
  if (!cwdOk) throw helperError(provider.id, "has a working directory that does not exist");
  if (!(await commandExists(auth.command, auth.cwd, env))) {
    throw helperError(provider.id, "was not found on PATH for bb on the primary machine");
  }
}
