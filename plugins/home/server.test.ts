import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { HOME_CHANGED, type HomeItem, type Overview } from "./contract";
import plugin, {
  INBOX_UNAVAILABLE_NOTICE,
  INBOX_UNREADABLE_NOTICE,
  buildOverview,
} from "./server";

const NOW = Date.now();
const HOUR = 60 * 60_000;

function item(change: Partial<HomeItem> & Record<string, unknown> = {}) {
  return {
    id: "inb_1",
    threadId: "thr_a",
    projectId: "p1",
    threadTitle: "Fix login",
    projectName: "web",
    parentThreadId: null,
    kind: "decide",
    question: "Ship it now?",
    context: null,
    options: null,
    recommendation: null,
    ref: null,
    source: "tool",
    card: null,
    status: "open",
    createdAt: NOW - HOUR,
    updatedAt: NOW - HOUR,
    lastAskedAt: NOW - HOUR,
    askCount: 1,
    readAt: null,
    snoozedUntil: null,
    closedAt: null,
    closeReason: null,
    answer: null,
    messageSeq: null,
    excerpt: null,
    ...change,
  };
}

interface InboxCall {
  pluginId: string;
  method: string;
  input: unknown;
}

/** A Home backend whose Inbox calls go to `inbox(method, input)`. */
async function start(inbox: (method: string, input: unknown) => unknown) {
  const calls: InboxCall[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "home",
    sdk: {
      plugins: {
        callRpc: (async (args: { pluginId: string; method: string; input?: unknown }) => {
          calls.push({ pluginId: args.pluginId, method: args.method, input: args.input });
          return inbox(args.method, args.input);
        }) as never,
      },
    } as never,
  });
  await plugin(bb);
  return { harness, calls };
}

describe("buildOverview", () => {
  it("splits open items from the ones closed in the last day, newest first", () => {
    const overview = buildOverview(
      [
        item({ id: "open-unread" }),
        item({ id: "open-read", readAt: NOW - 1 }),
        item({ id: "snoozed", status: "snoozed", snoozedUntil: NOW + HOUR }),
        item({ id: "closed-old", status: "closed", closedAt: NOW - 30 * HOUR, closeReason: "answered" }),
        item({ id: "closed-1", status: "closed", closedAt: NOW - 3 * HOUR, closeReason: "done" }),
        item({ id: "closed-2", status: "closed", closedAt: NOW - 1 * HOUR, closeReason: "answered" }),
        item({ id: "archived", status: "closed", closedAt: NOW - 1, closeReason: "archived" }),
        { id: "broken" },
      ],
      NOW,
    );
    expect(overview.inboxAvailable).toBe(true);
    expect(overview.open.map((it) => it.id)).toEqual(["open-unread", "open-read"]);
    expect(overview.recentlyClosed.map((it) => it.id)).toEqual(["closed-2", "closed-1"]);
    expect(overview.snoozedCount).toBe(1);
    expect(overview.unreadCount).toBe(1);
    expect(overview.skippedCount).toBe(1);
  });

  it("keeps an item with a kind or source a newer Inbox may add", () => {
    const overview = buildOverview([item({ kind: "review", source: "email" })], NOW);
    expect(overview.open).toHaveLength(1);
    expect(overview.skippedCount).toBe(0);
  });
});

describe("home_overview", () => {
  it("reads the Inbox list, closed items included", async () => {
    const { harness, calls } = await start(() => ({
      items: [item(), item({ id: "inb_2", status: "closed", closedAt: NOW - 10, closeReason: "done" })],
      detection: { enabled: false, reason: null, model: "x" },
    }));
    const overview = (await harness.behavior.callRpc("home_overview", null)) as Overview;
    expect(calls).toEqual([{ pluginId: "inbox", method: "items_list", input: { includeClosed: true } }]);
    expect(overview.inboxAvailable).toBe(true);
    expect(overview.notice).toBeNull();
    expect(overview.open.map((it) => it.id)).toEqual(["inb_1"]);
    expect(overview.recentlyClosed.map((it) => it.id)).toEqual(["inb_2"]);
    await harness.lifecycle.dispose();
  });

  it("falls back with a notice when the Inbox plugin is missing", async () => {
    const { harness } = await start(() => {
      throw new Error('Plugin "inbox" is not installed');
    });
    const overview = (await harness.behavior.callRpc("home_overview", null)) as Overview;
    expect(overview).toEqual({
      inboxAvailable: false,
      notice: INBOX_UNAVAILABLE_NOTICE,
      open: [],
      recentlyClosed: [],
      snoozedCount: 0,
      unreadCount: 0,
      skippedCount: 0,
    });
    await harness.lifecycle.dispose();
  });

  it("falls back with a different notice when the Inbox answers in an unknown shape", async () => {
    const { harness } = await start(() => ({ rows: [] }));
    const overview = (await harness.behavior.callRpc("home_overview", null)) as Overview;
    expect(overview.inboxAvailable).toBe(false);
    expect(overview.notice).toBe(INBOX_UNREADABLE_NOTICE);
    await harness.lifecycle.dispose();
  });
});

