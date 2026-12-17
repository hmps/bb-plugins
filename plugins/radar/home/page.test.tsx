// @vitest-environment jsdom

import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { HomeItem, Overview } from "./contract";
import { resetHomeStore } from "./use-home";
import { age, askedTitle, clip, dayLine, greetingFor, summarize } from "./lib";

const app = await loadPluginApp(() => import("../app"));
const panel = app.navPanels.find((candidate) => candidate.path === "home")!;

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
    open,
    snoozed: [],
    recentlyClosed: [CLOSED],
    snoozedCount: change.snoozed?.length ?? 0,
    unreadCount: open.filter((it) => it.readAt === null).length,
    detection: { enabled: true, reason: null, model: "gpt-test" },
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
      const snoozed = view.open.find((it) => it.id === id);
      view = {
        ...view,
        open: view.open.filter((it) => it.id !== id),
        snoozed: snoozed ? [...view.snoozed, { ...snoozed, status: "snoozed" }] : view.snoozed,
        snoozedCount: view.snoozedCount + 1,
      };
      return { ok: true };
    },
    home_unsnooze: (input: unknown) => {
      const id = (input as { id: string }).id;
      const woken = view.snoozed.find((it) => it.id === id);
      view = {
        ...view,
        open: woken ? [{ ...woken, status: "open" }, ...view.open] : view.open,
        snoozed: view.snoozed.filter((it) => it.id !== id),
        snoozedCount: view.snoozedCount - 1,
      };
      return { ok: true };
    },
    home_dismiss: close,
    home_reject: close,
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
const activeCard = () =>
  screen.queryAllByTestId("home-card").find((it) => it.dataset.highlighted === "true")?.getAttribute("aria-label") ?? null;
const press = (key: string, target: Element = document.body, init: KeyboardEventInit = {}) =>
  fireEvent.keyDown(target, { key, ...init });
/** The side panel accepts every tab, as a real host with a panel does. */
const PANEL_OPEN = { experimental_panel: { openTab: () => true } };
const CHAT_TAB = { id: "chat", context: { kind: "nav-panel", panelId: "home" }, availability: "action" };

