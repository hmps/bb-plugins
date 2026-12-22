import os from "node:os";
import { z } from "zod";
import { EndpointError } from "./errors.ts";

/** Codex's built-in provider id. It signs in with the local ChatGPT login. */
export const CODEX_BUILT_IN_PROVIDER = "openai";
const DEFAULT_HELPER_TIMEOUT_MS = 5_000;

export type ProviderAuth =
  | { type: "command"; command: string; args: string[]; cwd: string; timeoutMs: number }
  | { type: "bearer"; token: string }
  | { type: "env"; envKey: string }
  | { type: "none" };

export interface EndpointProvider {
  id: string;
  /** Contains configured query params. Never log or return it. */
  responsesUrl: string;
  /** Same rules as `responsesUrl`. Used only for voice. */
  chatCompletionsUrl: string;
  headers: Record<string, string>;
  auth: ProviderAuth;
}

const configReadResultSchema = z.object({
  config: z.object({
    model_provider: z.string().min(1).nullish(),
    model_providers: z.record(z.string(), z.unknown()).nullish(),
  }),
});

const stringMap = z.record(z.string(), z.string()).nullish();

const providerSchema = z.object({
  base_url: z.string().nullish(),
  wire_api: z.string().nullish(),
  env_key: z.string().nullish(),
  experimental_bearer_token: z.string().nullish(),
  auth: z
    .object({
      command: z.string().min(1),
      args: z.array(z.string()).nullish(),
      timeout_ms: z.number().int().positive().nullish(),
      cwd: z.string().nullish(),
    })
    .nullish(),
  requires_openai_auth: z.boolean().nullish(),
  query_params: stringMap,
  http_headers: stringMap,
  env_http_headers: stringMap,
  // Auth schemes this plugin does not implement. Any value rejects the provider.
  aws: z.unknown().optional(),
  gateway_oauth: z.unknown().optional(),
  credential_file: z.unknown().optional(),
  project_id: z.unknown().optional(),
  location: z.unknown().optional(),
});
type ProviderConfig = z.infer<typeof providerSchema>;

function present(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function unsupported(id: string, why: string): EndpointError {
  return new EndpointError(
    "not_ready",
    `Codex model provider "${id}" is not supported: ${why} This service supports custom Responses providers with a base_url and an auth command, env_key, bearer token, or no auth.`,
  );
}

function nonEmptyEnv(env: NodeJS.ProcessEnv, name: string): string | null {
  const value = env[name];
  return value === undefined || value.length === 0 ? null : value;
}

function endpointUrl(id: string, provider: ProviderConfig, path: string): string {
  if (!provider.base_url) throw unsupported(id, "it has no base_url.");
  let url: URL;
  try {
    url = new URL(`${provider.base_url.replace(/\/+$/u, "")}/${path}`);
  } catch {
    throw unsupported(id, "its base_url is not a valid URL.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw unsupported(id, "its base_url is not http or https.");
  }
  for (const [key, value] of Object.entries(provider.query_params ?? {})) {
    url.searchParams.set(key, value);
  }
  return url.href;
}

function providerHeaders(
  id: string,
  provider: ProviderConfig,
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  const headers: Record<string, string> = { ...provider.http_headers };
  // Like Codex: a header whose env variable is unset is left out.
  for (const [header, envName] of Object.entries(provider.env_http_headers ?? {})) {
    const value = nonEmptyEnv(env, envName);
    if (value !== null) headers[header] = value;
  }
  try {
    new Headers(headers);
  } catch {
    throw unsupported(id, "its http_headers or env_http_headers are not valid HTTP headers.");
  }
  return headers;
}

function providerAuth(provider: ProviderConfig): ProviderAuth {
  if (provider.auth) {
    return {
      type: "command",
      command: provider.auth.command,
      args: provider.auth.args ?? [],
      cwd: provider.auth.cwd ?? os.homedir(),
      timeoutMs: provider.auth.timeout_ms ?? DEFAULT_HELPER_TIMEOUT_MS,
    };
  }
  if (provider.experimental_bearer_token) {
    return { type: "bearer", token: provider.experimental_bearer_token };
  }
  if (provider.env_key) return { type: "env", envKey: provider.env_key };
  return { type: "none" };
}

/**
 * Picks the provider that Codex itself uses for a new thread, from the
 * normalized `config/read` result. Never falls back to the local ChatGPT
 * login (auth.json).
 */
export function resolveProvider(configReadResult: unknown, env: NodeJS.ProcessEnv): EndpointProvider {
  const parsed = configReadResultSchema.safeParse(configReadResult);
  if (!parsed.success) {
    throw new EndpointError(
      "not_ready",
      "Could not read the Codex config on the primary machine: Codex returned an unexpected config/read result.",
    );
  }
  const id = parsed.data.config.model_provider ?? CODEX_BUILT_IN_PROVIDER;
  if (id === CODEX_BUILT_IN_PROVIDER) {
    throw new EndpointError(
      "not_ready",
      'Codex uses its built-in "openai" provider, which signs in with your ChatGPT login. Choose the built-in Codex service in Settings → AI services instead.',
    );
  }
  const raw = parsed.data.config.model_providers?.[id];
  if (raw === undefined || raw === null) {
    throw unsupported(id, "it is not a custom provider in the Codex config.");
  }
  const result = providerSchema.safeParse(raw);
  if (!result.success) throw unsupported(id, "its settings have an unexpected shape.");
  const provider = result.data;
  const wireApi = provider.wire_api ?? "responses";
  if (wireApi !== "responses") throw unsupported(id, `its wire_api is "${wireApi}", not "responses".`);
  if (provider.requires_openai_auth) {
    throw unsupported(id, "it signs in with the ChatGPT or OpenAI login (requires_openai_auth).");
  }
  if (
    present(provider.aws) ||
    present(provider.gateway_oauth) ||
    present(provider.credential_file) ||
    present(provider.project_id) ||
    present(provider.location)
  ) {
    throw unsupported(id, "it uses a cloud auth scheme (aws, gateway_oauth, credential_file, or project).");
  }
  return {
    id,
    responsesUrl: endpointUrl(id, provider, "responses"),
    chatCompletionsUrl: endpointUrl(id, provider, "chat/completions"),
    headers: providerHeaders(id, provider, env),
    auth: providerAuth(provider),
  };
}
