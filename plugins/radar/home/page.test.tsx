// @vitest-environment jsdom

import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { HomeItem, Overview } from "./contract";
import { resetHomeStore } from "./use-home";
import {
  ALL_TAB,
  age,
  askedTitle,
  choicesFor,
  clip,
  closedTodayCount,
  dayLine,
  greetingFor,
  NO_PROJECT_TAB,
  primaryFor,
  projectTabs,
  splitClosed,
  summarize,
} from "./lib";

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
    closed: [CLOSED],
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
      closed: closed ? [{ ...closed, status: "closed", closedAt: Date.now() }, ...view.closed] : view.closed,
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
    home_dismiss_many: (input: unknown) => {
      const ids = (input as { ids: string[] }).ids;
      for (const id of ids) close({ id });
      return { resolved: ids.length, failed: [] };
    },
    home_reopen: (input: unknown) => {
      const id = (input as { id: string }).id;
      const reopened = view.closed.find((it) => it.id === id);
      view = {
        ...view,
        open: reopened ? [{ ...reopened, status: "open", closedAt: null, closeReason: null }, ...view.open] : view.open,
        closed: view.closed.filter((it) => it.id !== id),
      };
      return { ok: true };
    },
    home_reject: close,
    home_close: close,
    home_hand_to_parent: close,
    home_steer: () => ({ ok: true }),
    home_timeline: () => ({
      messages: [{ seq: 40, at: NOW - 70 * MINUTE, text: "I ran the tests. All pass." }],
    }),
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
    expect(screen.getByTestId("home-chat-tab-empty").textContent).toContain("Open chat beside");
  });
});

describe("page layout", () => {
  it("shows the greeting, the headline, New chat, the tabs, and the cards", async () => {
    renderHome();

    expect(await screen.findAllByTestId("home-card")).toHaveLength(4);
    expect(
      screen.getByRole("heading", { level: 1, name: new RegExp(greetingFor(new Date().getHours())) }),
    ).toBeTruthy();
    expect(screen.getByTestId("home-headline").textContent).toBe(
      "Four things need you.2 decisions, 1 approval, and 1 to-do. 1 thread is working.",
    );
    expect(screen.getByTestId("home-new-chat")).toBeTruthy();
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["All4", "web4"]);

    // The old checklist, moving list, and composer are gone.
    expect(screen.queryByTestId("home-checklist-item")).toBeNull();
    expect(screen.queryByTestId("home-moving-thread")).toBeNull();
    expect(screen.queryByTestId("bb-new-thread-composer-input")).toBeNull();

    const decide = card("Ship it now?");
    expect(within(decide).getByText("web")).toBeTruthy();
    expect(within(decide).getByText("Fix login")).toBeTruthy();
    expect(within(decide).getByTestId("home-summary").textContent).toBe("The tests pass on CI.");
  });

  it("opens a new chat in the current tab's project", async () => {
    const open = [item({ id: "inb_x", projectId: "p2", projectName: "api" }), ...Object.values(ITEMS)];
    const slot = renderHome({ rpc: rpcFor(overview({ open })) });
    fireEvent.click(await screen.findByTestId("home-new-chat"));
    expect(slot.inspection.navigateCalls.at(-1)).toEqual({ method: "toCompose", options: { focusPrompt: true } });

    fireEvent.click(screen.getByRole("tab", { name: /api/ }));
    fireEvent.click(screen.getByTestId("home-new-chat"));
    expect(slot.inspection.navigateCalls.at(-1)).toEqual({
      method: "toCompose",
      options: { projectId: "p2", focusPrompt: true },
    });
  });

  it("filters the cards by project tab and puts extra projects in a menu", async () => {
    const extra = ["p2", "p3", "p4", "p5", "p6"].map((projectId, index) =>
      item({ id: `inb_${projectId}`, question: `Ask ${projectId}`, projectId, projectName: `proj-${index}` }),
    );
    const loose = item({ id: "inb_loose", question: "No home", projectId: null, projectName: null });
    renderHome({ rpc: rpcFor(overview({ open: [...Object.values(ITEMS), ...extra, loose] })) });

    expect(await screen.findAllByTestId("home-card")).toHaveLength(10);
    // "All", then four projects; the rest are in the "More projects" menu.
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "All10",
      "web4",
      "proj-01",
      "proj-11",
      "proj-21",
    ]);
    fireEvent.click(screen.getByRole("tab", { name: /web/ }));
    expect(screen.getAllByTestId("home-card")).toHaveLength(4);

    fireEvent.click(screen.getByRole("button", { name: "More projects" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /No project/ }));
    expect(screen.getAllByTestId("home-card").map((it) => it.getAttribute("aria-label"))).toEqual(["No home"]);
    expect(screen.getByRole("tab", { name: /No project/ }).getAttribute("aria-selected")).toBe("true");
  });

  it("stays on All when the picked project's last item closes and a new one comes", async () => {
    const api = item({ id: "inb_api", question: "Ask api", projectId: "p2", projectName: "api" });
    const rpc = rpcFor(overview({ open: [ITEMS.decide, api] }));
    // A new ask in the api project arrives with the refresh after the close.
    let closed = false;
    const later = item({ id: "inb_api2", question: "Ask api again", projectId: "p2", projectName: "api" });
    const slot = renderHome({
      rpc: {
        ...rpc,
        home_close: (input: unknown) => {
          closed = true;
          return rpc.home_close(input);
        },
        home_overview: () => {
          const view = rpc.home_overview();
          return closed ? { ...view, open: [...view.open, later] } : view;
        },
      },
    });
    fireEvent.click(await screen.findByRole("tab", { name: /api/ }));
    fireEvent.click(within(card("Ask api")).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("article", { name: "Ask api again" })).toBeTruthy());
    expect(callsTo(slot, "home_close")).toEqual([{ id: "inb_api" }]);
    expect(screen.getByRole("tab", { name: /All/ }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getAllByTestId("home-card").map((it) => it.getAttribute("aria-label"))).toEqual([
      "Ship it now?",
      "Ask api again",
    ]);
  });

  it("shows the empty state with today's closed items and working threads", async () => {
    const closed = { ...CLOSED, closedAt: Date.now() };
    renderHome({ rpc: rpcFor(overview({ open: [], closed: [closed] })) });
    const empty = await screen.findByTestId("home-empty");
    expect(empty.textContent).toContain("Nothing needs you");
    expect(empty.textContent).toContain("1 closed today · 1 thread is working.");
    expect(screen.getByTestId("home-headline").textContent).toBe("Nothing needs you.1 thread is working.");
    expect(screen.queryByTestId("home-tabs")).toBeNull();
  });

  it("lists snoozed items behind the snoozed link and wakes one", async () => {
    const snoozed = item({
      id: "inb_later",
      question: "Look at the logs",
      status: "snoozed",
      snoozedUntil: NOW + 3 * 60 * MINUTE,
    });
    const slot = renderHome({ rpc: rpcFor(overview({ snoozed: [snoozed] })) });
    const link = await screen.findByTestId("home-snoozed-link");
    expect(link.textContent).toBe("1 snoozed");
    expect(screen.queryByTestId("home-snoozed")).toBeNull();
    fireEvent.click(link);
    const list = screen.getByTestId("home-snoozed");
    expect(within(list).getByText("Look at the logs")).toBeTruthy();
    fireEvent.click(within(list).getByRole("button", { name: "Wake now" }));
    await waitFor(() => expect(callsTo(slot, "home_unsnooze")).toEqual([{ id: "inb_later" }]));
    await waitFor(() => expect(screen.getByRole("article", { name: "Look at the logs" })).toBeTruthy());
    expect(screen.queryByTestId("home-snoozed-link")).toBeNull();
  });
});