describe("registration", () => {
  it("adds one Home destination with a badge and no sidebar, in place of the global Inbox page", () => {
    const visible = app.navPanels.filter((candidate) => !candidate.experimental_hideFromNavigation);
    expect(visible.map((candidate) => candidate.path)).toEqual(["home"]);
    expect(panel).toMatchObject({ id: "home", title: "Home", icon: "Home", path: "home" });
    expect(panel.experimental_useBadge).toBeTypeOf("function");
    expect(panel.experimental_sidebar).toBeUndefined();
  });

  it("adds a Chat action tab to Home's side panel, always visible", () => {
    expect(app.tabs).toHaveLength(1);
    expect(app.tabs[0]).toMatchObject({
      ...CHAT_TAB,
      title: "Chat",
      icon: "MessageSquare",
      layout: "flush",
    });
    expect(app.tabs[0]!.useVisible).toBeUndefined();
  });

  it("shows the thread's chat in the tab, and a hint with no thread", () => {
    const tab = { component: app.tabs[0]!.component as never };
    renderSlot(tab, { subPath: "", params: { threadId: "thr_b" } } as never);
    const chat = screen.getByTestId("bb-thread-chat");
    expect(chat.dataset.threadId).toBe("thr_b");
    expect(chat.dataset.variant).toBe("compact");
    expect(chat.dataset.layout).toBe("contained");
    cleanup();

    renderSlot(tab, { subPath: "", params: null } as never);
    expect(screen.queryByTestId("bb-thread-chat")).toBeNull();
    expect(screen.getByTestId("home-chat-tab-empty").textContent).toContain("Side chat");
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
      "Ship it now?1h",
      "Pick a database1h",
      "Deploy to staging?1h",
      "Rotate the API key1h",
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

  it("shows where detection stands", async () => {
    renderHome({
      rpc: rpcFor(overview({ detection: { enabled: false, reason: "no OpenAI API key set", model: "m" } })),
    });
    expect((await screen.findByTestId("home-detection")).textContent).toBe(
      "Final replies are not scanned for asks: no OpenAI API key set.",
    );
  });

  it("lists snoozed items, collapsed, and wakes one", async () => {
    const snoozed = item({
      id: "inb_later",
      question: "Look at the logs",
      status: "snoozed",
      snoozedUntil: NOW + 3 * 60 * MINUTE,
    });
    const slot = renderHome({ rpc: rpcFor(overview({ snoozed: [snoozed] })) });
    const group = await screen.findByTestId("home-snoozed");
    expect(within(group).queryByText("Look at the logs")).toBeNull();
    fireEvent.click(within(group).getByRole("button", { name: /Snoozed \(1\)/ }));
    fireEvent.click(within(group).getByRole("button", { name: "Wake now" }));
    await waitFor(() => expect(callsTo(slot, "home_unsnooze")).toEqual([{ id: "inb_later" }]));
    await waitFor(() => expect(screen.getByRole("article", { name: "Look at the logs" })).toBeTruthy());
    expect(screen.queryByTestId("home-snoozed")).toBeNull();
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

  it("opens the item's thread inbox and marks the item read", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    fireEvent.click(within(card("Ship it now?")).getByRole("button", { name: "Thread inbox" }));
    expect(slot.inspection.navigateCalls.at(-1)).toEqual({
      method: "toPluginPanel",
      path: "thread",
      options: { subPath: "thr_a" },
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

describe("card footer", () => {
  it("puts the answers on the left and the same four icon tools on the right of every card", async () => {
    renderHome();
    const cards = await screen.findAllByTestId("home-card");
    for (const article of cards) {
      const tools = within(article).getByTestId("home-card-tools");
      const buttons = within(tools).getAllByRole("button");
      expect(buttons.map((it) => it.getAttribute("aria-label"))).toEqual(["Reply", "Side chat", "Thread inbox", "Open chat"]);
      expect(buttons.map((it) => it.getAttribute("title"))).toEqual([
        "Reply (r)",
        "Side chat (p)",
        "Thread inbox: every item of this thread, with all actions",
        "Open chat (o)",
      ]);
      // Icon only: no visible text.
      expect(tools.textContent).toBe("");
    }
    const options = within(card("Ship it now?")).getByRole("button", { name: "Yes, ship" }).parentElement!;
    expect(options.contains(within(card("Ship it now?")).getByTestId("home-card-tools"))).toBe(false);
  });

  it("tints Reply while the reply box is open", async () => {
    renderHome();
    await screen.findAllByTestId("home-card");
    const reply = within(card("Ship it now?")).getByRole("button", { name: "Reply" });
    expect(reply.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(reply);
    expect(reply.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(reply);
    expect(screen.queryByTestId("home-reply-box")).toBeNull();
  });
});

describe("keyboard", () => {
  it("moves the active card with j/k and the arrow keys, and marks it read", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    expect(activeCard()).toBeNull();

    press("j");
    expect(activeCard()).toBe("Ship it now?");
    await waitFor(() => expect(callsTo(slot, "home_mark_read")).toEqual([{ id: "inb_decide" }]));
    expect(
      screen.getAllByTestId("home-checklist-item")[0]!.getAttribute("aria-current"),
    ).toBe("true");

    press("j");
    expect(activeCard()).toBe("Pick a database");
    press("ArrowDown");
    press("ArrowDown");
    press("ArrowDown");
    expect(activeCard()).toBe("Rotate the API key");
    press("k");
    expect(activeCard()).toBe("Deploy to staging?");
    press("ArrowUp");
    expect(activeCard()).toBe("Pick a database");
  });

  it("dismisses the active card with e and moves to the next, or the one above at the end", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    press("j");
    press("j");
    press("e");
    await waitFor(() => expect(callsTo(slot, "home_dismiss")).toEqual([{ id: "inb_card" }]));
    await waitFor(() => expect(screen.queryByRole("article", { name: "Pick a database" })).toBeNull());
    expect(activeCard()).toBe("Deploy to staging?");

    press("j");
    expect(activeCard()).toBe("Rotate the API key");
    press("e");
    await waitFor(() => expect(screen.queryByRole("article", { name: "Rotate the API key" })).toBeNull());
    expect(activeCard()).toBe("Deploy to staging?");
  });

  it("opens the reply box with r; Escape closes it, then clears the active card", async () => {
    renderHome();
    await screen.findAllByTestId("home-card");
    press("j");
    press("r");
    const box = within(card("Ship it now?")).getByTestId("home-reply-box");
    const input = within(box).getByRole("textbox", { name: "Reply" });
    expect(document.activeElement).toBe(input);

    press("Escape", input);
    expect(screen.queryByTestId("home-reply-box")).toBeNull();
    expect(activeCard()).toBe("Ship it now?");
    press("Escape");
    expect(activeCard()).toBeNull();
  });

  it("opens the full thread with o and the side chat with p", async () => {
    const slot = renderHome(PANEL_OPEN);
    await screen.findAllByTestId("home-card");
    press("j");
    press("o");
    expect(slot.inspection.navigateCalls.at(-1)).toEqual({
      method: "toThread",
      threadId: "thr_a",
      options: { messageSeq: 42 },
    });
    press("j");
    press("p");
    expect(slot.inspection.experimental_panelCalls).toEqual([
      {
        method: "openTab",
        options: { tab: CHAT_TAB, params: { threadId: "thr_b" }, title: "Storage spike" },
      },
    ]);
  });

  it("ignores keys typed in a text field, with a modifier, in an open menu, or in another page", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");

    press("j", screen.getByTestId("bb-new-thread-composer-input"));
    press("j", document.body, { metaKey: true });
    press("j", document.body, { ctrlKey: true });
    expect(activeCard()).toBeNull();

    const inbox = document.createElement("div");
    inbox.setAttribute("data-inbox-pane", "");
    const inboxButton = document.createElement("button");
    inbox.append(inboxButton);
    document.body.append(inbox);
    press("j", inboxButton);
    inbox.remove();
    expect(activeCard()).toBeNull();

    press("j");
    fireEvent.click(within(card("Ship it now?")).getByRole("button", { name: "Snooze" }));
    expect(screen.getByRole("menu")).toBeTruthy();
    press("e");
    press("j");
    expect(activeCard()).toBe("Ship it now?");
    expect(callsTo(slot, "home_dismiss")).toEqual([]);
  });
});

describe("reply", () => {
  it("sends a tool item's reply as text with Cmd/Ctrl+Enter", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    const decide = card("Deploy to staging?");
    fireEvent.click(within(decide).getByRole("button", { name: "Reply" }));
    const input = within(decide).getByRole("textbox", { name: "Reply" });
    fireEvent.change(input, { target: { value: "  Yes, after lunch  " } });
    press("Enter", input, { ctrlKey: true });
    await waitFor(() =>
      expect(callsTo(slot, "home_answer")).toEqual([{ id: "inb_approve", text: "Yes, after lunch" }]),
    );
    await waitFor(() => expect(screen.queryByRole("article", { name: "Deploy to staging?" })).toBeNull());
  });

  it("sends a one-decision card's reply as that decision's text answer", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    const db = card("Pick a database");
    fireEvent.click(within(db).getByRole("button", { name: "Reply" }));
    fireEvent.change(within(db).getByRole("textbox", { name: "Reply" }), {
      target: { value: "DuckDB" },
    });
    fireEvent.click(within(db).getByRole("button", { name: "Send" }));
    await waitFor(() =>
      expect(callsTo(slot, "home_answer")).toEqual([{ id: "inb_card", answers: [{ text: "DuckDB" }] }]),
    );
  });

  it("keeps the text and shows a toast when the send fails", async () => {
    const slot = renderHome({
      rpc: {
        ...rpcFor(),
        home_answer: () => {
          throw new Error("The Inbox could not do that: gone");
        },
      },
    });
    await screen.findAllByTestId("home-card");
    const todo = card("Rotate the API key");
    fireEvent.click(within(todo).getByRole("button", { name: "Reply" }));
    const input = within(todo).getByRole("textbox", { name: "Reply" }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Done on my side" } });
    fireEvent.click(within(todo).getByRole("button", { name: "Send" }));
    await waitFor(() => expect(slot.inspection.experimental_errorToasts).toHaveLength(1));
    expect(input.value).toBe("Done on my side");
    expect(within(card("Rotate the API key")).getByRole("button", { name: "Send" })).toHaveProperty(
      "disabled",
      false,
    );
  });

  it("offers no reply on a card with several decisions", async () => {
    const decision = ITEMS.card.card!.decisions[0]!;
    const multi = item({
      id: "inb_multi",
      question: "Two choices",
      source: "card",
      card: { interactionId: "pint_2", headline: "Two choices", decisions: [decision, decision] },
    });
    renderHome({ rpc: rpcFor(overview({ open: [multi] })) });
    await screen.findAllByTestId("home-card");
    // The slot stays, so the three tools never move; it says where to reply.
    const reply = within(card("Two choices")).getByRole("button", { name: "Reply" });
    expect(reply).toHaveProperty("disabled", true);
    expect(reply.getAttribute("title")).toBe("Reply in side chat for multi-question cards");
    press("j");
    press("r");
    expect(screen.queryByTestId("home-reply-box")).toBeNull();
  });
});

describe("reject", () => {
  it("rejects with a reason, confirms, and moves to the next card", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    press("j");
    const decide = card("Ship it now?");
    fireEvent.click(within(decide).getByRole("button", { name: "Reject (not an inbox item)" }));
    const box = within(decide).getByTestId("home-reject-box");
    expect(box.textContent).toContain("Why should this not be in the inbox?");
    expect(box.textContent).toContain("The agent and detection learn from the reason.");
    const input = within(box).getByRole("textbox", { name: "Reason to reject" });
    expect(input.getAttribute("maxlength")).toBe("500");
    expect(input.getAttribute("placeholder")).toBe("For example: a status report, not a question for me");
    expect(document.activeElement).toBe(input);
    expect(within(box).getByRole("button", { name: "Reject" })).toHaveProperty("disabled", true);

    fireEvent.change(input, { target: { value: " Just a status report " } });
    press("Enter", input, { metaKey: true });
    await waitFor(() =>
      expect(callsTo(slot, "home_reject")).toEqual([{ id: "inb_decide", reason: "Just a status report" }]),
    );
    await waitFor(() => expect(screen.queryByRole("article", { name: "Ship it now?" })).toBeNull());
    expect(screen.getByTestId("home-flash").textContent).toBe("Rejected; the inbox learns from the reason");
    expect(activeCard()).toBe("Pick a database");
  });

  it("explains that detection learns, for a detected item, and Reply closes the box", async () => {
    renderHome({ rpc: rpcFor(overview({ open: [item({ source: "detected" })] })) });
    await screen.findAllByTestId("home-card");
    const detected = card("Ship it now?");
    fireEvent.click(within(detected).getByRole("button", { name: "Reject (not an inbox item)" }));
    expect(within(detected).getByTestId("home-reject-box").textContent).toContain(
      "Detection learns from the reason.",
    );
    fireEvent.click(within(detected).getByRole("button", { name: "Reply" }));
    expect(screen.queryByTestId("home-reject-box")).toBeNull();
    expect(screen.getByTestId("home-reply-box")).toBeTruthy();
  });
});

describe("side chat", () => {
  it("opens a card's thread in the side panel and marks it read", async () => {
    const slot = renderHome(PANEL_OPEN);
    await screen.findAllByTestId("home-card");
    fireEvent.click(within(card("Ship it now?")).getByRole("button", { name: "Side chat" }));
    expect(slot.inspection.experimental_panelCalls).toEqual([
      { method: "openTab", options: { tab: CHAT_TAB, params: { threadId: "thr_a" }, title: "Fix login" } },
    ]);
    await waitFor(() => expect(callsTo(slot, "home_mark_read")).toEqual([{ id: "inb_decide" }]));
  });

  it("opens a moving thread in the side panel", async () => {
    const slot = renderHome(PANEL_OPEN);
    fireEvent.click(await screen.findByTestId("home-moving-side-chat"));
    expect(slot.inspection.experimental_panelCalls).toEqual([
      { method: "openTab", options: { tab: CHAT_TAB, params: { threadId: "thr_run" }, title: "Refactor auth" } },
    ]);
    expect(slot.inspection.navigateCalls).toEqual([]);
  });

  it("shows a toast when the host has no side panel", async () => {
    const slot = renderHome({ experimental_panel: { openTab: () => false } });
    await screen.findAllByTestId("home-card");
    fireEvent.click(within(card("Ship it now?")).getByRole("button", { name: "Side chat" }));
    expect(slot.inspection.experimental_errorToasts).toHaveLength(1);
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
  const base = { snoozedCount: 0, runningCount: 0 };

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

  it("handles an empty inbox and snoozed items", () => {
    expect(summarize({ ...base, open: [] }).hint).toBeNull();
    expect(summarize({ ...base, open: [], snoozedCount: 1 }).hint).toBe(
      "1 item is snoozed for later.",
    );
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

describe("request age", () => {
  const DAY = 24 * 60 * MINUTE;
  const now = new Date(2026, 11, 15, 12, 0).getTime();

  it("shows one short unit, then the date after eight weeks", () => {
    expect(age(now - 30_000, now)).toBe("now");
    expect(age(now + MINUTE, now)).toBe("now");
    expect(age(now - 4 * MINUTE, now)).toBe("4m");
    expect(age(now - 119 * MINUTE, now)).toBe("1h");
    expect(age(now - 23 * 60 * MINUTE, now)).toBe("23h");
    expect(age(now - DAY, now)).toBe("1d");
    expect(age(now - 6 * DAY, now)).toBe("6d");
    expect(age(now - 7 * DAY, now)).toBe("1w");
    expect(age(now - 55 * DAY, now)).toBe("7w");
    expect(age(new Date(2026, 9, 3, 9, 0).getTime(), now)).toBe("Oct 3");
    expect(age(new Date(2025, 9, 3, 9, 0).getTime(), now)).toBe("Oct 3, 2025");
  });

  it("gives the full date and time on hover", () => {
    expect(askedTitle(new Date(2026, 11, 8, 14, 5).getTime())).toBe(
      "Asked Tuesday, December 8, 2026 at 2:05 PM",
    );
  });

  it("shows on each card header, with the full date as its title", async () => {
    renderHome();
    const header = (await screen.findAllByTestId("home-card"))[0]!.querySelector("header")!;
    const label = within(header).getByTestId("home-age");
    expect(label.textContent).toBe("1h");
    expect(label.getAttribute("title")).toBe(askedTitle(NOW - 60 * MINUTE));
  });
});
