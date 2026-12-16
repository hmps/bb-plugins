// Codex endpoint AI: two text-only bb AI services, one for thread titles and
// one for commit messages. Both answer through the custom Responses provider
// that Codex selects on the primary machine. bb's complete() does not say
// which task it serves, so each task gets its own service and its own
// instructions setting. The host entry (host.ts) does all host-local work;
// this side only routes the call and keeps the budget.
import type { BbPluginApi, PluginAiServiceStatus } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { hostContract } from "./contract.ts";
import { MAX_CUSTOM_INSTRUCTIONS_CHARS, REASONING_EFFORTS } from "./lib/responses.ts";

export const TITLE_SERVICE_ID = "codex-titles";
export const COMMIT_SERVICE_ID = "codex-commits";
export const DEFAULT_MODEL = "gpt-6-luna";
/** bb's title task allows 8s; a chosen service should answer within 6s. */
const COMPLETE_BUDGET_MS = 6_000;
const STATUS_BUDGET_MS = 3_000;
/** Time kept back for the host RPC round trip. */
const HOST_MARGIN_MS = 500;
const reasoningEffortSchema = z.enum(REASONING_EFFORTS).catch("default");

function instructionsSetting(label: string, task: string) {
  return {
    type: "string" as const,
    label,
    description: `Optional preferences for ${task}, such as language, length, or style. Sent as the request's instructions; bb's own prompt stays unchanged.`,
    experimental_multiline: true,
    experimental_schema: z
      .string()
      .max(MAX_CUSTOM_INSTRUCTIONS_CHARS, `Use at most ${MAX_CUSTOM_INSTRUCTIONS_CHARS} characters`),
    default: "",
  };
}

export default function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    model: {
      type: "string",
      label: "Model",
      description: "Model id sent to the Codex provider's Responses endpoint.",
      default: DEFAULT_MODEL,
      experimental_schema: z.string().max(200).refine((value) => value.trim().length > 0, "Enter a model id"),
    },
    reasoningEffort: {
      type: "select",
      label: "Reasoning effort",
      description: "Sent as reasoning.effort. Choose Model default to leave it out.",
      options: [...REASONING_EFFORTS],
      experimental_optionLabels: { default: "Model default" },
      default: "low",
    },
    titleInstructions: instructionsSetting("Title instructions", "thread titles from the Codex titles service"),
    commitInstructions: instructionsSetting("Commit instructions", "commit messages from the Codex commits service"),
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

  async function status(): Promise<PluginAiServiceStatus> {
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
  }

  /** Register one text service that sends only its own instructions setting. */
  function registerService(id: string, displayName: string, instructionsKey: "titleInstructions" | "commitInstructions") {
    bb.experimental_aiServices.register({
      id,
      displayName,
      status,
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
            customInstructions: values[instructionsKey],
            timeoutMs: remainingMs - HOST_MARGIN_MS,
          },
          { hostId, signal, timeoutMs: remainingMs },
        );
        if (!result.ok) throw new Error(result.message);
        return result.text;
      },
    });
  }

  registerService(TITLE_SERVICE_ID, "Codex titles", "titleInstructions");
  registerService(COMMIT_SERVICE_ID, "Codex commits", "commitInstructions");
}