describe("card content", () => {
  it("expands measured card context without opening or resolving the card", async () => {
    const scroll = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(200);
    const client = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(60);
    try {
      const context = "The full decision context needs more than three lines. ".repeat(20);
      const slot = renderHome({ rpc: rpcFor(overview({ open: [item({ context })] })) });
      const card = (await screen.findAllByTestId("home-card"))[0]!;
      const button = within(card).getByRole("button", { name: "Read more" });
      fireEvent.keyDown(button, { key: "e" });
      fireEvent.keyDown(button, { key: "Enter" });
      fireEvent.click(button);
      expect(within(card).getByTestId("home-summary").textContent).toBe(context.trim());
      expect(within(card).getByRole("button", { name: "Show less" })).toBeTruthy();
      expect(screen.queryByTestId("home-focus")).toBeNull();
      expect(callsTo(slot, "home_dismiss")).toEqual([]);
      expect(callsTo(slot, "home_answer")).toEqual([]);
    } finally {
      scroll.mockRestore();
      client.mockRestore();
    }
  });

  it("selects the recommended option, and the primary button sends the selected one", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    const decide = card("Ship it now?");
    const yes = within(decide).getByRole("radio", { name: /Yes, ship/ });
    expect(yes.getAttribute("aria-checked")).toBe("true");
    expect(yes.textContent).toContain("Recommended");
    expect(within(decide).getByTestId("home-primary").textContent).toBe("Yes, ship");

    fireEvent.click(within(decide).getByRole("radio", { name: /Wait for QA/ }));
    expect(within(decide).getByTestId("home-primary").textContent).toBe("Wait for QA");
    fireEvent.click(within(decide).getByTestId("home-primary"));
    await waitFor(() => expect(callsTo(slot, "home_answer")).toEqual([{ id: "inb_decide", text: "Wait for QA" }]));
    await waitFor(() => expect(screen.queryByRole("article", { name: "Ship it now?" })).toBeNull());
  });

  it("answers a card with the option's index and shows what it does", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    const db = card("Pick a database");
    expect(within(db).getByRole("radio", { name: /SQLite/ }).getAttribute("aria-checked")).toBe("true");
    expect(within(db).getByText("b")).toBeTruthy();
    fireEvent.click(within(db).getByTestId("home-primary"));
    await waitFor(() =>
      expect(callsTo(slot, "home_answer")).toEqual([{ id: "inb_card", answers: [{ option: 1 }] }]),
    );
  });

  it("approves with the recommendation's text, and shows the source passage", async () => {
    const approve = { ...ITEMS.approve, excerpt: "Staging is green. Shall I deploy?" };
    const slot = renderHome({ rpc: rpcFor(overview({ open: [approve] })) });
    await screen.findAllByTestId("home-card");
    const view = card("Deploy to staging?");
    expect(within(view).getByTestId("home-excerpt").textContent).toContain("Staging is green. Shall I deploy?");
    fireEvent.click(within(view).getByRole("button", { name: /From the agent's message/ }));
    expect(slot.inspection.navigateCalls.at(-1)).toEqual({ method: "toThread", threadId: "thr_a" });

    fireEvent.click(within(view).getByTestId("home-primary"));
    await waitFor(() => expect(callsTo(slot, "home_answer")).toEqual([{ id: "inb_approve", text: "Deploy it" }]));
  });

  it("keeps Done on a to-do whose primary button answers", async () => {
    const todo = item({ id: "inb_do2", kind: "do", question: "Run the migration?", recommendation: "Run pnpm migrate" });
    const slot = renderHome({ rpc: rpcFor(overview({ open: [todo] })) });
    const view = await screen.findByRole("article", { name: "Run the migration?" });
    expect(within(view).getByTestId("home-primary").textContent).toBe("Run pnpm migrate");
    fireEvent.click(within(view).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(callsTo(slot, "home_done")).toEqual([{ id: "inb_do2" }]));
  });

  it("marks a to-do done with its primary button, and it has no separate Done", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    const todo = card("Rotate the API key");
    expect(within(todo).queryByRole("button", { name: "Done" })).toBeNull();
    fireEvent.click(within(todo).getByRole("button", { name: "Mark done" }));
    await waitFor(() => expect(callsTo(slot, "home_done")).toEqual([{ id: "inb_do" }]));
  });

  it("puts Snooze and More on the left, and Done, Steer, and the primary button on the right", async () => {
    renderHome();
    await screen.findAllByTestId("home-card");
    const footer = within(card("Ship it now?")).getByTestId("home-card-actions");
    expect(within(footer).getAllByRole("button").map((it) => it.getAttribute("aria-label") ?? it.textContent)).toEqual([
      "Yes, ship",
      "Snooze",
      "More",
      "Done",
      "Steer",
    ]);
  });
});

