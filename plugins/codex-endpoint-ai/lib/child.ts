import { spawn, type ChildProcess } from "node:child_process";
import type { Deadline } from "./deadline.ts";

const IS_WINDOWS = process.platform === "win32";

/** Children this worker started and has not seen exit. Killed on dispose. */
const liveChildren = new Set<ChildProcess>();

export interface SpawnArgs {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin: "pipe" | "ignore";
}

/**
 * Starts a child without a shell. On POSIX the child leads its own process
 * group, so a kill also reaches what it started (the npm `codex` shim starts
 * the native binary, a helper script can start curl).
 */
export function spawnChild(args: SpawnArgs): ChildProcess {
  const child = spawn(args.command, [...args.args], {
    cwd: args.cwd,
    env: args.env,
    stdio: [args.stdin, "pipe", "pipe"],
    detached: !IS_WINDOWS,
    windowsHide: true,
    shell: false,
  });
  liveChildren.add(child);
  child.once("exit", () => liveChildren.delete(child));
  child.once("error", () => liveChildren.delete(child));
  // Never read or keep stderr: it can hold config or credential details.
  child.stderr?.resume();
  child.stdin?.on("error", () => undefined);
  return child;
}

/** SIGKILL the child and its process group. Safe to call more than once. */
export function killChildTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid !== undefined && !IS_WINDOWS) {
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch {
      // The group is gone or was never created; fall back to the child.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Already exited.
  }
}

export function killAllChildren(): void {
  for (const child of liveChildren) killChildTree(child);
  liveChildren.clear();
}

export interface SuperviseArgs<T> {
  child: ChildProcess;
  deadline: Deadline;
  /** Bound for this child, at most the deadline's remaining time. */
  timeoutMs: number;
  timeoutError: () => Error;
  spawnError: (error: Error) => Error;
  /** What to do with the child after success. Failure always kills. */
  onSuccess: "close-stdin-then-kill" | "leave";
  run: (settle: { resolve: (value: T) => void; reject: (error: Error) => void }) => void;
}

const SUCCESS_EXIT_GRACE_MS = 1_000;

/**
 * Runs one short-lived child under the request deadline. Cancellation,
 * timeout, and failure kill the child tree at once.
 */
export function superviseChild<T>(args: SuperviseArgs<T>): Promise<T> {
  const { child, deadline } = args;
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (outcome: { ok: true; value: T } | { ok: false; error: Error }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      deadline.signal.removeEventListener("abort", onAbort);
      if (!outcome.ok) {
        killChildTree(child);
      } else if (args.onSuccess === "close-stdin-then-kill") {
        child.stdin?.end();
        // The app-server exits on stdin EOF. Kill the group either way, so
        // nothing it started outlives the request.
        const grace = setTimeout(() => killChildTree(child), SUCCESS_EXIT_GRACE_MS);
        grace.unref();
        if (exited) {
          clearTimeout(grace);
          killChildTree(child);
        } else {
          child.once("exit", () => {
            clearTimeout(grace);
            killChildTree(child);
          });
        }
      }
      if (outcome.ok) resolve(outcome.value);
      else reject(outcome.error);
    };
    const fail = (error: Error): void => finish({ ok: false, error });
    const onAbort = (): void => fail(deadline.error());
    const timer = setTimeout(() => fail(args.timeoutError()), args.timeoutMs);
    if (deadline.signal.aborted) {
      fail(deadline.error());
      return;
    }
    deadline.signal.addEventListener("abort", onAbort, { once: true });
    child.once("error", (error) => fail(args.spawnError(error)));
    args.run({ resolve: (value) => finish({ ok: true, value }), reject: fail });
  });
}

export function errnoCode(error: unknown): string | null {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : null;
}
