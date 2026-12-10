// bb-plugin-home — the backend.
//
// Home keeps no data of its own. Every RPC here proxies to the Inbox plugin
// through bb.sdk.plugins.callRpc, validates what comes back, and degrades to
// `inboxAvailable: false` with a short notice when the Inbox is missing,
// stopped, or answers with a shape Home cannot read.
import { experimental_PluginRpcRefusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  HOME_CHANGED,
  INBOX_PLUGIN_ID,
  RECENT_CLOSED_LIMIT,
  RECENT_CLOSED_WINDOW_MS,
  homeItemSchema,
  inboxListSchema,
  rpcContract,
  type HomeItem,
  type Overview,
} from "./contract";

export { rpcContract } from "./contract";

export const INBOX_UNAVAILABLE_NOTICE =
  "The Inbox plugin is not installed or not running. Install or enable it to see what waits on you here.";
export const INBOX_UNREADABLE_NOTICE =
  "The Inbox plugin answered in a shape Home cannot read. Update Home or the Inbox plugin.";

/** Any object: the Inbox returns the changed item, which Home does not need. */
const anyResult = z.unknown();

/** Sort and trim a raw Inbox list into the Home overview. Pure. */
export function buildOverview(rawItems: readonly unknown[], now: number): Overview {
  const items: HomeItem[] = [];
  let skippedCount = 0;
  for (const raw of rawItems) {
    const parsed = homeItemSchema.safeParse(raw);
    if (parsed.success) items.push(parsed.data);
    else skippedCount += 1;
  }
  const open = items.filter((item) => item.status === "open");
  const recentlyClosed = items
    .filter(
      (item) =>
        item.status === "closed" &&
        item.closedAt !== null &&
        now - item.closedAt <= RECENT_CLOSED_WINDOW_MS &&
        // An archived thread is not something the user finished.
        item.closeReason !== "archived",
    )
    .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0))
    .slice(0, RECENT_CLOSED_LIMIT);
  return {
    inboxAvailable: true,
    notice: null,
    open,
    recentlyClosed,
    snoozedCount: items.filter((item) => item.status === "snoozed").length,
    unreadCount: open.filter((item) => item.readAt === null).length,
    skippedCount,
  };
}

function unavailable(notice: string): Overview {
  return {
    inboxAvailable: false,
    notice,
    open: [],
    recentlyClosed: [],
    snoozedCount: 0,
    unreadCount: 0,
    skippedCount: 0,
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default async function plugin(bb: BbPluginApi) {
  bb.settings.define({
    name: {
      type: "string",
      label: "Your name",
      description: "Shown under the greeting. Leave empty to show the date.",
      default: "",
    },
  });

  // Log a failure once per change, not on every poll of the page.
  let lastFailure: string | null = null;
  function noteFailure(detail: string | null): void {
    if (detail === lastFailure) return;
    lastFailure = detail;
    if (detail) bb.log.warn(`inbox unavailable: ${detail}`);
    else bb.log.info("inbox reachable");
  }

  function callInbox<T>(
    method: string,
    input: unknown,
    outputSchema: z.ZodType<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    return bb.sdk.plugins.callRpc({
      pluginId: INBOX_PLUGIN_ID,
      method,
      input: input as never,
      outputSchema,
      ...(signal ? { signal } : {}),
    });
  }

  /** Proxy one write; turn an Inbox failure into a refusal the page can show. */
  async function act(method: string, input: unknown, signal?: AbortSignal) {
    try {
      await callInbox(method, input, anyResult, signal);
    } catch (error) {
      const detail = messageOf(error);
      bb.log.warn(`inbox ${method} failed: ${detail}`);
      throw new experimental_PluginRpcRefusal({
        code: "conflict",
        message: `The Inbox could not do that: ${detail}`,
      });
    }
    bb.realtime.publish(HOME_CHANGED, { method });
    return { ok: true as const };
  }

  bb.rpc.register(rpcContract, {
    async home_overview(_input, { experimental_signal: signal }) {
      let raw: unknown;
      try {
        raw = await callInbox("items_list", { includeClosed: true }, anyResult, signal);
      } catch (error) {
        noteFailure(messageOf(error));
        return unavailable(INBOX_UNAVAILABLE_NOTICE);
      }
      // Validate here, not in callRpc, so a reachable Inbox with a new shape
      // reads as "cannot read", not as "not installed".
      const list = inboxListSchema.safeParse(raw);
      if (!list.success) {
        noteFailure(`unreadable items_list: ${list.error.message}`);
        return unavailable(INBOX_UNREADABLE_NOTICE);
      }
      noteFailure(null);
      return buildOverview(list.data.items, Date.now());
    },

    home_answer(input, { experimental_signal: signal }) {
      const given = [input.answers, input.text, input.acceptRecommendation].filter(
        (value) => value !== undefined,
      );
      if (given.length !== 1) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: "Give exactly one of answers, text, or acceptRecommendation.",
        });
      }
      return act("items_answer", input, signal);
    },
    home_done({ id }, { experimental_signal: signal }) {
      return act("items_done", { id }, signal);
    },
    home_snooze({ id, until }, { experimental_signal: signal }) {
      if (until <= Date.now()) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: "Snooze until a time in the future.",
        });
      }
      return act("items_snooze", { id, until }, signal);
    },
    home_dismiss({ id }, { experimental_signal: signal }) {
      return act("items_dismiss", { id }, signal);
    },
    home_mark_read({ id }, { experimental_signal: signal }) {
      return act("items_mark_read", { id }, signal);
    },
    // The contract trims the reason and holds it to 1..REJECT_REASON_MAX.
    home_reject({ id, reason }, { experimental_signal: signal }) {
      return act("items_reject", { id, reason }, signal);
    },
  });
  bb.log.info("loaded");
}
