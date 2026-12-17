import { describe, expect, it } from "vitest";
import type { DetectionStatus, Item } from "../contract";
import { RECENT_CLOSED_LIMIT, overviewSchema } from "./contract";
import { buildOverview } from "./overview";

const NOW = Date.now();
const HOUR = 60 * 60_000;
const DETECTION: DetectionStatus = { enabled: false, reason: "no OpenAI API key set", model: "m" };

function item(change: Partial<Item> = {}): Item {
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

describe("buildOverview", () => {
  it("splits open, snoozed, and the items closed in the last week", () => {
    const overview = buildOverview(
      [
        item({ id: "open-unread" }),
        item({ id: "open-read", readAt: NOW - 1 }),
        item({ id: "snoozed-late", status: "snoozed", snoozedUntil: NOW + 5 * HOUR }),
        item({ id: "snoozed-soon", status: "snoozed", snoozedUntil: NOW + HOUR }),
        item({ id: "closed-old", status: "closed", closedAt: NOW - 8 * 24 * HOUR, closeReason: "answered" }),
        item({ id: "closed-1", status: "closed", closedAt: NOW - 3 * HOUR, closeReason: "done" }),
        item({ id: "closed-2", status: "closed", closedAt: NOW - 1 * HOUR, closeReason: "answered" }),
        item({ id: "archived", status: "closed", closedAt: NOW - 1, closeReason: "archived" }),
      ],
      NOW,
      DETECTION,
    );
    expect(overview.open.map((it) => it.id)).toEqual(["open-unread", "open-read"]);
    expect(overview.snoozed.map((it) => it.id)).toEqual(["snoozed-soon", "snoozed-late"]);
    expect(overview.closed.map((it) => it.id)).toEqual(["closed-2", "closed-1"]);
    expect(overview.snoozedCount).toBe(2);
    expect(overview.unreadCount).toBe(1);
    expect(overview.detection).toEqual(DETECTION);
  });

  it("shows at most RECENT_CLOSED_LIMIT closed items, newest first", () => {
    const closed = Array.from({ length: RECENT_CLOSED_LIMIT + 2 }, (_, n) =>
      item({ id: `c${n}`, status: "closed", closedAt: NOW - (n + 1) * 60_000, closeReason: "done" }),
    );
    const ids = buildOverview(closed, NOW, DETECTION).closed.map((it) => it.id);
    expect(ids).toHaveLength(RECENT_CLOSED_LIMIT);
    expect(ids.slice(0, 2)).toEqual(["c0", "c1"]);
  });

  it("carries the excerpt, the answer, and the parent thread", () => {
    const [home] = buildOverview(
      [item({ excerpt: "Should I ship?", answer: null, parentThreadId: "thr_parent" })],
      NOW,
      DETECTION,
    ).open;
    expect(home).toMatchObject({ excerpt: "Should I ship?", answer: null, parentThreadId: "thr_parent" });
  });

  it("returns what the contract accepts, a card's decisions included", () => {
    const card = {
      interactionId: "pint_1",
      headline: "Pick a database",
      decisions: [
        {
          question: "Which database?",
          context: "We need one.",
          options: [{ label: "A", does: "a" }],
          suggested: 0,
          links: [{ label: "Doc", href: "https://example.com" }],
        },
      ],
    };
    const overview = buildOverview([item({ source: "card", card })], NOW, DETECTION);
    expect(overviewSchema.parse(overview)).toEqual(overview);
    expect(overview.open[0]!.card!.decisions[0]).toEqual({
      question: "Which database?",
      context: "We need one.",
      options: [{ label: "A", does: "a" }],
      suggested: 0,
    });
  });
});