describe("actions", () => {
  it.each([
    ["home_answer", { id: "inb_1", answers: [{ option: 1 }] }, "items_answer", { id: "inb_1", answers: [{ option: 1 }] }],
    ["home_answer", { id: "inb_1", text: "Yes" }, "items_answer", { id: "inb_1", text: "Yes" }],
    ["home_answer", { id: "inb_1", acceptRecommendation: true }, "items_answer", { id: "inb_1", acceptRecommendation: true }],
    ["home_done", { id: "inb_1" }, "items_done", { id: "inb_1" }],
    ["home_snooze", { id: "inb_1", until: NOW + HOUR }, "items_snooze", { id: "inb_1", until: NOW + HOUR }],
    ["home_dismiss", { id: "inb_1" }, "items_dismiss", { id: "inb_1" }],
    ["home_mark_read", { id: "inb_1" }, "items_mark_read", { id: "inb_1" }],
    ["home_reject", { id: "inb_1", reason: " Not a question " }, "items_reject", { id: "inb_1", reason: "Not a question" }],
  ])("%s proxies to the Inbox's %s", async (method, input, inboxMethod, inboxInput) => {
    const { harness, calls } = await start(() => item({ status: "closed" }));
    await expect(harness.behavior.callRpc(method, input)).resolves.toEqual({ ok: true });
    expect(calls).toEqual([{ pluginId: "inbox", method: inboxMethod, input: inboxInput }]);
    expect(harness.inspection.realtimeSignals.map((event) => event.channel)).toContain(HOME_CHANGED);
    await harness.lifecycle.dispose();
  });

  it("turns an Inbox failure into a refusal the page can show", async () => {
    const { harness } = await start(() => {
      throw new Error("Item inb_1 is closed");
    });
    await expect(harness.behavior.callRpc("home_done", { id: "inb_1" })).rejects.toThrow(
      /The Inbox could not do that: Item inb_1 is closed/,
    );
    await harness.lifecycle.dispose();
  });

  it("refuses an answer with no choice or with two choices, before it calls the Inbox", async () => {
    const { harness, calls } = await start(() => ({}));
    await expect(harness.behavior.callRpc("home_answer", { id: "inb_1" })).rejects.toThrow(
      /exactly one/,
    );
    await expect(
      harness.behavior.callRpc("home_answer", { id: "inb_1", text: "Yes", acceptRecommendation: true }),
    ).rejects.toThrow(/exactly one/);
    expect(calls).toEqual([]);
    await harness.lifecycle.dispose();
  });

  it("refuses a snooze into the past", async () => {
    const { harness, calls } = await start(() => ({}));
    await expect(
      harness.behavior.callRpc("home_snooze", { id: "inb_1", until: NOW - HOUR }),
    ).rejects.toThrow(/future/);
    expect(calls).toEqual([]);
    await harness.lifecycle.dispose();
  });

  it.each([
    ["an empty reason", "   "],
    ["a reason over 500 characters", "x".repeat(501)],
  ])("refuses a reject with %s, before it calls the Inbox", async (_label, reason) => {
    const { harness, calls } = await start(() => ({}));
    await expect(harness.behavior.callRpc("home_reject", { id: "inb_1", reason })).rejects.toThrow(/input validation/);
    expect(calls).toEqual([]);
    await harness.lifecycle.dispose();
  });
});
