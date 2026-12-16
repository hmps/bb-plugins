// Every message in this file is safe to show and log. Callers build them from
// fixed text, the provider id, an env variable name, or an HTTP status only:
// never from config values, helper output, tokens, URLs, or response bodies.

export type EndpointErrorKind =
  | "not_ready"
  | "auth"
  | "request"
  | "timeout"
  | "cancelled";

export class EndpointError extends Error {
  readonly kind: EndpointErrorKind;

  constructor(kind: EndpointErrorKind, message: string) {
    super(message);
    this.name = "EndpointError";
    this.kind = kind;
  }
}

/** Collapse any thrown value to a safe message. Unknown errors stay generic. */
export function safeErrorMessage(error: unknown): string {
  if (error instanceof EndpointError) return error.message;
  return "Codex endpoint AI failed on the primary machine.";
}
