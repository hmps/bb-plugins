// @vitest-environment jsdom

import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { HomeItem, Overview } from "./contract";
import { resetHomeStore } from "./hooks/use-home";
import { clip, dayLine, greetingFor, summarize } from "./lib/home";

const app = await loadPluginApp(() => import("./app"));
const panel = app.navPanels[0]!;

afterEach(() => {
  cleanup();
  resetHomeStore();
});

const NOW = Date.now();
const MINUTE = 60_000;

function item(change: Partial<HomeItem> = {}): HomeItem {
  return {
    id: "inb_1",
    threadId: "thr_a",
    projectId: "p1",
    threadTitle: "Fix login",
    projectName: "web",
    kind: "decide",
    question: "Ship it now?",
    context: "The **tests** pass on CI.",
    options: null,
    recommendation: null,
    source: "tool",
    card: null,
    status: "open",
    createdAt: NOW - 60 * MINUTE,
    lastAskedAt: NOW - 60 * MINUTE,
    readAt: null,
    snoozedUntil: null,
    closedAt: null,
    closeReason: null,
    messageSeq: null,
    ...change,
  };
}

const ITEMS = {
  decide: item({
    id: "inb_decide",
    question: "Ship it now?",
    options: ["Yes, ship", "Wait for QA"],
    recommendation: "Yes, ship",
    messageSeq: 42,
  }),
  card: item({
    id: "inb_card",
    question: "Pick a database",
    source: "card",
    threadId: "thr_b",
    threadTitle: "Storage spike",
    card: {
      interactionId: "pint_1",
      headline: "Pick a database",
      decisions: [
        {
          question: "Which database?",
          context: "We need one.",
          options: [
            { label: "Postgres", does: "a" },
            { label: "SQLite", does: "b" },
          ],
          suggested: 1,
        },
      ],
    },
    readAt: NOW - MINUTE,
  }),
  approve: item({
    id: "inb_approve",
    kind: "approve",
    question: "Deploy to staging?",
    recommendation: "Deploy it",
    readAt: NOW - MINUTE,
  }),
  todo: item({
    id: "inb_do",
    kind: "do",
    question: "Rotate the API key",
    readAt: NOW - MINUTE,
  }),
};

const CLOSED = item({
  id: "inb_closed",
  question: "Rename the repo",
  status: "closed",
  closedAt: NOW - 10 * MINUTE,
  closeReason: "answered",
});

function overview(change: Partial<Overview> = {}): Overview {
  const open = change.open ?? Object.values(ITEMS);
  return {
    inboxAvailable: true,
    notice: null,
    open,
    recentlyClosed: [CLOSED],
    snoozedCount: 0,
    unreadCount: open.filter((it) => it.readAt === null).length,
    skippedCount: 0,
    ...change,
  };
}

/** A fake Home backend over a small, changing Inbox. */
function rpcFor(initial: Overview = overview()) {
  let view = initial;
  const close = (input: unknown) => {
    const id = (input as { id: string }).id;
    const closed = view.open.find((it) => it.id === id);
    view = {
      ...view,
      open: view.open.filter((it) => it.id !== id),
      recentlyClosed: closed
        ? [{ ...closed, status: "closed", closedAt: Date.now() }, ...view.recentlyClosed]
        : view.recentlyClosed,
    };
    return { ok: true };
  };
  return {
    home_overview: () => view,
    home_answer: close,
    home_done: close,
    home_snooze: (input: unknown) => {
      const id = (input as { id: string }).id;
      view = { ...view, open: view.open.filter((it) => it.id !== id), snoozedCount: view.snoozedCount + 1 };
      return { ok: true };
    },
    home_dismiss: close,
    home_mark_read: () => ({ ok: true }),
  };
}

function sidebarThread(change: Partial<PluginSidebarThread>): PluginSidebarThread {
  return {
    id: "thr_run",
    projectId: "p1",
    title: "Refactor auth",
    titleFallback: null,
    displayTitle: "Refactor auth",
    status: "active",
    runtimeStatus: "active",
    indicator: "runtime",
    indicatorLabel: "Thread is running",
    isArchived: false,
    isHidden: false,
    activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: false },
    experimental_statusChangedAt: NOW - 6 * MINUTE,
    updatedAt: NOW - 6 * MINUTE,
    ...change,
  } as PluginSidebarThread;
}

