// Codex endpoint AI: a text-only bb AI service for thread titles and commit
// messages. It answers through the custom Responses provider that Codex
// selects on the primary machine. The host entry (host.ts) does all
// host-local work; this side only routes the call and keeps the budget.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { hostContract } from "./contract.ts";
import { MAX_CUSTOM_INSTRUCTIONS_CHARS, REASONING_EFFORTS } from "./lib/responses.ts";

export const SERVICE_ID = "codex-endpoint-ai";
export const DEFAULT_MODEL = "gpt-6-luna";
/** bb's title task allows 8s; a chosen service should answer within 6s. */
const COMPLETE_BUDGET_MS = 6_000;
const STATUS_BUDGET_MS = 3_000;
/** Time kept back for the host RPC round trip. */
const HOST_MARGIN_MS = 500;
const reasoningEffortSchema = z.enum(REASONING_EFFORTS).catch("default");

export default function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    model: {
      type: "string",
      label: "Model",
      description: "Model id sent to the Codex provider's Responses endpoint.",
      default: DEFAULT_MODEL,
      experimental_schema: z.string().trim().min(1, "Enter a model id").max(200),
    },
    reasoningEffort: {
      type: "select",
      label: "Reasoning effort",
      description: "Sent as reasoning.effort. Choose Model default to leave it out.",
      options: [...REASONING_EFFORTS],
      experimental_optionLabels: { default: "Model default" },
      default: "low",
    },
    customInstructions: {
      type: "string",
      label: "Custom instructions",
      description:
        "Optional preferences for thread titles and commit messages, such as language, length, or style. Sent as the request's instructions; bb's own prompt stays unchanged.",
      experimental_multiline: true,
      experimental_schema: z
        .string()
        .max(MAX_CUSTOM_INSTRUCTIONS_CHARS, `Use at most ${MAX_CUSTOM_INSTRUCTIONS_CHARS} characters`),
      default: "",
    },
  });
  const host = bb.hosts.experimental_client({ contract: hostContract });

  async function primaryHostId(): Promise<string> {
    let id: string | null;
    try {
      id = (await bb.sdk.system.config()).primaryHostId;
    } catch {
      throw new Error("bb could not read its primary machine.");
    }
    if (!id) throw new Error("bb has no primary machine. Codex endpoint AI runs on the primary machine.");
    return id;
  }

  bb.experimental_aiServices.register({
    id: SERVICE_ID,
    displayName: "Codex endpoint AI",
    complete: async (prompt, { signal }) => {
      const started = performance.now();
      const hostId = await primaryHostId();
      const values = await settings.get();
      const model = values.model.trim();
      const reasoningEffort = reasoningEffortSchema.parse(values.reasoningEffort);
      const remainingMs = Math.floor(COMPLETE_BUDGET_MS - (performance.now() - started));
      if (remainingMs <= HOST_MARGIN_MS) throw new Error("The Codex endpoint request timed out.");
      const result = await host.call(
        "complete",
        {
          prompt,
          model,
          reasoningEffort,
          customInstructions: values.customInstructions,
          timeoutMs: remainingMs - HOST_MARGIN_MS,
        },
        { hostId, signal, timeoutMs: remainingMs },
      );
      if (!result.ok) throw new Error(result.message);
      return result.text;
    },
    status: async () => {
      let hostId: string;
      try {
        hostId = await primaryHostId();
      } catch (error) {
        return { ready: false, message: error instanceof Error ? error.message : "No primary machine." };
      }
      try {
        return await host.call(
          "status",
          { timeoutMs: STATUS_BUDGET_MS - HOST_MARGIN_MS },
          { hostId, timeoutMs: STATUS_BUDGET_MS },
        );
      } catch {
        return { ready: false, message: "The primary machine did not answer. Check that it is online." };
      }
    },
  });
}
