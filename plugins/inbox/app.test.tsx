// @vitest-environment jsdom

import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { Item } from "./contract";
import { resetInboxStore } from "./hooks/use-inbox";
import { groupThreadItems } from "./lib/inbox";

const app = await loadPluginApp(() => import("./app"));
const panel = app.navPanels[0]!;

afterEach(() => {
  cleanup();
  resetInboxStore();
});

describe("rail icon", () => {
  it("points the nav panel at the registered tray icon, not a missing built-in", () => {
    expect(panel.icon).toBe("inbox/tray");
    expect(app.icons.map((icon) => icon.name)).toContain("inbox/tray");
  });
});

const NOW = Date.now();
const DETECTION = { enabled: false, reason: "no OpenAI API key set", model: "gpt-6-luna" };

function item(change: Partial<Item> = {}): Item {
  return {
    id: "inb_0000000001",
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
    createdAt: NOW - 60 * 60_000,
    updatedAt: NOW - 60 * 60_000,
    lastAskedAt: NOW - 60 * 60_000,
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

const idOf = (input: unknown) => (input as { id: string }).id;

function rpcFor(items: Item[]): Record<string, (input: unknown) => unknown> {
  return {
    items_list: () => ({ items, detection: DETECTION }),
    items_mark_read: (input) => ({
      ...items.find((it) => it.id === idOf(input))!,
      readAt: NOW,
    }),
    items_answer: (input) => ({
      ...items.find((it) => it.id === idOf(input))!,
      status: "closed",
      closeReason: "answered",
    }),
  };
}

function callsTo(slot: ReturnType<typeof renderSlot>, method: string) {
  return slot.inspection.rpcCalls
    .filter((call) => call.method === method)
    .map((call) => call.input);
}

describe("badge", () => {
  function Probe() {
    const badge = panel.experimental_useBadge!();
    return <pre data-testid="badge">{JSON.stringify(badge)}</pre>;
  }

  it("counts open items, not snoozed ones, with warning tone while one is unread", async () => {
    renderSlot({ component: Probe }, {}, {
      rpc: rpcFor([
        item({ id: "a", readAt: null }),
        item({ id: "b", readAt: NOW }),
        item({ id: "c", status: "snoozed", snoozedUntil: NOW + 3_600_000 }),
      ]),
    });
    await waitFor(() =>
      expect(JSON.parse(screen.getByTestId("badge").textContent!)).toEqual({
        count: 2,
        label: "2 waiting",
        tone: "warning",
      }),
    );
  });

  it("is null when nothing waits", async () => {
    const slot = renderSlot({ component: Probe }, {}, { rpc: rpcFor([]) });
    await waitFor(() => expect(callsTo(slot, "items_list")).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId("badge").textContent).toBe("null"));
  });
});

describe("sidebar", () => {
  it("puts unread first, then newest ask, and hides snoozed items in a collapsed group", async () => {
    const items = [
      item({ id: "read-new", question: "Read and new", readAt: NOW, lastAskedAt: NOW - 1_000 }),
      item({ id: "unread-old", question: "Unread and old", lastAskedAt: NOW - 86_400_000 }),
      item({ id: "unread-new", question: "Unread and new", lastAskedAt: NOW - 5_000, askCount: 3 }),
      item({ id: "sleeping", question: "Sleeping", status: "snoozed", snoozedUntil: NOW + 3_600_000 }),
    ];
    const slot = renderSlot(
      { component: panel.experimental_sidebar! },
      { subPath: "unread-old" },
      { rpc: rpcFor(items) },
    );

    const waiting = await screen.findByRole("list", { name: "Waiting" });
    const rows = within(waiting).getAllByRole("button");
    expect(rows.map((row) => row.dataset.itemId)).toEqual([
      "unread-new",
      "unread-old",
      "read-new",
    ]);
    expect(rows[1]!.getAttribute("aria-current")).toBe("page");
    expect(within(rows[0]!).getByText("×3")).toBeTruthy();
    expect(screen.queryByText("Sleeping")).toBeNull();

    const group = screen.getByRole("button", { name: /Snoozed \(1\)/ });
    expect(group.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(group);
    expect(screen.getByText("Sleeping")).toBeTruthy();

    fireEvent.click(rows[2]!);
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
      method: "toPluginPanel",
      path: "inbox",
      options: { subPath: "read-new" },
    });
  });

  it("shows the empty state", async () => {
    renderSlot({ component: panel.experimental_sidebar! }, { subPath: "" }, { rpc: rpcFor([]) });
    expect(await screen.findByText("All clear")).toBeTruthy();
  });
});