const SIDEBAR = {
  status: "ready" as const,
  projects: [{ id: "p1", name: "web", isPersonal: false }] as never,
  threads: [
    sidebarThread({}),
    sidebarThread({ id: "thr_idle", displayTitle: "Old idea", status: "idle", indicator: "none" }),
  ],
};

function renderHome(options: Parameters<typeof renderSlot>[2] = {}) {
  return renderSlot(panel, { subPath: "" }, { rpc: rpcFor(), sidebarThreads: SIDEBAR, ...options });
}

function callsTo(slot: ReturnType<typeof renderSlot>, method: string) {
  return slot.inspection.rpcCalls.filter((call) => call.method === method).map((call) => call.input);
}

const card = (question: string) => screen.getByRole("article", { name: question });

describe("registration", () => {
  it("adds one Home destination with a badge and no sidebar", () => {
    expect(app.navPanels).toHaveLength(1);
    expect(panel).toMatchObject({ id: "home", title: "Home", icon: "Home", path: "home" });
    expect(panel.experimental_useBadge).toBeTypeOf("function");
    expect(panel.experimental_sidebar).toBeUndefined();
  });
});

describe("page layout", () => {
  it("shows the greeting, summary, checklist, moving threads, and cards", async () => {
    renderHome();

    expect(await screen.findAllByTestId("home-card")).toHaveLength(4);
    expect(
      screen.getByRole("heading", { level: 1, name: new RegExp(greetingFor(new Date().getHours())) }),
    ).toBeTruthy();

    const summary = screen.getByTestId("home-summary");
    expect(summary.textContent).toContain("I checked your inbox and 1 running thread.");
    expect(summary.textContent).toContain("Four things are ready for your review.");
    expect(summary.textContent).toContain(
      "2 decisions, 1 approval, and 1 to-do in web. 1 of them is new.",
    );

    const closed = screen.getAllByTestId("home-checklist-closed");
    expect(closed.map((row) => row.textContent)).toEqual(["Rename the repo"]);
    expect(within(closed[0]!).getByText("Rename the repo").className).toContain("line-through");
    expect(screen.getAllByTestId("home-checklist-item").map((row) => row.textContent)).toEqual([
      "Ship it now?",
      "Pick a database",
      "Deploy to staging?",
      "Rotate the API key",
    ]);

    // Only the running thread moves; the idle one stays out.
    const moving = screen.getAllByTestId("home-moving-thread");
    expect(moving).toHaveLength(1);
    expect(moving[0]!.textContent).toContain("Refactor auth");
    expect(moving[0]!.textContent).toContain("web");
    expect(moving[0]!.textContent).toContain("6m");

    const decide = card("Ship it now?");
    expect(within(decide).getByText("web")).toBeTruthy();
    expect(within(decide).getByText("Fix login")).toBeTruthy();
    expect(within(decide).getByText("The tests pass on CI.")).toBeTruthy();
    expect(screen.getByTestId("home-composer")).toBeTruthy();
  });

  it("collapses a long checklist behind Show all", async () => {
    const open = Array.from({ length: 9 }, (_, index) =>
      item({ id: `inb_${index}`, question: `Question ${index}` }),
    );
    renderHome({ rpc: rpcFor(overview({ open, recentlyClosed: [] })) });

    expect(await screen.findAllByTestId("home-checklist-item")).toHaveLength(7);
    fireEvent.click(screen.getByRole("button", { name: "Show all 9" }));
    expect(screen.getAllByTestId("home-checklist-item")).toHaveLength(9);
  });

  it("scrolls to and highlights a card when its checklist row is clicked, and marks it read", async () => {
    const slot = renderHome();
    const row = (await screen.findAllByTestId("home-checklist-item"))[0]!;
    fireEvent.click(row);

    expect(card("Ship it now?").getAttribute("data-highlighted")).toBe("true");
    await waitFor(() => expect(callsTo(slot, "home_mark_read")).toEqual([{ id: "inb_decide" }]));
  });

  it("opens a moving thread", async () => {
    const slot = renderHome();
    fireEvent.click(await screen.findByTestId("home-moving-thread"));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "thr_run" });
  });

  it("shows the all-caught-up state with no open items", async () => {
    renderHome({ rpc: rpcFor(overview({ open: [], recentlyClosed: [] })), sidebarThreads: { status: "ready", threads: [], projects: [] } });
    expect(await screen.findByText("You are all caught up")).toBeTruthy();
    expect(screen.getByText("Nothing waits on you right now.")).toBeTruthy();
    expect(screen.getByText("Nothing is running right now.")).toBeTruthy();
  });

  it("shows the Inbox notice when the Inbox is not available", async () => {
    const view = overview({
      inboxAvailable: false,
      notice: "The Inbox plugin is not installed or not running.",
      open: [],
      recentlyClosed: [],
    });
    renderHome({ rpc: rpcFor(view) });
    const notice = await screen.findByTestId("home-inbox-unavailable");
    expect(notice.textContent).toContain("The Inbox plugin is not installed or not running.");
    expect(screen.getByTestId("home-summary").textContent).toContain("I could not reach your inbox");
  });
});

