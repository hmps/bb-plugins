import { readCodexConfig } from "./app-server.ts";
import { checkAuthAvailable, resolveToken } from "./credentials.ts";
import { createDeadline } from "./deadline.ts";
import { EndpointError, safeErrorMessage } from "./errors.ts";
import { resolveProvider } from "./provider.ts";
import { requestResponseText, type ReasoningEffort } from "./responses.ts";

export type ServiceStatus = { ready: true } | { ready: false; message: string };

export interface ServiceOptions {
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs: number;
  /** Defaults to `codex` on PATH. */
  codexCommand?: string;
}

/**
 * Ready when Codex selects a supported custom provider and its credentials
 * can be produced. Does not run the credential helper or read auth.json.
 */
export async function checkStatus(options: ServiceOptions): Promise<ServiceStatus> {
  const deadline = createDeadline(options.timeoutMs, options.signal);
  try {
    const config = await readCodexConfig({ env: options.env, deadline, command: options.codexCommand });
    const provider = resolveProvider(config, options.env);
    await checkAuthAvailable(provider, options.env);
    return { ready: true };
  } catch (error) {
    return { ready: false, message: safeErrorMessage(error) };
  } finally {
    deadline.dispose();
  }
}

export interface CompleteOptions extends ServiceOptions {
  prompt: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  /** Extra user preferences; empty keeps the default instructions. */
  customInstructions?: string;
}

/** Answers one prompt through the Codex-selected custom provider. */
export async function completeText(options: CompleteOptions): Promise<string> {
  const deadline = createDeadline(options.timeoutMs, options.signal);
  try {
    const config = await readCodexConfig({ env: options.env, deadline, command: options.codexCommand });
    const provider = resolveProvider(config, options.env);
    const token = await resolveToken(provider, options.env, deadline);
    return await requestResponseText({
      provider,
      token,
      model: options.model,
      reasoningEffort: options.reasoningEffort,
      customInstructions: options.customInstructions ?? "",
      prompt: options.prompt,
      deadline,
    });
  } catch (error) {
    if (deadline.signal.aborted && !(error instanceof EndpointError)) throw deadline.error();
    throw error instanceof EndpointError ? error : new EndpointError("request", safeErrorMessage(error));
  } finally {
    deadline.dispose();
  }
}