describe("card actions", () => {
  it("closes an item with Done", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    fireEvent.click(within(card("Ship it now?")).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(callsTo(slot, "home_close")).toEqual([{ id: "inb_decide" }]));
    await waitFor(() => expect(screen.queryByRole("article", { name: "Ship it now?" })).toBeNull());
  });

  it("steers the source thread, and the item leaves the page", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    const decide = card("Ship it now?");
    fireEvent.click(within(decide).getByRole("button", { name: "Steer" }));
    const box = within(decide).getByTestId("home-steer-box");
    expect(box.textContent).toContain("Sends to “Fix login”. The item closes as answered.");
    const input = within(box).getByRole("textbox", { name: "Steer" });
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "  Run the smoke test first.  " } });
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });

    await waitFor(() =>
      expect(callsTo(slot, "home_steer")).toEqual([{ id: "inb_decide", text: "Run the smoke test first." }]),
    );
    await waitFor(() => expect(screen.queryByTestId("home-steer-box")).toBeNull());
    expect(screen.getByTestId("home-flash").textContent).toBe("Sent to Fix login");
  });

  it("keeps the steer text and shows a toast when the send fails", async () => {
    const slot = renderHome({
      rpc: {
        ...rpcFor(),
        home_steer: () => {
          throw new Error("gone");
        },
      },
    });
    await screen.findAllByTestId("home-card");
    fireEvent.click(within(card("Ship it now?")).getByRole("button", { name: "Steer" }));
    const input = screen.getByRole("textbox", { name: "Steer" }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Wait" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(slot.inspection.experimental_errorToasts).toHaveLength(1));
    expect(input.value).toBe("Wait");
  });

  it("hides an item with Don't show again and a reason", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    const db = card("Pick a database");
    fireEvent.click(within(db).getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Don't show again" }));
    const box = within(db).getByTestId("home-reject-box");
    expect(box.textContent).toContain("The agent and detection learn from the reason.");
    fireEvent.change(within(box).getByRole("textbox", { name: "Reason" }), { target: { value: "A status report" } });
    fireEvent.click(within(box).getByRole("button", { name: "Don't show again" }));

    await waitFor(() => expect(callsTo(slot, "home_reject")).toEqual([{ id: "inb_card", reason: "A status report" }]));
    await waitFor(() => expect(screen.queryByRole("article", { name: "Pick a database" })).toBeNull());
    expect(screen.getByTestId("home-flash").textContent).toBe("Hidden; detection learns from the reason");
  });

  it("resolves an item from the More menu with E, and Don't show again has no key", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    const db = card("Pick a database");
    fireEvent.click(within(db).getByRole("button", { name: "More" }));
    const resolved = screen.getByRole("menuitem", { name: /Already resolved/ });
    expect(resolved.textContent).toContain("E");
    expect(screen.getByRole("menuitem", { name: "Don't show again" }).querySelector("kbd")).toBeNull();
    fireEvent.click(resolved);
    await waitFor(() => expect(callsTo(slot, "home_dismiss")).toEqual([{ id: "inb_card" }]));
    expect(callsTo(slot, "home_reject")).toEqual([]);
  });

  it("explains that detection learns, for a detected item", async () => {
    renderHome({ rpc: rpcFor(overview({ open: [item({ source: "detected" })] })) });
    await screen.findAllByTestId("home-card");
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Don't show again" }));
    expect(screen.getByTestId("home-reject-box").textContent).toContain(
      "Why should this not show here? Detection learns from the reason.",
    );
  });

  it("hands an item to the parent thread, only when it has one", async () => {
    const open = [{ ...ITEMS.decide, parentThreadId: "thr_parent" }, ITEMS.card];
    const slot = renderHome({ rpc: rpcFor(overview({ open })) });
    await screen.findAllByTestId("home-card");
    fireEvent.click(within(card("Pick a database")).getByRole("button", { name: "More" }));
    expect(screen.queryByRole("menuitem", { name: "Hand to parent thread" })).toBeNull();
    press("Escape");
    fireEvent.click(within(card("Ship it now?")).getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Hand to parent thread" }));
    await waitFor(() => expect(callsTo(slot, "home_hand_to_parent")).toEqual([{ id: "inb_decide" }]));
    await waitFor(() => expect(screen.queryByRole("article", { name: "Ship it now?" })).toBeNull());
  });

  it("snoozes until tomorrow morning from the Snooze menu", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    fireEvent.click(within(card("Ship it now?")).getByRole("button", { name: "Snooze" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Tomorrow morning/ }));
    await waitFor(() => expect(callsTo(slot, "home_snooze")).toHaveLength(1));
    const { until } = callsTo(slot, "home_snooze")[0] as { until: number };
    const wake = new Date(until);
    expect([wake.getHours(), wake.getMinutes()]).toEqual([9, 0]);
    await waitFor(() => expect(screen.getByTestId("home-snoozed-link").textContent).toBe("1 snoozed"));
  });

  it("opens the thread at the source message and the side chat from More", async () => {
    const slot = renderHome(PANEL_OPEN);
    await screen.findAllByTestId("home-card");
    fireEvent.click(within(card("Ship it now?")).getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Open thread/ }));
    expect(slot.inspection.navigateCalls.at(-1)).toEqual({
      method: "toThread",
      threadId: "thr_a",
      options: { messageSeq: 42 },
    });
    await waitFor(() => expect(callsTo(slot, "home_mark_read")).toEqual([{ id: "inb_decide" }]));

    fireEvent.click(within(card("Pick a database")).getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Open chat beside/ }));
    expect(slot.inspection.experimental_panelCalls).toEqual([
      { method: "openTab", options: { tab: CHAT_TAB, params: { threadId: "thr_b" }, title: "Storage spike" } },
    ]);
  });

  it("shows a toast when the host has no side panel", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    fireEvent.click(within(card("Ship it now?")).getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Open chat beside/ }));
    await waitFor(() => expect(slot.inspection.experimental_errorToasts).toHaveLength(1));
  });

  it("keeps the card and shows a toast when the Inbox refuses", async () => {
    const slot = renderHome({
      rpc: {
        ...rpcFor(),
        home_close: () => {
          throw new Error("The Inbox could not do that: gone");
        },
      },
    });
    await screen.findAllByTestId("home-card");
    fireEvent.click(within(card("Ship it now?")).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(slot.inspection.experimental_errorToasts).toHaveLength(1));
    expect(card("Ship it now?")).toBeTruthy();
  });
});

