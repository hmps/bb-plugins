import type { Deadline } from "./deadline.ts";
import { EndpointError } from "./errors.ts";
import type { EndpointProvider } from "./provider.ts";

const MAX_RESPONSE_BYTES = 1024 * 1024;

export function requestError(providerId: string, reason: string): EndpointError {
  return new EndpointError("request", `Codex model provider "${providerId}" ${reason}.`);
}

async function readBounded(response: Response, providerId: string): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw requestError(providerId, "sent a response that is too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function parseJson(text: string, providerId: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw requestError(providerId, "returned a response that is not JSON");
  }
}

export interface PostJsonRequest {
  provider: EndpointProvider;
  url: string;
  token: string | null;
  body: unknown;
  deadline: Deadline;
}

/**
 * Sends one JSON request to the provider. Redirects are not followed, so the
 * credentials go only to the configured URL.
 */
export async function postJson(request: PostJsonRequest): Promise<{ text: string; contentType: string }> {
  const { provider, deadline } = request;
  const headers = new Headers(provider.headers);
  headers.set("content-type", "application/json");
  headers.set("accept", "application/json");
  if (request.token !== null) headers.set("authorization", `Bearer ${request.token}`);

  deadline.remainingMs();
  try {
    const response = await fetch(request.url, {
      method: "POST",
      headers,
      body: JSON.stringify(request.body),
      redirect: "manual",
      signal: deadline.signal,
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw requestError(provider.id, `redirected the request (HTTP ${response.status}); redirects are not followed`);
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => undefined);
      throw new EndpointError(
        "auth",
        `Codex model provider "${provider.id}" rejected the credentials (HTTP ${response.status}).`,
      );
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw requestError(provider.id, `returned HTTP ${response.status}`);
    }
    return {
      text: await readBounded(response, provider.id),
      contentType: response.headers.get("content-type") ?? "",
    };
  } catch (error) {
    if (deadline.signal.aborted) throw deadline.error();
    if (error instanceof EndpointError) throw error;
    throw requestError(provider.id, "could not be reached");
  }
}
