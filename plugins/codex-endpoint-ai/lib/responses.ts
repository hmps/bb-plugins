import type { Deadline } from "./deadline.ts";
import { EndpointError } from "./errors.ts";
import type { EndpointProvider } from "./provider.ts";

const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_TEXT_CHARS = 32 * 1024;

export const MAX_CUSTOM_INSTRUCTIONS_CHARS = 4_000;
const BASE_INSTRUCTIONS = "Follow the user's request. Reply with plain text only.";

/**
 * The Responses `instructions` field. bb's task prompt stays untouched in
 * `input`; custom instructions only add preferences on top of it.
 */
export function buildInstructions(customInstructions: string): string {
  const custom = customInstructions.trim();
  if (custom.length === 0) return BASE_INSTRUCTIONS;
  return `${BASE_INSTRUCTIONS}\n\nAlso follow these preferences from the user where they do not conflict with the output format the request asks for:\n${custom}`;
}

export const REASONING_EFFORTS = ["default", "none", "minimal", "low", "medium", "high"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export interface ResponsesRequest {
  provider: EndpointProvider;
  token: string | null;
  model: string;
  reasoningEffort: ReasoningEffort;
  customInstructions: string;
  prompt: string;
  deadline: Deadline;
}

function requestError(providerId: string, reason: string): EndpointError {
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

/** Text of a Responses API `response` object: its message output_text parts. */
export function responseText(value: unknown): string {
  if (typeof value !== "object" || value === null) return "";
  const response = value as { output_text?: unknown; output?: unknown };
  if (typeof response.output_text === "string" && response.output_text.length > 0) {
    return response.output_text;
  }
  if (!Array.isArray(response.output)) return "";
  const parts: string[] = [];
  for (const item of response.output) {
    if (typeof item !== "object" || item === null) continue;
    const message = item as { type?: unknown; content?: unknown };
    if (message.type !== "message" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (typeof part !== "object" || part === null) continue;
      const content = part as { type?: unknown; text?: unknown };
      if (content.type === "output_text" && typeof content.text === "string") parts.push(content.text);
    }
  }
  return parts.join("");
}

/** Text from a Responses event stream, for endpoints that stream anyway. */
function eventStreamText(body: string, providerId: string): string {
  let deltas = "";
  for (const line of body.split(/\r?\n/u)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data.length === 0 || data === "[DONE]") continue;
    let event: { type?: unknown; delta?: unknown; response?: unknown };
    try {
      event = JSON.parse(data) as typeof event;
    } catch {
      continue;
    }
    if (event.type === "response.output_text.delta" && typeof event.delta === "string") {
      deltas += event.delta;
    } else if (event.type === "response.completed") {
      const text = responseText(event.response);
      return text.length > 0 ? text : deltas;
    } else if (event.type === "response.failed" || event.type === "error") {
      throw requestError(providerId, "reported a failed response");
    }
  }
  return deltas;
}

/**
 * Sends one plain Responses API request. Redirects are not followed, so the
 * credentials go only to the configured URL.
 */
export async function requestResponseText(request: ResponsesRequest): Promise<string> {
  const { provider, deadline } = request;
  const headers = new Headers(provider.headers);
  headers.set("content-type", "application/json");
  headers.set("accept", "application/json");
  if (request.token !== null) headers.set("authorization", `Bearer ${request.token}`);
  const body: Record<string, unknown> = {
    model: request.model,
    instructions: buildInstructions(request.customInstructions),
    input: [{ role: "user", content: [{ type: "input_text", text: request.prompt }] }],
    stream: false,
    store: false,
  };
  if (request.reasoningEffort !== "default") body.reasoning = { effort: request.reasoningEffort };

  deadline.remainingMs();
  let response: Response;
  let text: string;
  try {
    response = await fetch(provider.responsesUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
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
    text = await readBounded(response, provider.id);
  } catch (error) {
    if (deadline.signal.aborted) throw deadline.error();
    if (error instanceof EndpointError) throw error;
    throw requestError(provider.id, "could not be reached");
  }

  let output: string;
  if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
    output = eventStreamText(text, provider.id);
  } else {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw requestError(provider.id, "returned a response that is not JSON");
    }
    output = responseText(json);
  }
  output = output.trim();
  if (output.length === 0) throw requestError(provider.id, "returned no output text");
  return output.length > MAX_TEXT_CHARS ? output.slice(0, MAX_TEXT_CHARS) : output;
}
