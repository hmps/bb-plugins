import type { Deadline } from "./deadline.ts";
import { parseJson, postJson, requestError } from "./http.ts";
import type { EndpointProvider } from "./provider.ts";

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

/** Sends one plain Responses API request. */
export async function requestResponseText(request: ResponsesRequest): Promise<string> {
  const { provider, deadline } = request;
  const body: Record<string, unknown> = {
    model: request.model,
    instructions: buildInstructions(request.customInstructions),
    input: [{ role: "user", content: [{ type: "input_text", text: request.prompt }] }],
    stream: false,
    store: false,
  };
  if (request.reasoningEffort !== "default") body.reasoning = { effort: request.reasoningEffort };

  const { text, contentType } = await postJson({
    provider,
    url: provider.responsesUrl,
    token: request.token,
    body,
    deadline,
  });

  let output: string;
  if (contentType.includes("text/event-stream")) {
    output = eventStreamText(text, provider.id);
  } else {
    output = responseText(parseJson(text, provider.id));
  }
  output = output.trim();
  if (output.length === 0) throw requestError(provider.id, "returned no output text");
  return output.length > MAX_TEXT_CHARS ? output.slice(0, MAX_TEXT_CHARS) : output;
}
