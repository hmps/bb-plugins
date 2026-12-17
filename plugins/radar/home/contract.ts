// bb-plugin-radar — the Home page contract.
//
// The Home page shows Radar's items: the open ones as cards, the snoozed
// ones in a group of their own, and the ones closed in the last day. Its RPC
// methods (home_*) join Radar's contract in ../contract.ts, so this file
// imports nothing from there. page.tsx imports types only.
import { z } from "zod";

/** How long a closed item stays in the checklist, struck through. */
export const RECENT_CLOSED_WINDOW_MS = 24 * 60 * 60 * 1000;
/** The most closed items the checklist shows. */
export const RECENT_CLOSED_LIMIT = 3;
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
});
export type HomeItem = z.infer<typeof homeItemSchema>;

export const overviewSchema = z.object({
  /** Open items, newest ask first. */
  open: z.array(homeItemSchema),
  /** Snoozed items, the one that wakes first on top. */
  snoozed: z.array(homeItemSchema),
  /** Items closed in the last day, newest first, at most RECENT_CLOSED_LIMIT. */
  recentlyClosed: z.array(homeItemSchema),
  snoozedCount: z.number().int().nonnegative(),
  unreadCount: z.number().int().nonnegative(),
  /** Whether detection of asks in final replies runs, and why not. */
  detection: detectionSchema,
});
export type Overview = z.infer<typeof overviewSchema>;

const idInput = z.object({ id: z.string().min(1).max(64) });
const actionOutput = z.object({ ok: z.literal(true) });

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
} as const;