describe("keyboard on Home", () => {
  it("moves the active card with j/k and the arrow keys, and marks it read", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    expect(activeCard()).toBeNull();

    press("j");
    expect(activeCard()).toBe("Ship it now?");
    await waitFor(() => expect(callsTo(slot, "home_mark_read")).toEqual([{ id: "inb_decide" }]));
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

  it("marks the active card already resolved with e and moves to the next", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    press("j");
    press("j");
    press("e");
    await waitFor(() => expect(callsTo(slot, "home_dismiss")).toEqual([{ id: "inb_card" }]));
    await waitFor(() => expect(screen.queryByRole("article", { name: "Pick a database" })).toBeNull());
    expect(activeCard()).toBe("Deploy to staging?");
  });

  it("opens the steer box with r; Escape closes it, then clears the active card", async () => {
    renderHome();
    await screen.findAllByTestId("home-card");
    press("j");
    press("r");
    const input = within(card("Ship it now?")).getByRole("textbox", { name: "Steer" });
    expect(document.activeElement).toBe(input);
    press("Escape", input);
    expect(screen.queryByTestId("home-steer-box")).toBeNull();
    expect(activeCard()).toBe("Ship it now?");
    press("Escape");
    expect(activeCard()).toBeNull();
  });

  it("opens the focus view with Enter", async () => {
    renderHome();
    await screen.findAllByTestId("home-card");
    press("j");
    press("Enter");
    expect((await screen.findByTestId("home-focus-title")).textContent).toBe("Ship it now?");
  });

  it("ignores keys in a text field, with a modifier, in an open menu, or in another page", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");

    press("j", document.body, { metaKey: true });
    press("j", document.body, { ctrlKey: true });
    expect(activeCard()).toBeNull();

    const other = document.createElement("div");
    other.setAttribute("data-inbox-pane", "");
    const otherButton = document.createElement("button");
    other.append(otherButton);
    document.body.append(other);
    press("j", otherButton);
    other.remove();
    expect(activeCard()).toBeNull();

    press("j");
    press("r");
    press("j", screen.getByRole("textbox", { name: "Steer" }));
    expect(activeCard()).toBe("Ship it now?");

    fireEvent.click(within(card("Ship it now?")).getByRole("button", { name: "Snooze" }));
    expect(screen.getByRole("menu")).toBeTruthy();
    press("e");
    expect(callsTo(slot, "home_dismiss")).toEqual([]);
  });
});