describe("card actions", () => {
  it("answers a tool item with an option's text", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    fireEvent.click(within(card("Ship it now?")).getByRole("button", { name: "Yes, ship" }));
    await waitFor(() =>
      expect(callsTo(slot, "home_answer")).toEqual([{ id: "inb_decide", text: "Yes, ship" }]),
    );
    // The card leaves at once; the checklist strikes it through.
    await waitFor(() => expect(screen.queryByRole("article", { name: "Ship it now?" })).toBeNull());
    expect(
      screen.getAllByTestId("home-checklist-closed").map((row) => row.textContent),
    ).toContain("Ship it now?");
  });

  it("answers a card with the option's index", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    fireEvent.click(within(card("Pick a database")).getByRole("button", { name: "SQLite" }));
    await waitFor(() =>
      expect(callsTo(slot, "home_answer")).toEqual([{ id: "inb_card", answers: [{ option: 1 }] }]),
    );
  });

  it("approves with the recommendation's text", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    fireEvent.click(within(card("Deploy to staging?")).getByRole("button", { name: "Deploy it" }));
    await waitFor(() =>
      expect(callsTo(slot, "home_answer")).toEqual([{ id: "inb_approve", text: "Deploy it" }]),
    );
  });

  it("marks a to-do done", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    const pill = within(card("Rotate the API key"))
      .getAllByRole("button", { name: "Mark done" })
      .at(-1)!;
    fireEvent.click(pill);
    await waitFor(() => expect(callsTo(slot, "home_done")).toEqual([{ id: "inb_do" }]));
  });

  it("snoozes until tomorrow morning", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    fireEvent.click(within(card("Deploy to staging?")).getByRole("button", { name: "Snooze" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Tomorrow morning/ }));

    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(9, 0, 0, 0);
    await waitFor(() =>
      expect(callsTo(slot, "home_snooze")).toEqual([{ id: "inb_approve", until: tomorrow.getTime() }]),
    );
  });

  it("dismisses an item", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    fireEvent.click(within(card("Pick a database")).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(callsTo(slot, "home_dismiss")).toEqual([{ id: "inb_card" }]));
  });

  it("opens the chat at the source message and marks the item read", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    fireEvent.click(within(card("Ship it now?")).getByRole("button", { name: "Open chat" }));
    expect(slot.inspection.navigateCalls.at(-1)).toEqual({
      method: "toThread",
      threadId: "thr_a",
      options: { messageSeq: 42 },
    });
    await waitFor(() => expect(callsTo(slot, "home_mark_read")).toEqual([{ id: "inb_decide" }]));
  });

  it("keeps the card and shows a toast when the Inbox refuses", async () => {
    const slot = renderHome({
      rpc: {
        ...rpcFor(),
        home_dismiss: () => {
          throw new Error("The Inbox could not do that: gone");
        },
      },
    });
    await screen.findAllByTestId("home-card");
    fireEvent.click(within(card("Pick a database")).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(slot.inspection.experimental_errorToasts).toHaveLength(1));
    expect(card("Pick a database")).toBeTruthy();
  });
});

