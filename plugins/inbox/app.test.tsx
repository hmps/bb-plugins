// @vitest-environment jsdom

import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { Item } from "./contract";
import { resetInboxStore } from "./hooks/use-inbox";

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