describe("resolve the other items of a thread", () => {
  const offer = () => screen.queryByTestId("home-bulk-offer");

  it("offers the thread's other open items after a resolve and resolves them with no message", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    press("j");
    press("e");
    await waitFor(() => expect(offer()?.textContent).toContain("Resolve the other 2 items from Fix login?"));
    fireEvent.click(screen.getByTestId("home-bulk-offer-accept"));
    await waitFor(() => expect(callsTo(slot, "home_dismiss_many")).toEqual([{ ids: ["inb_approve", "inb_do"] }]));
    await waitFor(() => expect(screen.getAllByTestId("home-card").map((it) => it.getAttribute("aria-label"))).toEqual([
      "Pick a database",
    ]));
    expect(offer()).toBeNull();
    expect((await screen.findByTestId("home-flash")).textContent).toContain("Resolved 2 items");
    for (const method of ["home_answer", "home_steer", "home_done", "home_close", "home_hand_to_parent"]) {
      expect(callsTo(slot, method)).toEqual([]);
    }
  });

  it("accepts with Shift+E and closes with Escape", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    fireEvent.click(within(card("Rotate the API key")).getAllByRole("button", { name: "Mark done" })[0]!);
    await waitFor(() => expect(offer()?.textContent).toContain("the other 2 items"));
    press("Escape");
    expect(offer()).toBeNull();
    expect(callsTo(slot, "home_dismiss_many")).toEqual([]);

    press("j");
    press("e");
    await waitFor(() => expect(offer()?.textContent).toContain("Resolve the other item from Fix login?"));
    press("E", document.body, { shiftKey: true });
    await waitFor(() => expect(callsTo(slot, "home_dismiss_many")).toEqual([{ ids: ["inb_approve"] }]));
  });

  it("sends more than 100 items in batches of 100", async () => {
    const many = Array.from({ length: 102 }, (_, index) =>
      item({ id: `inb_m${index}`, question: `Question ${index}?`, readAt: NOW - MINUTE }));
    const slot = renderHome({ rpc: rpcFor(overview({ open: many })) });
    await screen.findAllByTestId("home-card");
    press("j");
    press("e");
    await waitFor(() => expect(offer()?.textContent).toContain("the other 101 items"));
    press("E", document.body, { shiftKey: true });
    await waitFor(() => expect(callsTo(slot, "home_dismiss_many")).toHaveLength(2));
    const [first, second] = callsTo(slot, "home_dismiss_many") as { ids: string[] }[];
    expect(first!.ids).toHaveLength(100);
    expect(second!.ids).toHaveLength(1);
    expect((await screen.findByTestId("home-flash")).textContent).toContain("Resolved 101 items");
  });

  it("makes no offer when the thread has no other open item", async () => {
    const slot = renderHome();
    await screen.findAllByTestId("home-card");
    press("j");
    press("j");
    press("e");
    await waitFor(() => expect(callsTo(slot, "home_dismiss")).toEqual([{ id: "inb_card" }]));
    await waitFor(() => expect(screen.queryByRole("article", { name: "Pick a database" })).toBeNull());
    expect(offer()).toBeNull();
    press("E", document.body, { shiftKey: true });
    expect(callsTo(slot, "home_dismiss_many")).toEqual([]);
  });

  it("offers from the focus view and moves on past the resolved items", async () => {
    const slot = renderHome();
    fireEvent.click((await screen.findAllByTestId("home-card-title"))[0]!);
    fireEvent.click(screen.getByRole("button", { name: /Already resolved/ }));
    await waitFor(() => expect(offer()).toBeTruthy());
    fireEvent.click(screen.getByTestId("home-bulk-offer-accept"));
    await waitFor(() => expect(callsTo(slot, "home_dismiss_many")).toEqual([{ ids: ["inb_approve", "inb_do"] }]));
    await waitFor(() => expect(screen.getByTestId("home-focus-title").textContent).toBe("Pick a database"));
  });
});

