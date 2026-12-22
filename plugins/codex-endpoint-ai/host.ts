// Runs on the primary machine. Only this side reads the Codex config, runs
// the credential helper, and calls the endpoint. The server gets back a
// readiness flag, the answer text, or a safe error message.
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk";
import { hostContract } from "./contract.ts";
import { killAllChildren } from "./lib/child.ts";
import { safeErrorMessage } from "./lib/errors.ts";
import { checkStatus, completeText, transcribeAudio } from "./lib/service.ts";

function callSignal(call: AbortSignal, lifecycle: AbortSignal): AbortSignal {
  return AbortSignal.any([call, lifecycle]);
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    status: ({ timeoutMs }, context) =>
      checkStatus({
        env: process.env,
        signal: callSignal(context.signal, context.lifecycle.signal),
        timeoutMs,
      }),
    complete: async (input, context) => {
      try {
        const text = await completeText({
          env: process.env,
          signal: callSignal(context.signal, context.lifecycle.signal),
          timeoutMs: input.timeoutMs,
          prompt: input.prompt,
          model: input.model,
          reasoningEffort: input.reasoningEffort,
          customInstructions: input.customInstructions,
        });
        return { ok: true as const, text };
      } catch (error) {
        return { ok: false as const, message: safeErrorMessage(error) };
      }
    },
    transcribe: async (input, context) => {
      try {
        const text = await transcribeAudio({
          ...input,
          env: process.env,
          signal: callSignal(context.signal, context.lifecycle.signal),
        });
        return { ok: true as const, text };
      } catch (error) {
        return { ok: false as const, message: safeErrorMessage(error) };
      }
    },
  },
  dispose: () => killAllChildren(),
});
