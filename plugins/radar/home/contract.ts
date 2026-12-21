// bb-plugin-radar — the Home page contract.
//
// The Home page shows Radar's items: the open ones as cards, the snoozed
// ones in a group of their own, and the ones closed in the last day. Its RPC
// methods (home_*) join Radar's contract in ../contract.ts, so this file
// imports nothing from there. page.tsx imports types only.
import { z } from "zod";

/** How far back the focus view lists closed items. */
export const RECENT_CLOSED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** The most closed items the focus view lists. */
export const RECENT_CLOSED_LIMIT = 40;
/** The longest steer text, as a reply takes it. */
export const STEER_TEXT_MAX = 4_000;
/** The most agent messages the focus view timeline shows. */
export const TIMELINE_LIMIT = 8;
/** The longest reject reason, as items_reject takes it (LIMITS.rejectReason). */
export const REJECT_REASON_MAX = 500;

const cardAnswerSchema = z.union([
  z.strictObject({ option: z.number().int().nonnegative() }),
  z.strictObject({ text: z.string().trim().min(1).max(4_000) }),
]);
export type CardAnswer = z.infer<typeof cardAnswerSchema>;

/** The same shape as detectionStatusSchema in ../contract.ts. */
const detectionSchema = z.object({
  enabled: z.boolean(),
  reason: z.string().nullable(),
  model: z.string(),
});

// ---------------------------------------------------------------------------
// Items, as Home reads them
//
// A subset of the item schema (../contract.ts). The enums are plain strings
// on purpose: the page treats an unknown value as the closest known one.

const cardDecisionSchema = z.object({
  question: z.string(),
  context: z.string().catch(""),
  options: z.array(z.object({ label: z.string(), does: z.string().catch("") })),
  suggested: z.number().int().nonnegative().nullable().catch(null),
});
export type HomeCardDecision = z.infer<typeof cardDecisionSchema>;

const cardSchema = z.object({
  interactionId: z.string(),
  headline: z.string(),
  decisions: z.array(cardDecisionSchema).min(1),
});

export const homeItemSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  projectId: z.string().nullable(),
  threadTitle: z.string().nullable(),
  projectName: z.string().nullable(),
  /** "decide" | "approve" | "do". */
  kind: z.string(),
  question: z.string(),
  context: z.string().nullable(),
  options: z.array(z.string()).nullable(),
  recommendation: z.string().nullable(),
  /** "card" | "tool" | "detected". */
  source: z.string(),
  card: cardSchema.nullable().catch(null),
  /** "open" | "snoozed" | "closed". */
  status: z.string(),
  createdAt: z.number(),
  lastAskedAt: z.number(),
  readAt: z.number().nullable(),
  snoozedUntil: z.number().nullable(),
  closedAt: z.number().nullable(),
  closeReason: z.string().nullable(),
  messageSeq: z.number().int().nullable().optional(),
  /** The passage of the agent message a detected ask came from. */
  excerpt: z.string().nullable().optional(),
  /** What the user answered, when the item closed by an answer. */
  answer: z.string().nullable().optional(),
  /** How many times the agent asked. */
  askCount: z.number().int().positive().optional(),
  /** The source thread's parent at creation, or null. */
  parentThreadId: z.string().nullable().optional(),
});
export type HomeItem = z.infer<typeof homeItemSchema>;

export const overviewSchema = z.object({
  /** Open items, newest ask first. */
  open: z.array(homeItemSchema),
  /** Snoozed items, the one that wakes first on top. */
  snoozed: z.array(homeItemSchema),
  /**
   * Items closed in the last week, newest first, at most RECENT_CLOSED_LIMIT.
   * Archived threads' items are not in it.
   */
  closed: z.array(homeItemSchema),
  snoozedCount: z.number().int().nonnegative(),
  unreadCount: z.number().int().nonnegative(),
  /** Whether detection of asks in final replies runs, and why not. */
  detection: detectionSchema,
});
export type Overview = z.infer<typeof overviewSchema>;

const idInput = z.object({ id: z.string().min(1).max(64) });
const actionOutput = z.object({ ok: z.literal(true) });

const timelineMessageSchema = z.object({
  seq: z.number().int(),
  at: z.number(),
  text: z.string(),
});
export type TimelineMessage = z.infer<typeof timelineMessageSchema>;

/** The Home page's RPC methods. ../contract.ts adds them to Radar's contract. */
export const homeRpcMethods = {
  home_overview: { input: z.null(), output: overviewSchema },
  /**
   * Answer an item. Exactly one of `answers` (a card), `text` (a tool or
   * detected item, such as an option's text), or `acceptRecommendation`.
   */
  home_answer: {
    input: idInput.extend({
      answers: z.array(cardAnswerSchema).min(1).max(16).optional(),
      text: z.string().trim().min(1).max(4_000).optional(),
      acceptRecommendation: z.literal(true).optional(),
    }),
    output: actionOutput,
  },
  home_done: { input: idInput, output: actionOutput },
  home_snooze: {
    input: idInput.extend({ until: z.number().int().positive() }),
    output: actionOutput,
  },
  /** Wake a snoozed item now: it is open again. */
  home_unsnooze: { input: idInput, output: actionOutput },
  home_dismiss: { input: idInput, output: actionOutput },
  home_mark_read: { input: idInput, output: actionOutput },
  /**
   * Close an item as "not an inbox item". Radar stores the reason so its
   * detection (and, for an agent's ask, the agent) learns from it.
   */
  home_reject: {
    input: idInput.extend({ reason: z.string().trim().min(1).max(REJECT_REASON_MAX) }),
    output: actionOutput,
  },
  /** Send text to the item's thread. The item closes as answered. */
  home_steer: {
    input: idInput.extend({ text: z.string().trim().min(1).max(STEER_TEXT_MAX) }),
    output: actionOutput,
  },
  /** Close an item that the user handled elsewhere. No message is sent. */
  home_close: { input: idInput, output: actionOutput },
  /** Open an item that detection closed again (see items_reopen). */
  home_reopen: { input: idInput, output: actionOutput },
  /**
   * Mark several items already resolved at once, as home_dismiss does for
   * each: no message; a card is cancelled; one action-log row per item.
   * Items closed meanwhile are skipped. `failed` lists the ids that could not
   * be resolved.
   */
  home_dismiss_many: {
    input: z.object({ ids: z.array(z.string().min(1).max(64)).min(1).max(100) }),
    output: z.object({ resolved: z.number().int().nonnegative(), failed: z.array(z.string()) }),
  },
  /** Hand the item to the parent thread of its thread. */
  home_hand_to_parent: { input: idInput, output: actionOutput },
  /**
   * The newest agent messages of the item's thread, oldest first, at most
   * TIMELINE_LIMIT. Empty when the events cannot be read.
   */
  home_timeline: {
    input: idInput,
    output: z.object({ messages: z.array(timelineMessageSchema) }),
  },
} as const;