describe("focus view", () => {
  const RUNNING_A = {
    ...SIDEBAR,
    threads: [sidebarThread({ id: "thr_a", displayTitle: "Fix login" })],
  };

  it("opens from a card title with the lists, the timeline, and the actions", async () => {
    const slot = renderHome({ sidebarThreads: RUNNING_A });
    fireEvent.click((await screen.findAllByTestId("home-card-title"))[0]!);

    const view = screen.getByTestId("home-focus");
    expect(within(view).getByTestId("home-focus-title").textContent).toBe("Ship it now?");
    await waitFor(() => expect(callsTo(slot, "home_mark_read")).toEqual([{ id: "inb_decide" }]));
    expect(callsTo(slot, "home_timeline")).toEqual([{ id: "inb_decide" }]);

    // Needs you / In progress / Closed, with counts. CLOSED was answered and thr_a runs.
    const list = within(view).getByTestId("home-focus-list");
    expect(within(list).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Needs you4",
      "In progress1",
      "Closed0",
    ]);
    expect(within(list).getAllByTestId("home-focus-row")).toHaveLength(4);
    expect(within(list).getAllByTestId("home-focus-row")[0]!.getAttribute("aria-current")).toBe("true");

    const timeline = within(view).getByTestId("home-timeline");
    expect(await within(timeline).findByText("I ran the tests. All pass.")).toBeTruthy();
    expect(timeline.textContent).toContain("Waiting on you");
    expect(within(timeline).getByRole("radio", { name: /Yes, ship/ }).getAttribute("aria-checked")).toBe("true");
    expect(within(view).getByTestId("home-focus-primary").textContent).toBe("Yes, ship");
    expect(within(view).getByRole("button", { name: /Already resolved/ })).toBeTruthy();
    expect(within(view).getByRole("button", { name: /^Done$/ })).toBeTruthy();
    expect(within(view).getByTestId("home-focus-steer").getAttribute("placeholder")).toBe("Steer “Fix login”…");
  });

  it("moves with j/k and the buttons, and goes back with Escape", async () => {
    renderHome();
    fireEvent.click((await screen.findAllByTestId("home-card-title"))[0]!);
    const title = () => screen.getByTestId("home-focus-title").textContent;
    press("j");
    expect(title()).toBe("Pick a database");
    press("ArrowDown");
    expect(title()).toBe("Deploy to staging?");
    press("k");
    expect(title()).toBe("Pick a database");
    fireEvent.click(screen.getByRole("button", { name: "Next (j)" }));
    expect(title()).toBe("Deploy to staging?");
    fireEvent.click(screen.getByRole("button", { name: "Previous (k)" }));
    expect(title()).toBe("Pick a database");

    press("Escape");
    expect(screen.queryByTestId("home-focus")).toBeNull();
    expect(screen.getAllByTestId("home-card")).toHaveLength(4);
  });

  it("archives from the top bar and moves on to the next item", async () => {
    const slot = renderHome();
    fireEvent.click((await screen.findAllByTestId("home-card-title"))[0]!);
    fireEvent.click(screen.getByRole("button", { name: /Already resolved/ }));
    await waitFor(() => expect(callsTo(slot, "home_dismiss")).toEqual([{ id: "inb_decide" }]));
    await waitFor(() => expect(screen.getByTestId("home-focus-title").textContent).toBe("Pick a database"));
  });

  it("marks a to-do done from the top bar", async () => {
    const slot = renderHome();
    fireEvent.click((await screen.findAllByTestId("home-card-title"))[3]!);
    // The top bar and the to-do's primary button both say "Mark done".
    const [topBar, primary] = screen.getAllByRole("button", { name: "Mark done" });
    expect(primary).toBe(screen.getByTestId("home-focus-primary"));
    fireEvent.click(topBar!);
    await waitFor(() => expect(callsTo(slot, "home_done")).toEqual([{ id: "inb_do" }]));
  });

  it("steers from the docked box with Cmd+Enter, and the focus moves on", async () => {
    const slot = renderHome();
    fireEvent.click((await screen.findAllByTestId("home-card-title"))[0]!);
    press("r");
    const input = screen.getByTestId("home-focus-steer") as HTMLTextAreaElement;
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "Ship after lunch" } });
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    await waitFor(() => expect(callsTo(slot, "home_steer")).toEqual([{ id: "inb_decide", text: "Ship after lunch" }]));
    await waitFor(() => expect(screen.getByTestId("home-focus-title").textContent).not.toBe("Ship it now?"));
  });

  it("closes the reason box with Escape from its buttons, and stays in the focus view", async () => {
    renderHome();
    fireEvent.click((await screen.findAllByTestId("home-card-title"))[0]!);
    fireEvent.click(screen.getByRole("button", { name: "Don't show again" }));
    const box = screen.getByTestId("home-reject-box");
    press("Escape", within(box).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("home-reject-box")).toBeNull();
    expect(screen.getByTestId("home-focus")).toBeTruthy();
  });

  it("shows a closed item with its answer and no actions", async () => {
    const answered = { ...CLOSED, answer: "Call it radar" };
    renderHome({ rpc: rpcFor(overview({ closed: [answered] })) });
    await screen.findAllByTestId("home-card");
    fireEvent.click(screen.getAllByTestId("home-card-title")[0]!);
    fireEvent.click(screen.getByRole("tab", { name: /Closed/ }));

    expect(screen.getByTestId("home-focus-title").textContent).toBe("Rename the repo");
    expect(screen.getByTestId("home-timeline").textContent).toContain("You answered: Call it radar");
    expect(screen.queryByText("Waiting on you")).toBeNull();
    expect(screen.queryByTestId("home-focus-steer")).toBeNull();
    expect(screen.queryByRole("button", { name: /Already resolved/ })).toBeNull();
  });
});