describe("composer", () => {
  it("spawns a thread from the composer and opens it", async () => {
    const spawn = vi.fn(async (_request: unknown) => ({ id: "thr_new" }));
    const slot = renderHome({ sdk: { threads: { spawn } } as never, context: { projectId: "p1" } });
    await screen.findAllByTestId("home-card");

    fireEvent.change(screen.getByTestId("bb-new-thread-composer-input"), {
      target: { value: "Write the release notes" },
    });
    fireEvent.click(screen.getByTestId("bb-new-thread-composer-submit"));

    await waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    expect(spawn.mock.calls[0]![0]).toMatchObject({
      projectId: "p1",
      input: [{ type: "text", text: "Write the release notes" }],
    });
    await waitFor(() =>
      expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
        method: "toThread",
        threadId: "thr_new",
      }),
    );
  });
});

describe("badge", () => {
  it("counts open items and warns while one is unread", async () => {
    const badge = panel.experimental_useBadge!;
    let value: ReturnType<typeof badge> = null;
    function Probe() {
      value = badge();
      return null;
    }
    renderSlot({ component: Probe }, {}, { rpc: rpcFor() });
    await waitFor(() => expect(value).toMatchObject({ count: 4, tone: "warning" }));
  });
});

describe("summary text", () => {
  const open = (kind: string, projectName: string | null, readAt: number | null = NOW) => ({
    kind,
    projectName,
    readAt,
  });
  const base = { inboxAvailable: true, snoozedCount: 0, runningCount: 0 };

  it("breaks a large inbox down by kind and project, in whole words", () => {
    const items = [
      ...Array.from({ length: 14 }, () => open("decide", "vaam-main")),
      ...Array.from({ length: 9 }, () => open("approve", "hmps.se")),
      ...Array.from({ length: 4 }, () => open("do", "bb-plugins", null)),
      open("decide", "starbase"),
      open("decide", "handla"),
      open("decide", null),
    ];
    const summary = summarize({ ...base, open: items, snoozedCount: 2, runningCount: 4 });
    expect(summary.checked).toBe("I checked your inbox and 4 running threads.");
    expect(summary.ready).toBe("30 things are ready for your review.");
    expect(summary.hint).toBe(
      "17 decisions, 9 approvals, and 4 to-dos across vaam-main, hmps.se, and 3 more. " +
        "4 of them are new. 2 more are snoozed.",
    );
    expect(summary.hint).not.toContain("…");
  });

  it("names up to three projects and reads well for one item", () => {
    expect(
      summarize({
        ...base,
        open: [open("approve", "a"), open("do", "b"), open("do", "b"), open("do", "c")],
      }).hint,
    ).toBe("1 approval and 3 to-dos across b, a, and c.");
    expect(summarize({ ...base, open: [open("decide", null, null)] })).toEqual({
      checked: "I checked your inbox.",
      ready: "One thing is ready for your review.",
      hint: "1 decision.",
    });
  });

  it("handles an empty inbox, snoozed items, and a missing Inbox", () => {
    expect(summarize({ ...base, open: [] }).hint).toBeNull();
    expect(summarize({ ...base, open: [], snoozedCount: 1 }).hint).toBe(
      "1 item is snoozed for later.",
    );
    expect(summarize({ ...base, inboxAvailable: false, open: [], runningCount: 1 })).toEqual({
      checked: "I could not reach your inbox, but I see 1 running thread.",
      ready: "Your open items show here once the Inbox runs.",
      hint: null,
    });
  });

  it("writes the date in English", () => {
    expect(dayLine(new Date(2026, 11, 10, 15).getTime())).toBe("Thursday, December 10");
  });

  it("cuts long pill labels at a word boundary", () => {
    expect(clip("Use the managed Postgres cluster in the EU region", 30)).toBe(
      "Use the managed Postgres…",
    );
    expect(clip("Short", 30)).toBe("Short");
  });
});
