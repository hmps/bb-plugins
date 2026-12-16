import { EndpointError } from "./errors.ts";

/**
 * One request budget. `signal` aborts when the caller cancels or when the
 * budget runs out; `error()` names which of the two happened.
 */
export interface Deadline {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  remainingMs(): number;
  error(): EndpointError;
  dispose(): void;
}

export function createDeadline(timeoutMs: number, parent?: AbortSignal): Deadline {
  const controller = new AbortController();
  const expiresAt = performance.now() + timeoutMs;
  let reason: "timeout" | "cancelled" | null = null;
  const abort = (why: "timeout" | "cancelled"): void => {
    if (reason !== null) return;
    reason = why;
    controller.abort();
  };
  const onParentAbort = (): void => abort("cancelled");
  const timer = setTimeout(() => abort("timeout"), timeoutMs);
  if (parent?.aborted) abort("cancelled");
  else parent?.addEventListener("abort", onParentAbort, { once: true });

  const error = (): EndpointError =>
    reason === "cancelled"
      ? new EndpointError("cancelled", "The Codex endpoint request was cancelled.")
      : new EndpointError(
          "timeout",
          `The Codex endpoint request timed out after ${timeoutMs}ms.`,
        );

  return {
    signal: controller.signal,
    timeoutMs,
    remainingMs() {
      const remaining = Math.floor(expiresAt - performance.now());
      if (controller.signal.aborted || remaining <= 0) {
        abort("timeout");
        throw error();
      }
      return remaining;
    },
    error,
    dispose() {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    },
  };
}
