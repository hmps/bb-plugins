import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { LIMITS, itemSchema } from "./contract";
import { DETECTION_LOG_KEEP, createStore, type NewItem } from "./store";

const T0 = 1_800_000_000_000;

function setup() {
  let clock = T0;
  const db = new Database(":memory:");
  const store = createStore(db, () => clock);
  return {
    store,
    db,
    advance(ms: number) {
      clock += ms;
    },
  };
}

const ask: NewItem = {
  threadId: "thr_a",
  projectId: "proj_1",
  threadTitle: "A thread",
  projectName: "Project",
  parentThreadId: null,
  kind: "approve",
  question: "Ship it?",
  context: "Some context",
  options: ["Yes", "No"],
  recommendation: "Yes",
  source: "tool",
};

describe("store lifecycle", () => {
  it("creates an open, unread item that matches the contract", () => {
    const { store } = setup();
    const item = store.insert(ask);
    expect(item.id).toMatch(/^inb_[A-Za-z0-9_-]{10}$/);
    expect(itemSchema.parse(item)).toEqual(item);
    expect(item).toMatchObject({ status: "open", readAt: null, askCount: 1, createdAt: T0 });
    expect(store.counts()).toEqual({ openCount: 1, snoozedCount: 0, unreadCount: 1 });
  });

  it("marks read without closing", () => {
    const { store } = setup();
    const item = store.insert(ask);
    const read = store.markRead(item.id);
    expect(read).toMatchObject({ status: "open", readAt: T0 });
    expect(store.counts()).toEqual({ openCount: 1, snoozedCount: 0, unreadCount: 0 });
  });

  it("snoozes and turns back open and unread when the time passes", () => {
    const { store, advance } = setup();
    const item = store.insert(ask);
    store.markRead(item.id);
    store.snooze(item.id, T0 + 60_000);
    expect(store.get(item.id)).toMatchObject({ status: "snoozed", snoozedUntil: T0 + 60_000 });
    expect(store.counts().openCount).toBe(0);

    advance(60_000);
    expect(store.wakeSnoozed()).toBe(1);
    expect(store.get(item.id)).toMatchObject({ status: "open", readAt: null, snoozedUntil: null });
    expect(store.counts()).toEqual({ openCount: 1, snoozedCount: 0, unreadCount: 1 });
  });

  it("bumps a repeat instead of adding a duplicate", () => {
    const { store, advance } = setup();
    const item = store.insert(ask);
    advance(1000);
    const repeat = store.findRepeat(ask, { ...ask, question: "  ship IT " });
    expect(repeat?.id).toBe(item.id);
    const bumped = store.bump(item.id, { recommendation: "No", context: "Newer" });
    expect(bumped).toMatchObject({ askCount: 2, lastAskedAt: T0 + 1000, recommendation: "No", context: "Newer" });
    expect(store.list()).toHaveLength(1);
    expect(store.findRepeat({ ...ask, threadId: "thr_b" }, ask)?.id).toBe(item.id);
    expect(store.findRepeat({ ...ask, threadId: "thr_b", projectId: "proj_2" }, ask)).toBeNull();
  });

  it("closes on answer and on thread archive", () => {
    const { store } = setup();
    const answered = store.insert(ask);
    const other = store.insert({ ...ask, question: "Other?" });
    const elsewhere = store.insert({ ...ask, threadId: "thr_b" });

    expect(store.close(answered.id, "answered", "Yes")).toMatchObject({
      status: "closed",
      closeReason: "answered",
      answer: "Yes",
      closedAt: T0,
    });
    expect(store.closeThread("thr_a", "archived")).toEqual([other.id]);
    expect(store.get(other.id)?.closeReason).toBe("archived");
    expect(store.list().map((item) => item.id)).toEqual([elsewhere.id]);
    expect(store.list({ includeClosed: true })).toHaveLength(3);
  });

  it("lists one thread's live and closed items in order and excludes other threads", () => {
    const { store, advance } = setup();
    const open = store.insert({ ...ask, threadId: "thr_a", question: "Open?" });
    advance(1_000);
    const snoozed = store.insert({ ...ask, threadId: "thr_a", question: "Snoozed?" });
    store.snooze(snoozed.id, T0 + 61_000);
    advance(1_000);
    const closedOld = store.insert({ ...ask, threadId: "thr_a", question: "Closed old?" });
    store.close(closedOld.id, "answered", "First");
    advance(1_000);
    const closedNew = store.insert({ ...ask, threadId: "thr_a", question: "Closed new?" });
    store.close(closedNew.id, "done");
    const otherOpen = store.insert({ ...ask, threadId: "thr_b", question: "Other?" });
    const otherClosed = store.insert({ ...ask, threadId: "thr_b", question: "Other closed?" });
    store.close(otherClosed.id, "dismissed");

    expect(store.threadItems("thr_a").map((item) => item.id)).toEqual([snoozed.id, open.id]);
    expect(store.threadItems("thr_a", { includeClosed: true }).map((item) => item.id)).toEqual([
      snoozed.id,
      open.id,
      closedNew.id,
      closedOld.id,
    ]);
    expect(
      store.threadItems("thr_a", { includeClosed: true, closedLimit: 1 }).map((item) => item.id),
    ).toEqual([snoozed.id, open.id, closedNew.id]);
    const page1 = store.listThreadPage("thr_a", { includeClosed: true, closedLimit: 1 });
    expect(page1.items.map((item) => item.id)).toEqual([snoozed.id, open.id, closedNew.id]);
    expect(page1.hasMoreClosed).toBe(true);
    expect(store.listThreadPage("thr_a", { includeClosed: true, closedLimit: 2 }).hasMoreClosed).toBe(
      false,
    );
    expect(store.threadItems("thr_b").map((item) => item.id)).toEqual([otherOpen.id]);
  });

  it("keeps the last detection log rows", () => {
    const { store, db } = setup();
    const row = {
      threadId: "thr_a",
      at: T0,
      outcome: "no-ask" as const,
      scores: { ask: 0.1, novelty: null, resolved: {} },
      passTwoRan: false,
      createdIds: [],
      repeatedIds: [],
      resolvedIds: [],
      durationMs: 5,
      error: null,
    };
    db.exec("BEGIN");
    for (let i = 0; i < DETECTION_LOG_KEEP + 3; i++) store.logDetection(row);
    db.exec("COMMIT");
    const count = db.prepare("SELECT COUNT(*) AS n FROM detection_log").get() as { n: number };
    expect(count.n).toBe(DETECTION_LOG_KEEP);
    expect(store.listDetections(1)[0]).toMatchObject({ outcome: "no-ask", scores: row.scores });
  });

  it("adds the excerpt column to a 0.1.3 store and keeps old rows", () => {
    const db = new Database(":memory:");
    createStore(db, () => T0);
    db.exec("ALTER TABLE items DROP COLUMN excerpt");
    db.prepare(
      `INSERT INTO items (id, thread_id, kind, question, question_norm, source, status,
         created_at, updated_at, last_asked_at, ask_count)
       VALUES ('inb_old0000001', 'thr_a', 'decide', 'Old?', 'old', 'detected', 'open', ?, ?, ?, 1)`,
    ).run(T0, T0, T0);

    const store = createStore(db, () => T0);
    const old = store.get("inb_old0000001")!;
    expect(itemSchema.parse(old)).toEqual(old);
    expect(old.excerpt).toBeNull();

    const fresh = store.insert({ ...ask, source: "detected", excerpt: "e".repeat(LIMITS.excerpt + 10) });
    expect(fresh.excerpt).toHaveLength(LIMITS.excerpt);
    expect(store.bump(fresh.id, { excerpt: "Newer passage" }).excerpt).toBe("Newer passage");
    expect(store.bump(fresh.id, { excerpt: null }).excerpt).toBe("Newer passage");
  });
});
