// bb-plugin-radar — the Home page overview.
//
// Pure: server.ts reads Radar's store and passes the items here. The page
// gets the open items as cards, the snoozed ones in their own group, and the
// closed in the last week for the focus view's In progress and Closed lists.
import type { DetectionStatus, Item } from "../contract";
import {
  RECENT_CLOSED_LIMIT,
  RECENT_CLOSED_WINDOW_MS,
  type HomeItem,
  type Overview,
} from "./contract";

/** The fields of a Radar item that the Home page reads. */
export function toHomeItem(item: Item): HomeItem {
  return {
    id: item.id,
    threadId: item.threadId,
    projectId: item.projectId,
    threadTitle: item.threadTitle,
    projectName: item.projectName,
    kind: item.kind,
    question: item.question,
    context: item.context,
    options: item.options,
    recommendation: item.recommendation,
    source: item.source,
    card: item.card
      ? {
          interactionId: item.card.interactionId,
          headline: item.card.headline,
          decisions: item.card.decisions.map((decision) => ({
            question: decision.question,
            context: decision.context,
            options: decision.options.map((option) => ({ label: option.label, does: option.does })),
            suggested: decision.suggested,
          })),
        }
      : null,
    status: item.status,
    createdAt: item.createdAt,
    lastAskedAt: item.lastAskedAt,
    readAt: item.readAt,
    snoozedUntil: item.snoozedUntil,
    closedAt: item.closedAt,
    closeReason: item.closeReason,
    messageSeq: item.messageSeq,
    excerpt: item.excerpt,
    askCount: item.askCount,
    answer: item.answer,
    parentThreadId: item.parentThreadId,
  };
}

/** Sort and trim Radar's items into the Home overview. */
export function buildOverview(
  items: readonly Item[],
  now: number,
  detection: DetectionStatus,
): Overview {
  const open = items.filter((item) => item.status === "open").map(toHomeItem);
  const snoozed = items
    .filter((item) => item.status === "snoozed")
    .sort((a, b) => (a.snoozedUntil ?? 0) - (b.snoozedUntil ?? 0))
    .map(toHomeItem);
  const closed = items
    .filter(
      (item) =>
        item.status === "closed" &&
        item.closedAt !== null &&
        now - item.closedAt <= RECENT_CLOSED_WINDOW_MS &&
        // An archived thread is not something the user finished.
        item.closeReason !== "archived",
    )
    .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0))
    .slice(0, RECENT_CLOSED_LIMIT)
    .map(toHomeItem);
  return {
    open,
    snoozed,
    closed,
    snoozedCount: snoozed.length,
    unreadCount: open.filter((item) => item.readAt === null).length,
    detection,
  };
}
