// bb-plugin-home — the shared contract.
//
// server.ts, app.tsx and the tests build against this file. app.tsx imports
// types only. The Home page owns no items: it reads and acts on the Inbox
// plugin's items through server.ts, which calls the "inbox" plugin's RPC.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const PLUGIN_ID = "home";
export const INBOX_PLUGIN_ID = "inbox";
/** Realtime channel. server.ts publishes it after each action it proxies. */
export const HOME_CHANGED = "home-changed";
/** How long a closed item stays in the checklist, struck through. */
export const RECENT_CLOSED_WINDOW_MS = 24 * 60 * 60 * 1000;
/** The most closed items the checklist shows. */
export const RECENT_CLOSED_LIMIT = 3;
/** The longest reject reason, as the Inbox's `items_reject` takes it. */
export const REJECT_REASON_MAX = 500;

// ---------------------------------------------------------------------------
// Inbox items, as Home reads them
//
// A subset of the Inbox plugin's item schema (plugins/inbox/contract.ts). The
// enums are plain strings on purpose: a new kind or source in a newer Inbox
// must not hide the whole list. The page treats an unknown value as the
// closest known one.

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
  /** "decide" | "approve" | "do" in Inbox 0.2. */
  kind: z.string(),
  question: z.string(),
  context: z.string().nullable(),
  options: z.array(z.string()).nullable(),
  recommendation: z.string().nullable(),
  /** "card" | "tool" | "detected" in Inbox 0.2. */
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

export const inboxListSchema = z.object({ items: z.array(z.unknown()) });

export const cardAnswerSchema = z.union([
  z.strictObject({ option: z.number().int().nonnegative() }),
  z.strictObject({ text: z.string().trim().min(1).max(4_000) }),
]);
export type CardAnswer = z.infer<typeof cardAnswerSchema>;

// ---------------------------------------------------------------------------
// RPC contract (app.tsx → server.ts)

export const overviewSchema = z.object({
  /** False when the Inbox plugin is missing, stopped, or answered badly. */
  inboxAvailable: z.boolean(),
  /** A short line for the page when something is off; null when all is well. */
  notice: z.string().nullable(),
  /** Open items, newest ask first (the Inbox order). */
  open: z.array(homeItemSchema),
  /** Items closed in the last day, newest first, at most RECENT_CLOSED_LIMIT. */
  recentlyClosed: z.array(homeItemSchema),
  snoozedCount: z.number().int().nonnegative(),
  unreadCount: z.number().int().nonnegative(),
  /** Items the Inbox sent that Home could not read. */
  skippedCount: z.number().int().nonnegative(),
});
export type Overview = z.infer<typeof overviewSchema>;

const idInput = z.object({ id: z.string().min(1).max(64) });
const actionOutput = z.object({ ok: z.literal(true) });

export const rpcContract = defineRpcContract({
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
  home_dismiss: { input: idInput, output: actionOutput },
  home_mark_read: { input: idInput, output: actionOutput },
  /**
   * Close an item as "not an inbox item". The Inbox stores the reason so its
   * detection (and, for an agent's ask, the agent) learns from it.
   */
  home_reject: {
    input: idInput.extend({ reason: z.string().trim().min(1).max(REJECT_REASON_MAX) }),
    output: actionOutput,
  },
});
export type RpcContract = typeof rpcContract;