describe("page", () => {
  it("shows the empty state and the detection status with no item selected", async () => {
    renderSlot(panel, { subPath: "" }, { rpc: rpcFor([]) });
    expect(
      await screen.findByRole("heading", { name: "Nothing waits on you." }),
    ).toBeTruthy();
    expect(
      await screen.findByText(
        "Final replies are not scanned for asks: no OpenAI API key set",
      ),
    ).toBeTruthy();
  });

  it("opens the source thread in place or in a split, at the source message", async () => {
    const asked = item({ messageSeq: 42 });
    const slot = renderSlot(panel, { subPath: asked.id }, { rpc: rpcFor([asked]) });

    fireEvent.click(await screen.findByRole("button", { name: "Open thread: Fix login · web" }));
    expect(slot.inspection.navigateCalls.at(-1)).toEqual({
      method: "toThread", threadId: "thr_a", options: { messageSeq: 42 },
    });
    fireEvent.click(screen.getByRole("button", { name: "Open thread in split: Fix login · web" }));
    expect(slot.inspection.navigateCalls.at(-1)).toEqual({
      method: "toThread", threadId: "thr_a", options: { split: true, messageSeq: 42 },
    });
  });

  it("opens an older item without a source message at the end of its thread", async () => {
    const old = item();
    const slot = renderSlot(panel, { subPath: old.id }, { rpc: rpcFor([old]) });

    fireEvent.click(await screen.findByRole("button", { name: /^Open thread in split/ }));
    expect(slot.inspection.navigateCalls.at(-1)).toEqual({
      method: "toThread", threadId: "thr_a", options: { split: true },
    });
  });

  it("shows the source passage of a detected item as a collapsed quote", async () => {
    const detected = item({ source: "detected", excerpt: "1. Redis\n2. Postgres\n\nShould I build option 1?" });
    renderSlot(panel, { subPath: detected.id }, { rpc: rpcFor([detected]) });

    const summary = await screen.findByText("From the thread");
    const details = summary.closest("details")!;
    expect(details.open).toBe(false);
    expect(within(details).getByText(/Should I build option 1\?/)).toBeTruthy();
  });

  it("renders an older item that has no excerpt", async () => {
    const old = item({ source: "detected", context: "Plain context." });
    renderSlot(panel, { subPath: old.id }, { rpc: rpcFor([old]) });

    expect(await screen.findByText("Plain context.")).toBeTruthy();
    expect(screen.queryByText("From the thread")).toBeNull();
  });

  it("marks a tool item read once and answers it with the option text", async () => {
    const tool = item({ options: ["Ship it", "Wait"], recommendation: "Ship it" });
    const slot = renderSlot(panel, { subPath: tool.id }, { rpc: rpcFor([tool]) });

    await screen.findByRole("heading", { name: "Ship it now?" });
    await waitFor(() =>
      expect(callsTo(slot, "items_mark_read")).toEqual([{ id: tool.id }]),
    );

    fireEvent.click(screen.getByRole("button", { name: /^Wait/ }));
    await waitFor(() =>
      expect(callsTo(slot, "items_answer")).toEqual([{ id: tool.id, text: "Wait" }]),
    );
    expect(await screen.findByText("Answered: Wait")).toBeTruthy();
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
      method: "toPluginPanel",
      path: "inbox",
      options: { subPath: "" },
    });
    expect(callsTo(slot, "items_mark_read")).toHaveLength(1);
  });

  it("answers a one-decision card with the option index, or accepts the recommendation", async () => {
    const card = item({
      source: "card",
      readAt: NOW,
      card: {
        interactionId: "int_1",
        headline: "Pick a database",
        decisions: [
          {
            question: "Pick a database",
            context: "",
            options: [
              { label: "Postgres", does: "Use the managed one" },
              { label: "SQLite", does: "Keep it local" },
            ],
            suggested: 0,
            links: [],
          },
        ],
      },
    });
    const slot = renderSlot(panel, { subPath: card.id }, { rpc: rpcFor([card]) });

    fireEvent.click(await screen.findByRole("button", { name: /^SQLite/ }));
    await waitFor(() =>
      expect(callsTo(slot, "items_answer")).toEqual([
        { id: card.id, answers: [{ option: 1 }] },
      ]),
    );
    cleanup();
    resetInboxStore();

    const again = renderSlot(panel, { subPath: card.id }, { rpc: rpcFor([card]) });
    fireEvent.click(await screen.findByRole("button", { name: "Accept recommendation" }));
    await waitFor(() =>
      expect(callsTo(again, "items_answer")).toEqual([
        { id: card.id, acceptRecommendation: true },
      ]),
    );
    expect(callsTo(again, "items_mark_read")).toEqual([]);
  });

  it("submits one answer per decision for a multi-decision card", async () => {
    const decision = (question: string, suggested: number | null) => ({
      question,
      context: "",
      options: [
        { label: `${question} A`, does: "" },
        { label: `${question} B`, does: "" },
      ],
      suggested,
      links: [],
    });
    const card = item({
      source: "card",
      question: "Two choices",
      card: {
        interactionId: "int_2",
        headline: "Two choices",
        decisions: [decision("First", 0), decision("Second", null)],
      },
    });
    const slot = renderSlot(panel, { subPath: card.id }, { rpc: rpcFor([card]) });

    const submit = await screen.findByRole("button", { name: "Submit answers" });
    // No Accept: the second decision has no suggested option. No Reply either.
    expect(screen.queryByRole("button", { name: "Accept recommendation" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Own answer" })).toBeNull();
    expect((submit as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("radio", { name: /First B/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "Own answer for decision 2" }), {
      target: { value: "Neither" },
    });
    fireEvent.click(submit);
    await waitFor(() =>
      expect(callsTo(slot, "items_answer")).toEqual([
        { id: card.id, answers: [{ option: 1 }, { text: "Neither" }] },
      ]),
    );
  });

  it("shows an RPC error inline and keeps the item", async () => {
    const tool = item({ readAt: NOW });
    renderSlot(panel, { subPath: tool.id }, {
      rpc: {
        ...rpcFor([tool]),
        items_dismiss: () => {
          throw new Error("server down");
        },
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("server down");
    const heading = screen.getByRole("heading", { name: "Ship it now?" });
    // A header action shows its failure next to the header, above the question.
    expect(alert.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("rejects only with a reason, typed in the reject box", async () => {
    const tool = item({ readAt: NOW });
    const slot = renderSlot(panel, { subPath: tool.id }, {
      rpc: {
        ...rpcFor([tool]),
        items_reject: (input) => ({ ...tool, id: idOf(input), status: "closed", closeReason: "rejected" }),
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Reject" }));
    const box = screen.getByRole("textbox", { name: "Reason to reject" });
    const buttons = () => screen.getAllByRole("button", { name: "Reject" });
    const submit = buttons().at(-1) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    // e types into the box; it does not dismiss.
    fireEvent.keyDown(box, { key: "e" });
    expect(callsTo(slot, "items_dismiss")).toEqual([]);
    fireEvent.change(box, { target: { value: "  A status report  " } });
    fireEvent.click(buttons().at(-1)!);
    await waitFor(() =>
      expect(callsTo(slot, "items_reject")).toEqual([{ id: tool.id, reason: "A status report" }]),
    );
  });

  it("dismisses with e, but not while typing in the reply box or with a modifier", async () => {
    const tool = item({ readAt: NOW });
    const slot = renderSlot(panel, { subPath: tool.id }, {
      rpc: {
        ...rpcFor([tool]),
        items_dismiss: (input) => ({
          ...tool,
          id: idOf(input),
          status: "closed",
          closeReason: "dismissed",
        }),
      },
    });
    await screen.findByRole("heading", { name: "Ship it now?" });

    fireEvent.keyDown(screen.getByRole("textbox"), { key: "e" });
    fireEvent.keyDown(document.body, { key: "e", metaKey: true });
    fireEvent.keyDown(document.body, { key: "e", ctrlKey: true });
    fireEvent.keyDown(document.body, { key: "e", shiftKey: true });
    // An open Snooze menu takes the key.
    fireEvent.click(screen.getByRole("button", { name: "Snooze" }));
    fireEvent.keyDown(screen.getByRole("menuitem", { name: /Tomorrow/ }), { key: "e" });
    fireEvent.click(screen.getByRole("button", { name: "Snooze" }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(callsTo(slot, "items_dismiss")).toEqual([]);

    fireEvent.keyDown(document.body, { key: "e" });
    await waitFor(() =>
      expect(callsTo(slot, "items_dismiss")).toEqual([{ id: tool.id }]),
    );
    // The confirmation floats over the page, out of the layout flow.
    const toast = await screen.findByText("Dismissed");
    expect(toast.closest("[role=status]")!.className).toContain("absolute");
  });

  it("sends e to the item page the user last used when two are open", async () => {
    const first = item({ id: "inb_0000000001", readAt: NOW, question: "First?" });
    const second = item({ id: "inb_0000000002", readAt: NOW, question: "Second?" });
    const dismiss = (input: unknown) => ({
      ...(idOf(input) === first.id ? first : second),
      status: "closed",
      closeReason: "dismissed",
    });
    const rpc = { ...rpcFor([first, second]), items_dismiss: dismiss };
    const one = renderSlot(panel, { subPath: first.id }, { rpc });
    const two = renderSlot(panel, { subPath: second.id }, { rpc });
    const heading = await screen.findByRole("heading", { name: "Second?" });

    fireEvent.pointerDown(heading);
    fireEvent.keyDown(document.body, { key: "e" });
    await waitFor(() =>
      expect(callsTo(two, "items_dismiss")).toEqual([{ id: second.id }]),
    );
    expect(callsTo(one, "items_dismiss")).toEqual([]);
  });
});

describe("reply images", () => {
  // jsdom has no object URLs.
  URL.createObjectURL ??= () => "blob:preview";
  URL.revokeObjectURL ??= () => {};

  const png = (name: string) => new File(["png"], name, { type: "image/png" });

  function setup(tool: Item, upload: (args: unknown) => Promise<unknown>) {
    return renderSlot(panel, { subPath: tool.id }, {
      rpc: rpcFor([tool]),
      sdk: { projects: { attachments: { upload } } } as never,
    });
  }

  it("uploads a pasted image to the thread's project and sends its path with the reply", async () => {
    const tool = item({ readAt: NOW });
    let finish!: () => void;
    const upload = vi.fn(
      (args: unknown) =>
        new Promise((resolve) => {
          finish = () =>
            resolve({
              type: "localImage",
              path: ".bb/attachments/shot.png",
              name: (args as { filename: string }).filename,
              sizeBytes: 3,
            });
        }),
    );
    const slot = setup(tool, upload);
    await screen.findByRole("heading", { name: "Ship it now?" });
    const box = screen.getByRole("textbox", { name: "Reply" });

    fireEvent.paste(box, { clipboardData: { files: [png("shot.png")], items: [], types: ["Files"] } });
    expect(await screen.findByRole("status", { name: "Uploading shot.png" })).toBeTruthy();
    expect(upload).toHaveBeenCalledWith(expect.objectContaining({ projectId: "p1", filename: "shot.png" }));
    const send = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);

    finish();
    expect(await screen.findByRole("button", { name: "Remove shot.png" })).toBeTruthy();
    fireEvent.change(box, { target: { value: "Like this" } });
    fireEvent.click(send);
    await waitFor(() =>
      expect(callsTo(slot, "items_answer")).toEqual([
        { id: tool.id, text: "Like this", images: [{ path: ".bb/attachments/shot.png", name: "shot.png" }] },
      ]),
    );
  });

  it("sends images with no text, drops removed ones, and keeps a plain paste as text", async () => {
    const tool = item({ readAt: NOW });
    const upload = vi.fn(async (args: unknown) => {
      const name = (args as { filename: string }).filename;
      return { type: "localImage", path: `.bb/attachments/${name}`, name, sizeBytes: 3 };
    });
    const slot = setup(tool, upload);
    await screen.findByRole("heading", { name: "Ship it now?" });
    const box = screen.getByRole("textbox", { name: "Reply" });

    // A text paste is not taken: the browser inserts the text as usual.
    const plain = fireEvent.paste(box, { clipboardData: { files: [], items: [], types: ["text/plain"] } });
    expect(plain).toBe(true);
    expect(upload).not.toHaveBeenCalled();

    fireEvent.paste(box, { clipboardData: { files: [png("a.png"), png("b.png")], items: [], types: ["Files"] } });
    fireEvent.click(await screen.findByRole("button", { name: "Remove a.png" }));
    await screen.findByRole("button", { name: "Remove b.png" });
    expect(screen.queryByRole("button", { name: "Remove a.png" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() =>
      expect(callsTo(slot, "items_answer")).toEqual([
        { id: tool.id, images: [{ path: ".bb/attachments/b.png", name: "b.png" }] },
      ]),
    );
  });

  it("shows an upload failure and keeps the reply sendable as text", async () => {
    const tool = item({ readAt: NOW });
    setup(tool, async () => {
      throw new Error("too large");
    });
    await screen.findByRole("heading", { name: "Ship it now?" });
    fireEvent.paste(screen.getByRole("textbox", { name: "Reply" }), {
      clipboardData: { files: [png("big.png")], items: [], types: ["Files"] },
    });
    expect((await screen.findByRole("alert")).textContent).toContain("Could not upload big.png: too large");
    expect(screen.queryByRole("status", { name: "Uploading big.png" })).toBeNull();
  });
});

describe("thread header button", () => {
  const action = app.threadActions.find((entry) => entry.id === "thread-inbox")!;
  type Counts = Record<string, { open: number; unread: number; snoozed: number }>;

  function Probe({ threadIds }: { threadIds: string[] }) {
    const data = action.useData!({ threadIds, experimental_threads: [] });
    return <pre data-testid="data">{JSON.stringify(data)}</pre>;
  }

  async function dataFor(items: Item[], threadIds: string[]) {
    const slot = renderSlot({ component: Probe }, { threadIds }, { rpc: rpcFor(items) });
    await waitFor(() => expect(callsTo(slot, "items_list")).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId("data").textContent).toContain('"thr_a":{"open":2'));
    return { slot, data: JSON.parse(screen.getByTestId("data").textContent!) as Counts };
  }

  function evaluate(threadId: string, data: Counts) {
    const navigate = { toPluginPanel: vi.fn() };
    const result = action.item({
      thread: { id: threadId } as never,
      data,
      navigate: navigate as never,
      sdk: {} as never,
      panel: {} as never,
      composer: null,
    } as never);
    return { result, navigate };
  }

  it("is a header button in the inbox group", () => {
    expect(action).toMatchObject({ title: "Thread inbox", icon: "inbox/tray", group: "inbox", placement: "header" });
  });

  it("counts open and snoozed items per thread from the shared store, with no RPC call of its own", async () => {
    const { slot, data } = await dataFor(
      [
        item({ id: "a", threadId: "thr_a" }),
        item({ id: "b", threadId: "thr_a", readAt: NOW }),
        item({ id: "c", threadId: "thr_a", status: "snoozed", snoozedUntil: NOW + 3_600_000 }),
        item({ id: "d", threadId: "thr_b", status: "snoozed", snoozedUntil: NOW + 3_600_000 }),
        item({ id: "e", threadId: "thr_other" }),
      ],
      ["thr_a", "thr_b", "thr_c"],
    );
    expect(data).toEqual({
      thr_a: { open: 2, unread: 1, snoozed: 1 },
      thr_b: { open: 0, unread: 0, snoozed: 1 },
      thr_c: { open: 0, unread: 0, snoozed: 0 },
    });
    // Only the shared store's own load: `{}` with no thread filter.
    expect(callsTo(slot, "items_list")).toEqual([{}]);

    expect(evaluate("thr_c", data).result).toBeNull();
    expect(evaluate("thr_unknown", data).result).toBeNull();

    const open = evaluate("thr_a", data);
    expect(open.result).toMatchObject({
      icon: "inbox/tray",
      label: "Inbox (2)",
      detail: "2 inbox items from this thread wait on you · 1 unread · 1 snoozed",
    });
    void open.result!.run({ requestRename: () => {} });
    expect(open.navigate.toPluginPanel).toHaveBeenCalledWith("thread", { subPath: "thr_a" });

    expect(evaluate("thr_b", data).result).toMatchObject({
      label: "Inbox (1 snoozed)",
      detail: "1 snoozed inbox item from this thread",
    });
  });
});

describe("thread page", () => {
  const threadPanel = app.navPanels.find((entry) => entry.path === "thread")!;
  const inboxPanel = app.navPanels.find((entry) => entry.path === "inbox")!;

  const waiting = item({
    id: "inb_open",
    question: "Ship it now?",
    options: ["Ship it", "Wait"],
    messageSeq: 42,
  });
  const todo = item({ id: "inb_todo", kind: "do", question: "Rotate the key", readAt: NOW, lastAskedAt: NOW - 2 * 60 * 60_000 });
  const sleeping = item({ id: "inb_snoozed", question: "Sleeping ask", readAt: NOW, status: "snoozed", snoozedUntil: NOW + 3_600_000 });
  const resolved = item({
    id: "inb_closed",
    question: "Old question",
    status: "closed",
    closeReason: "answered",
    answer: "Postgres",
    closedAt: NOW - 5 * 60_000,
    messageSeq: 7,
  });

  /** An items_list that filters by thread and leaves out closed items unless asked. */
  function threadRpc(items: Item[], extra: Record<string, (input: unknown) => unknown> = {}) {
    const find = (input: unknown) => items.find((it) => it.id === idOf(input))!;
    const close = (closeReason: string, answer: string | null = null) => (input: unknown) => ({
      ...find(input), status: "closed", closeReason, answer, closedAt: NOW,
    });
    return {
      items_list: (input: unknown) => {
        const { threadId, includeClosed } = input as { threadId?: string; includeClosed?: boolean };
        return {
          items: items.filter(
            (it) => (!threadId || it.threadId === threadId) && (includeClosed || it.status !== "closed"),
          ),
          detection: DETECTION,
        };
      },
      items_answer: (input: unknown) => close("answered", (input as { text?: string }).text ?? null)(input),
      items_done: close("done"),
      items_dismiss: close("dismissed"),
      items_reject: (input: unknown) => close("rejected", (input as { reason: string }).reason)(input),
      items_snooze: (input: unknown) => ({
        ...find(input), status: "snoozed", snoozedUntil: (input as { until: number }).until,
      }),
      items_unsnooze: (input: unknown) => ({ ...find(input), status: "open", snoozedUntil: null }),
      ...extra,
    };
  }

  const card = (question: string) =>
    screen.getByRole("article", { name: new RegExp(`: ${question.replace(/[?]/g, "\\?")}$`) });

  it("is hidden from navigation and titled after the thread", async () => {
    expect(threadPanel).toMatchObject({ id: "thread-inbox", title: "Thread inbox", icon: "inbox/tray" });
    expect(threadPanel.experimental_hideFromNavigation).toBe(true);
    // The Inbox panel stays the first and only rail entry.
    expect(app.navPanels[0]!.path).toBe("inbox");
    expect(inboxPanel.experimental_hideFromNavigation).toBeUndefined();

    const slot = renderSlot(threadPanel, { subPath: "thr_a" }, { rpc: threadRpc([waiting]) });
    await waitFor(() =>
      expect(slot.inspection.experimental_pageTitle).toEqual({ title: "Inbox · Fix login" }),
    );
  });

  it("shows open items as cards, snoozed and resolved groups folded, and marks nothing read", async () => {
    const slot = renderSlot(threadPanel, { subPath: "thr_a" }, {
      rpc: threadRpc([waiting, todo, sleeping, resolved, item({ id: "other", threadId: "thr_b", question: "Elsewhere" })]),
    });
    await screen.findByRole("heading", { name: "Ship it now?" });
    // The page loads its thread with closed items; the title reads the shared store.
    expect(callsTo(slot, "items_list")).toEqual(
      expect.arrayContaining([{ threadId: "thr_a", includeClosed: true, closedLimit: 200 }, {}]),
    );

    const open = screen.getAllByRole("article");
    // Unread first, then the newest ask.
    expect(open.map((node) => node.dataset.itemId)).toEqual(["inb_open", "inb_todo"]);
    expect(within(open[0]!).getByRole("img", { name: "Unread" })).toBeTruthy();
    expect(within(open[1]!).queryByRole("img", { name: "Unread" })).toBeNull();
    expect(screen.queryByText("Elsewhere")).toBeNull();

    const snoozedToggle = screen.getByRole("button", { name: /Snoozed \(1\)/ });
    const resolvedToggle = screen.getByRole("button", { name: /Resolved \(1\)/ });
    expect(snoozedToggle.getAttribute("aria-expanded")).toBe("false");
    expect(resolvedToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Sleeping ask")).toBeNull();
    expect(screen.queryByText("Old question")).toBeNull();

    fireEvent.click(snoozedToggle);
    expect(within(card("Sleeping ask")).getByRole("button", { name: "Unsnooze" })).toBeTruthy();
    fireEvent.click(resolvedToggle);
    expect(screen.getByText("Old question")).toBeTruthy();
    expect(screen.getByText("Answered: Postgres")).toBeTruthy();
    expect(callsTo(slot, "items_mark_read")).toEqual([]);
  });

  it("acts on each card in place, without leaving the thread page", async () => {
    const reader = item({ id: "inb_reject", question: "Reject me", readAt: NOW });
    const snoozer = item({ id: "inb_snooze", question: "Snooze me", readAt: NOW });
    const dismissed = item({ id: "inb_dismiss", question: "Dismiss me", readAt: NOW });
    const slot = renderSlot(threadPanel, { subPath: "thr_a" }, {
      rpc: threadRpc([waiting, todo, reader, snoozer, dismissed]),
    });
    const header = renderSlot(
      { component: threadPanel.experimental_headerTitle! },
      { subPath: "thr_a" },
      { rpc: threadRpc([waiting, todo, reader, snoozer, dismissed]) },
    );
    await screen.findByRole("heading", { name: "Ship it now?" });
    await waitFor(() => expect(within(header.container).getByLabelText("5 waiting")).toBeTruthy());

    // An option answers at once.
    fireEvent.click(within(card("Ship it now?")).getByRole("button", { name: /^Wait/ }));
    await waitFor(() =>
      expect(callsTo(slot, "items_answer")).toEqual([{ id: "inb_open", text: "Wait" }]),
    );
    expect(await screen.findByText("Answered: Wait")).toBeTruthy();
    // The shared store updates too, so the header count drops at once.
    await waitFor(() => expect(within(header.container).getByLabelText("4 waiting")).toBeTruthy());

    fireEvent.click(within(card("Rotate the key")).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(callsTo(slot, "items_done")).toEqual([{ id: "inb_todo" }]));

    fireEvent.click(within(card("Dismiss me")).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(callsTo(slot, "items_dismiss")).toEqual([{ id: "inb_dismiss" }]));

    const rejectCard = card("Reject me");
    fireEvent.click(within(rejectCard).getByRole("button", { name: "Reject" }));
    fireEvent.change(within(rejectCard).getByRole("textbox", { name: "Reason to reject" }), {
      target: { value: "Status only" },
    });
    fireEvent.click(within(rejectCard).getAllByRole("button", { name: "Reject" }).at(-1)!);
    await waitFor(() =>
      expect(callsTo(slot, "items_reject")).toEqual([{ id: "inb_reject", reason: "Status only" }]),
    );

    fireEvent.click(within(card("Snooze me")).getByRole("button", { name: "Snooze" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Tomorrow/ }));
    await waitFor(() => expect(callsTo(slot, "items_snooze")).toHaveLength(1));

    // Nothing is left open: the snoozed one shows (no longer folded), and the
    // four closed items wait in the folded Resolved group.
    await waitFor(() => expect(screen.getAllByRole("article").map((node) => node.dataset.itemId)).toEqual(["inb_snooze"]));
    expect(within(card("Snooze me")).getByRole("button", { name: "Unsnooze" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Resolved \(4\)/ }).getAttribute("aria-expanded")).toBe("false");
    expect(slot.inspection.navigateCalls).toEqual([]);
  });

  it("keeps every Reject notification failure when realtime closes two cards before both reject", async () => {
    const second = item({ id: "inb_open2", question: "Deploy now?", readAt: NOW });
    let items: Item[] = [waiting, second];
    const rejects: ((error: Error) => void)[] = [];
    const slot = renderSlot(threadPanel, { subPath: "thr_a" }, {
      rpc: {
        items_list: () => ({ items, detection: DETECTION, hasMoreClosed: false }),
        items_reject: () =>
          new Promise((_, reject) => {
            rejects.push(reject);
          }),
      },
    });
    await screen.findByRole("heading", { name: "Ship it now?" });

    for (const q of ["Ship it now?", "Deploy now?"]) {
      const target = card(q);
      fireEvent.click(within(target).getByRole("button", { name: "Reject" }));
      fireEvent.change(within(target).getByRole("textbox", { name: "Reason to reject" }), {
        target: { value: "Not an ask" },
      });
      fireEvent.click(within(target).getAllByRole("button", { name: "Reject" }).at(-1)!);
    }

    // Server closes both items and emits items-changed before both notification failures return.
    items = items.map((entry) => ({
      ...entry,
      status: "closed" as const,
      closeReason: "rejected" as const,
      answer: "Not an ask",
      closedAt: NOW,
      updatedAt: NOW + 1,
    }));
    slot.emitRealtime("items-changed", { openCount: 0, unreadCount: 0 });
    await waitFor(() => expect(screen.queryByRole("article")).toBeNull());

    rejects[0]!(new Error("Rejected inb_open, but feedback failed."));
    rejects[1]!(new Error("Rejected inb_open2, but source thread failed."));
    await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(2));
    const texts = screen.getAllByRole("alert").map((node) => node.textContent);
    expect(texts[0]).toContain("feedback failed");
    expect(texts[1]).toContain("source thread failed");
    fireEvent.click(screen.getAllByRole("button", { name: "Dismiss error" })[0]!);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("alert").textContent).toContain("source thread failed");
  });

  it("drops a delayed Snooze response when a newer unsnooze has already loaded", async () => {
    const snoozedVersion: Item = {
      ...waiting,
      status: "snoozed",
      snoozedUntil: NOW + 3_600_000,
      updatedAt: NOW + 10,
    };
    const unsnoozedVersion: Item = {
      ...waiting,
      status: "open",
      snoozedUntil: null,
      updatedAt: NOW + 20,
    };
    let currentItems: Item[] = [waiting];
    let resolveSnooze!: (value: Item) => void;
    const slot = renderSlot(threadPanel, { subPath: "thr_a" }, {
      rpc: {
        items_list: () => ({ items: currentItems, detection: DETECTION, hasMoreClosed: false }),
        items_snooze: () =>
          new Promise((resolve) => {
            resolveSnooze = resolve;
          }),
      },
    });
    await screen.findByRole("heading", { name: "Ship it now?" });

    fireEvent.click(within(card("Ship it now?")).getByRole("button", { name: "Snooze" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Tomorrow/ }));

    // Another client unsnoozes the item and realtime reloads the newer open snapshot first.
    currentItems = [unsnoozedVersion];
    slot.emitRealtime("items-changed", { openCount: 1, unreadCount: 1 });
    await waitFor(() => expect(callsTo(slot, "items_list").length).toBeGreaterThanOrEqual(2));

    // Now the older Snooze response arrives; it must not move the open item back to Snoozed.
    resolveSnooze(snoozedVersion);
    await waitFor(() => expect(within(card("Ship it now?")).getByRole("button", { name: "Snooze" })).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Unsnooze" })).toBeNull();
  });

  it("preserves unsent replies on both waking and sibling snoozed cards", async () => {
    vi.useFakeTimers();
    try {
      const start = 1_800_000_000_000;
      vi.setSystemTime(start);
      const waking = item({
        id: "inb_wake",
        question: "Wake soon?",
        readAt: start,
        status: "snoozed",
        snoozedUntil: start + 30_000,
      });
      const stillSleeping = item({
        id: "inb_sleep",
        question: "Sleep longer?",
        readAt: start,
        status: "snoozed",
        snoozedUntil: start + 3_600_000,
      });
      renderSlot(threadPanel, { subPath: "thr_a" }, { rpc: threadRpc([waking, stillSleeping]) });
      await vi.waitFor(() => expect(screen.getByRole("heading", { name: "Wake soon?" })).toBeTruthy());

      fireEvent.change(within(card("Wake soon?")).getByRole("textbox"), {
        target: { value: "Draft on waking card" },
      });
      fireEvent.change(within(card("Sleep longer?")).getByRole("textbox"), {
        target: { value: "Draft on sibling snoozed card" },
      });

      // Advance past the first snooze time and the 60s useNow tick.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(within(card("Wake soon?")).getByRole("button", { name: "Snooze" })).toBeTruthy();
      expect((within(card("Wake soon?")).getByRole("textbox") as HTMLTextAreaElement).value).toBe(
        "Draft on waking card",
      );
      // Snoozed stays expanded so the sibling card does not unmount and lose its draft.
      expect(within(card("Sleep longer?")).getByRole("button", { name: "Unsnooze" })).toBeTruthy();
      expect((within(card("Sleep longer?")).getByRole("textbox") as HTMLTextAreaElement).value).toBe(
        "Draft on sibling snoozed card",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the Load older button retryable when loading more resolved items fails", async () => {
    let failNext = true;
    const older = item({
      id: "inb_older",
      question: "Older closed ask",
      status: "closed",
      closeReason: "done",
      closedAt: NOW - 10 * 60_000,
    });
    const slot = renderSlot(threadPanel, { subPath: "thr_a" }, {
      rpc: {
        items_list: (input: unknown) => {
          const { closedLimit } = input as { closedLimit?: number };
          if ((closedLimit ?? 200) > 200 && failNext) {
            failNext = false;
            throw new Error("timeout");
          }
          const all = (closedLimit ?? 200) > 200;
          return {
            items: all ? [resolved, older] : [resolved],
            hasMoreClosed: !all,
            detection: DETECTION,
          };
        },
      },
    });
    expect(await screen.findByRole("heading", { name: "Resolved (1+)" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Load older resolved items" }));
    expect((await screen.findByRole("alert")).textContent).toContain("timeout");
    // Button stays visible and retries the failed 400-item request.
    fireEvent.click(screen.getByRole("button", { name: "Load older resolved items" }));
    expect(await screen.findByText("Older closed ask")).toBeTruthy();
    expect(callsTo(slot, "items_list").filter((call) => (call as { closedLimit?: number }).closedLimit === 400)).toHaveLength(2);
  });

  it("loads older resolved items when hasMoreClosed is true", async () => {
    const older = item({
      id: "inb_older",
      question: "Older closed ask",
      status: "closed",
      closeReason: "done",
      closedAt: NOW - 10 * 60_000,
    });
    const slot = renderSlot(threadPanel, { subPath: "thr_a" }, {
      rpc: {
        items_list: (input: unknown) => {
          const { closedLimit } = input as { closedLimit?: number };
          const all = (closedLimit ?? 200) > 200;
          return {
            items: all ? [resolved, older] : [resolved],
            hasMoreClosed: !all,
            detection: DETECTION,
          };
        },
      },
    });
    expect(await screen.findByRole("heading", { name: "Resolved (1+)" })).toBeTruthy();
    const loadMore = screen.getByRole("button", { name: "Load older resolved items" });
    fireEvent.click(loadMore);

    expect(await screen.findByText("Older closed ask")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Resolved (2)" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Load older resolved items" })).toBeNull();
    expect(callsTo(slot, "items_list")).toContainEqual({
      threadId: "thr_a",
      includeClosed: true,
      closedLimit: 400,
    });
  });

  it("keeps a failure on its own card", async () => {
    const other = item({ id: "inb_other", question: "Other ask", readAt: NOW });
    renderSlot(threadPanel, { subPath: "thr_a" }, {
      rpc: threadRpc([waiting, other], {
        items_dismiss: () => {
          throw new Error("server down");
        },
      }),
    });
    await screen.findByRole("heading", { name: "Other ask" });
    fireEvent.click(within(card("Other ask")).getByRole("button", { name: "Dismiss" }));
    expect((await within(card("Other ask")).findByRole("alert")).textContent).toContain("server down");
    expect(within(card("Ship it now?")).queryByRole("alert")).toBeNull();
  });

  it("goes back to the thread, to all of the inbox, and to a source message", async () => {
    const slot = renderSlot(threadPanel, { subPath: "thr_a" }, { rpc: threadRpc([waiting, resolved]) });
    fireEvent.click(within(await screen.findByRole("article")).getByRole("button", { name: /Jump to message/ }));
    expect(slot.inspection.navigateCalls.at(-1)).toEqual({
      method: "toThread", threadId: "thr_a", options: { messageSeq: 42 },
    });
    fireEvent.click(screen.getByRole("button", { name: /Resolved \(1\)/ }));
    const row = screen.getByText("Old question").closest("li")!;
    fireEvent.click(within(row).getByRole("button", { name: /Jump to message/ }));
    expect(slot.inspection.navigateCalls.at(-1)).toEqual({
      method: "toThread", threadId: "thr_a", options: { messageSeq: 7 },
    });
    cleanup();

    const actions = renderSlot({ component: threadPanel.headerContent! }, { subPath: "thr_a" }, { rpc: threadRpc([]) });
    fireEvent.click(screen.getByRole("button", { name: "Back to thread" }));
    expect(actions.inspection.navigateCalls.at(-1)).toEqual({ method: "toThread", threadId: "thr_a" });
    fireEvent.click(screen.getByRole("button", { name: "All inbox" }));
    expect(actions.inspection.navigateCalls.at(-1)).toMatchObject({
      method: "toPluginPanel", path: "inbox", options: { subPath: "" },
    });
    cleanup();

    const title = renderSlot(
      { component: threadPanel.experimental_headerTitle! },
      { subPath: "thr_a" },
      { rpc: threadRpc([]), threads: { thr_a: { status: "ready", thread: { id: "thr_a", title: "Login rewrite", titleFallback: null } as never } } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Login rewrite" }));
    expect(title.inspection.navigateCalls.at(-1)).toEqual({ method: "toThread", threadId: "thr_a" });
  });

  it("shows a calm empty state for a thread with no items", async () => {
    const slot = renderSlot(threadPanel, { subPath: "thr_a" }, { rpc: threadRpc([]) });
    expect(await screen.findByRole("heading", { name: "No inbox items from this thread." })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Back to thread" }));
    expect(slot.inspection.navigateCalls.at(-1)).toEqual({ method: "toThread", threadId: "thr_a" });
  });

  it("shows all clear above the open Resolved list when only closed items remain", async () => {
    renderSlot(threadPanel, { subPath: "thr_a" }, { rpc: threadRpc([resolved]) });
    expect(await screen.findByText("All clear for this thread")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Back to thread" })).toBeTruthy();
    // Not a toggle: nothing else is on the page.
    expect(screen.queryByRole("button", { name: /Resolved/ })).toBeNull();
    expect(screen.getByRole("heading", { name: "Resolved (1)" })).toBeTruthy();
    expect(screen.getByText("Old question")).toBeTruthy();
  });

  it("sends a follow-up through the thread's composer, and has none for an archived thread", async () => {
    const thread = {
      id: "thr_a",
      title: "Fix login",
      titleFallback: null,
      projectId: "p1",
      environmentId: "env_1",
      providerId: "claude-code",
      archivedAt: null,
      status: "idle",
    };
    const send = vi.fn(async () => ({}));
    const slot = renderSlot(threadPanel, { subPath: "thr_a" }, {
      rpc: threadRpc([waiting]),
      threads: { thr_a: { status: "ready", thread: thread as never } },
      sdk: { threads: { send } } as never,
    });
    const composer = await screen.findByTestId("bb-follow-up-composer");
    expect(composer.dataset).toMatchObject({ threadIds: "thr_a", projectId: "p1", environmentId: "env_1", providerId: "claude-code" });
    fireEvent.change(screen.getByTestId("bb-follow-up-composer-input"), { target: { value: "Also check the logs" } });
    fireEvent.click(screen.getByTestId("bb-follow-up-composer-submit"));
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith({
        threadId: "thr_a",
        input: [{ type: "text", text: "Also check the logs", mentions: [] }],
        mode: "queue-if-active",
      }),
    );
    expect(slot.inspection.sdkCalls.map((call) => call.method)).toEqual(["threads.send"]);
    cleanup();
    resetInboxStore();

    renderSlot(threadPanel, { subPath: "thr_a" }, {
      rpc: threadRpc([waiting]),
      threads: { thr_a: { status: "ready", thread: { ...thread, archivedAt: NOW } as never } },
    });
    await screen.findByRole("heading", { name: "Ship it now?" });
    expect(screen.queryByTestId("bb-follow-up-composer")).toBeNull();
  });
});

describe("groupThreadItems", () => {
  it("sorts open unread-first then newest ask, snoozed by wake, closed newest close first", () => {
    const groups = groupThreadItems(
      [
        item({ id: "read-new", readAt: NOW, lastAskedAt: NOW - 1_000 }),
        item({ id: "unread-old", lastAskedAt: NOW - 86_400_000 }),
        item({ id: "late-wake", status: "snoozed", snoozedUntil: NOW + 7_200_000 }),
        item({ id: "soon-wake", status: "snoozed", snoozedUntil: NOW + 3_600_000 }),
        // A snooze that has passed counts as open.
        item({ id: "woke", readAt: NOW, status: "snoozed", snoozedUntil: NOW - 1, lastAskedAt: NOW - 5_000 }),
        item({ id: "closed-old", status: "closed", closedAt: NOW - 60_000 }),
        item({ id: "closed-new", status: "closed", closedAt: NOW - 1_000 }),
        item({ id: "closed-no-time", status: "closed", closedAt: null, updatedAt: NOW - 30_000 }),
      ],
      NOW,
    );
    const ids = (list: Item[]) => list.map((entry) => entry.id);
    expect(ids(groups.open)).toEqual(["unread-old", "read-new", "woke"]);
    expect(ids(groups.snoozed)).toEqual(["soon-wake", "late-wake"]);
    expect(ids(groups.closed)).toEqual(["closed-new", "closed-no-time", "closed-old"]);
  });
});
