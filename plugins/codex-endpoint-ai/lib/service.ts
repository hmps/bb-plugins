import { readCodexConfig } from "./app-server.ts";
import { checkAuthAvailable, resolveToken } from "./credentials.ts";
import { createDeadline, type Deadline } from "./deadline.ts";
import { EndpointError, safeErrorMessage } from "./errors.ts";
import { resolveProvider, type EndpointProvider } from "./provider.ts";
import { requestResponseText, type ReasoningEffort } from "./responses.ts";
import { requestTranscript } from "./transcription.ts";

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

/** Runs one request with the provider and credential that Codex selects. */
async function withProvider(
  options: ServiceOptions,
  request: (provider: EndpointProvider, token: string | null, deadline: Deadline) => Promise<string>,
): Promise<string> {
  const deadline = createDeadline(options.timeoutMs, options.signal);
  try {
    const config = await readCodexConfig({ env: options.env, deadline, command: options.codexCommand });
    const provider = resolveProvider(config, options.env);
    const token = await resolveToken(provider, options.env, deadline);
    return await request(provider, token, deadline);
  } catch (error) {
    if (deadline.signal.aborted && !(error instanceof EndpointError)) throw deadline.error();
    throw error instanceof EndpointError ? error : new EndpointError("request", safeErrorMessage(error));
  } finally {
    deadline.dispose();
  }
}

/** Answers one prompt through the Codex-selected custom provider. */
export function completeText(options: CompleteOptions): Promise<string> {
  return withProvider(options, (provider, token, deadline) =>
    requestResponseText({
      provider,
      token,
      model: options.model,
      reasoningEffort: options.reasoningEffort,
      customInstructions: options.customInstructions ?? "",
      prompt: options.prompt,
      deadline,
    }),
  );
}

export interface TranscribeOptions extends ServiceOptions {
  audioBase64: string;
  mimeType: string;
  model: string;
  /** Context from bb, used only to spell names and terms. */
  hint: string | null;
}

/** Transcribes one recording. Audio without speech gives an empty string. */
export function transcribeAudio(options: TranscribeOptions): Promise<string> {
  return withProvider(options, (provider, token, deadline) =>
    requestTranscript({
      provider,
      token,
      model: options.model,
      audioBase64: options.audioBase64,
      mimeType: options.mimeType,
      hint: options.hint,
      deadline,
    }),
  );
}