describe("reopen", () => {
  it("reopens an item that was answered in the thread", async () => {
    const auto = { ...CLOSED, closeReason: "answered-in-thread", answer: "Ja" };
    const slot = renderHome({ rpc: rpcFor(overview({ closed: [auto] })) });
    await screen.findAllByTestId("home-card");
    fireEvent.click(screen.getAllByTestId("home-card-title")[0]!);
    fireEvent.click(screen.getByRole("tab", { name: /Closed/ }));
    expect(screen.getByTestId("home-focus-title").textContent).toBe("Rename the repo");
    fireEvent.click(screen.getByTestId("home-focus-reopen"));
    await waitFor(() => expect(callsTo(slot, "home_reopen")).toEqual([{ id: "inb_closed" }]));
    await waitFor(() => expect(screen.queryByTestId("home-focus-reopen")).toBeNull());
  });

  it("shows no Reopen button for an item the user answered", async () => {
    renderHome();
    await screen.findAllByTestId("home-card");
    fireEvent.click(screen.getAllByTestId("home-card-title")[0]!);
    fireEvent.click(screen.getByRole("tab", { name: /Closed/ }));
    expect(screen.getByTestId("home-focus-title").textContent).toBe("Rename the repo");
    expect(screen.queryByTestId("home-focus-reopen")).toBeNull();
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

describe("headline text", () => {
  const open = (kind: string) => ({ kind });

  it("counts the asks by kind in whole words, and the working threads", () => {
    const items = [
      ...Array.from({ length: 4 }, () => open("decide")),
      open("approve"),
      open("do"),
      open("do"),
    ];
    expect(summarize({ open: items, runningCount: 3 })).toEqual({
      title: "Seven things need you.",
      detail: "4 decisions, 1 approval, and 2 to-dos. 3 threads are working.",
    });
    expect(summarize({ open: Array.from({ length: 30 }, () => open("approve")), runningCount: 0 })).toEqual({
      title: "30 things need you.",
      detail: "30 approvals.",
    });
  });

  it("reads well for one item and for none", () => {
    expect(summarize({ open: [open("decide")], runningCount: 1 })).toEqual({
      title: "One thing needs you.",
      detail: "1 decision. 1 thread is working.",
    });
    expect(summarize({ open: [], runningCount: 0 })).toEqual({ title: "Nothing needs you.", detail: null });
  });

  it("writes the date in English", () => {
    expect(dayLine(new Date(2026, 11, 10, 15).getTime())).toBe("Thursday, December 10");
  });

  it("cuts long labels at a word boundary", () => {
    expect(clip("Use the managed Postgres cluster in the EU region", 30)).toBe("Use the managed Postgres…");
    expect(clip("Short", 30)).toBe("Short");
  });
});

describe("project tabs", () => {
  it("lists All, then projects with the most items, then No project", () => {
    const at = (projectId: string | null, projectName: string | null) => ({ projectId, projectName });
    expect(
      projectTabs([at("p1", "web"), at("p2", "api"), at("p2", "api"), at(null, null), at("p3", " ")]),
    ).toEqual([
      { key: ALL_TAB, label: "All", count: 5 },
      { key: "p2", label: "api", count: 2 },
      { key: "p3", label: "Project", count: 1 },
      { key: "p1", label: "web", count: 1 },
      { key: NO_PROJECT_TAB, label: "No project", count: 1 },
    ]);
  });
});

describe("card choices", () => {
  it("preselects the recommended option and falls back to the recommendation", () => {
    const decide = choicesFor(ITEMS.decide);
    expect(decide.preselected).toBe(0);
    expect(primaryFor(decide, 1)).toEqual({ type: "answer", label: "Wait for QA", input: { text: "Wait for QA" } });
    expect(primaryFor(decide, null)).toBeNull();

    const long = "Deploy it now to staging and then to production after the smoke test";
    expect(choicesFor(item({ kind: "approve", recommendation: long })).fallback).toEqual({
      type: "answer",
      label: "Approve",
      input: { text: long },
    });
    expect(choicesFor(item({ kind: "approve" })).fallback).toEqual({
      type: "answer",
      label: "Approve",
      input: { text: "Approved." },
    });
    expect(choicesFor(ITEMS.todo).fallback).toEqual({ type: "done", label: "Mark done" });
    expect(choicesFor(item()).fallback).toBeNull();
  });

  it("offers the suggested set for a card with several decisions", () => {
    const decision = ITEMS.card.card!.decisions[0]!;
    const several = item({ source: "card", card: { ...ITEMS.card.card!, decisions: [decision, decision] } });
    expect(choicesFor(several)).toEqual({
      options: [],
      preselected: null,
      fallback: { type: "answer", label: "Accept suggestions", input: { acceptRecommendation: true } },
    });
  });
});

describe("focus lists", () => {
  it("puts acted-on items of running threads in progress", () => {
    const answered = item({ id: "a", threadId: "thr_run", closeReason: "answered" });
    const archived = item({ id: "b", threadId: "thr_run", closeReason: "dismissed" });
    const idle = item({ id: "c", threadId: "thr_idle", closeReason: "done" });
    const handed = item({ id: "d", threadId: "thr_idle", parentThreadId: "thr_run", closeReason: "handed" });
    const { inProgress, done } = splitClosed([answered, archived, idle, handed], new Set(["thr_run"]));
    expect(inProgress.map((it) => it.id)).toEqual(["a", "d"]);
    expect(done.map((it) => it.id)).toEqual(["b", "c"]);
  });

  it("counts the items closed today", () => {
    const now = new Date(2026, 11, 15, 12, 0).getTime();
    const closed = [
      { closedAt: new Date(2026, 11, 15, 0, 5).getTime() },
      { closedAt: new Date(2026, 11, 14, 23, 55).getTime() },
      { closedAt: null },
    ];
    expect(closedTodayCount(closed, now)).toBe(1);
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
    expect(askedTitle(new Date(2026, 11, 8, 14, 5).getTime())).toBe("Asked Tuesday, December 8, 2026 at 2:05 PM");
  });

  it("shows on each card header, with the full date as its title", async () => {
    renderHome();
    const header = (await screen.findAllByTestId("home-card"))[0]!.querySelector("header")!;
    const label = within(header).getByTestId("home-age");
    expect(label.textContent).toBe("1h");
    expect(label.getAttribute("title")).toBe(askedTitle(NOW - 60 * MINUTE));
  });
});
