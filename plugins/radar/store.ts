// bb-plugin-inbox store: the items table and the detection log.
//
// Plain functions over a better-sqlite3 database and an injected clock, so
// tests run without a bb host. The store never publishes; the server does
// that after each write.
import { randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import {
  LIMITS,
  type Card,
  type CloseReason,
  type DetectionOutcome,
  type Item,
  type ItemKind,
  type ItemSource,
  type RejectedExample,
} from "./contract";

type Db = Database.Database;

export const DETECTION_LOG_KEEP = 2000;
const ANSWER_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS items (
     id TEXT PRIMARY KEY,
     thread_id TEXT NOT NULL,
     project_id TEXT,
     thread_title TEXT,
     project_name TEXT,
     parent_thread_id TEXT,
     kind TEXT NOT NULL,
     question TEXT NOT NULL,
     question_norm TEXT NOT NULL,
     context TEXT,
     options TEXT,
     recommendation TEXT,
     ref TEXT,
     source TEXT NOT NULL,
     card TEXT,
     interaction_id TEXT,
     status TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     last_asked_at INTEGER NOT NULL,
     ask_count INTEGER NOT NULL,
     read_at INTEGER,
     snoozed_until INTEGER,
     closed_at INTEGER,
     close_reason TEXT,
     answer TEXT,
     message_seq INTEGER,
     excerpt TEXT,
     ask_key TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS items_thread ON items (thread_id, status)`,
  `CREATE INDEX IF NOT EXISTS items_status ON items (status, last_asked_at)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS items_interaction ON items (interaction_id)
     WHERE interaction_id IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS detection_log (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     thread_id TEXT NOT NULL,
     at INTEGER NOT NULL,
     outcome TEXT NOT NULL,
     scores TEXT,
     pass_two_ran INTEGER NOT NULL,
     created_ids TEXT NOT NULL,
     repeated_ids TEXT NOT NULL,
     resolved_ids TEXT NOT NULL,
     duration_ms INTEGER NOT NULL,
     error TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS rejected_examples (
     id TEXT PRIMARY KEY,
     item_id TEXT NOT NULL,
     source TEXT NOT NULL,
     kind TEXT NOT NULL,
     question TEXT NOT NULL,
     question_norm TEXT NOT NULL,
     excerpt TEXT,
     reason TEXT NOT NULL,
     created_at INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS rejected_examples_created ON rejected_examples (created_at)`,
  // One row per user action on an item (LogAction). No foreign key:
  // the rows outlive the item and its example.
  `CREATE TABLE IF NOT EXISTS action_log (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     at INTEGER NOT NULL,
     action TEXT NOT NULL,
     item_id TEXT NOT NULL,
     kind TEXT NOT NULL,
     source TEXT NOT NULL,
     project_id TEXT,
     project_name TEXT,
     thread_id TEXT NOT NULL,
     question TEXT NOT NULL,
     age_ms INTEGER NOT NULL,
     reason TEXT,
     example_id TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS action_log_at ON action_log (at)`,
  `CREATE INDEX IF NOT EXISTS action_log_example ON action_log (example_id)`,
  // Rejects from before the log: copy each example once, with what the item
  // still tells (project, thread, age).
  `INSERT INTO action_log
     (at, action, item_id, kind, source, project_id, project_name, thread_id, question, age_ms, reason, example_id)
   SELECT e.created_at, 'rejected', e.item_id, e.kind, e.source, i.project_id, i.project_name,
          COALESCE(i.thread_id, ''), e.question, MAX(0, e.created_at - COALESCE(i.created_at, e.created_at)),
          e.reason, e.id
     FROM rejected_examples e LEFT JOIN items i ON i.id = e.item_id
    WHERE e.id NOT IN (SELECT example_id FROM action_log WHERE example_id IS NOT NULL)
    ORDER BY e.created_at`,
];

/**
 * "resolved" and "rejected": the user's Already resolved and Don't show again.
 * "auto-resolved": a user message in the thread answered the item.
 * "reopened": the user opened an auto-closed item again.
 */
export const LOG_ACTIONS = ["resolved", "rejected", "auto-resolved", "reopened"] as const;
export type LogAction = (typeof LOG_ACTIONS)[number];

/** One row of the action log. */
export interface ActionLogEntry {
  id: number;
  at: number;
  action: LogAction;
  itemId: string;
  kind: string;
  source: string;
  projectId: string | null;
  projectName: string | null;
  threadId: string;
  question: string;
  ageMs: number;
  reason: string | null;
}

/**
 * Masks tokens that look like credentials: known key prefixes, bearer
 * tokens, `key=value` secrets, and long unbroken base64 or hex runs.
 * Examples go into prompts, so they must not carry secrets. A secret key is
 * any name that holds a secret word, such as `api key`, `access_token`, or
 * `PASSWORD_HASH`. Up to 40 characters of the same line (quotes, escapes,
 * other letters, then any whitespace) may stand between the secret word and
 * its `:` or `=` (also URL-encoded). All the text after the separator and its spaces or
 * tabs is masked: value formats (shell, JSON, YAML, .env, URLs) differ too
 * much to find where a value ends. This mask runs first, so no
 * other mask can take part of the key away. All the text after `Bearer` and
 * whitespace is masked the same way. A token with a known prefix and a long
 * run are masked up to the next whitespace.
 */
export function redactSecrets(text: string): string {
  const key = /(?:(?:api|access|private)[_\s-]?key|token|secret|passw(?:or)?d|passphrase|pwd|credential|authorization)[^\r\n]{0,40}?\s*(?:[:=]|%3[ad])[ \t]*/iu.exec(text);
  if (key) {
    const end = key.index + key[0].length;
    if (end < text.length) text = `${text.slice(0, end)}[redacted]`;
  }
  return text
    .replace(/\b(Bearer\s+)\S[\s\S]*/i, "$1[redacted]")
    .replace(/[A-Za-z0-9+/_-]{40,}\S*/g, "[redacted]")
    .replace(/(?<![A-Za-z0-9])(?:sk|pk|rk|ghp|gho|ghs|ghu|github_pat|xox[abpr]|glpat|AKIA)[-_A-Za-z0-9]{8,}\S*/g, "[redacted]");
}

/** Creates the tables when they do not exist. Safe to run on every load. */
export function initStore(db: Db): void {
  for (const statement of SCHEMA) db.exec(statement);
  // 0.1.4 added items.excerpt. Older stores get the column; old rows keep NULL.
  const columns = db.prepare(`PRAGMA table_info(items)`).all() as { name: string }[];
  if (!columns.some(({ name }) => name === "excerpt")) {
    db.exec(`ALTER TABLE items ADD COLUMN excerpt TEXT`);
  }
  if (!columns.some(({ name }) => name === "ask_key")) {
    db.exec(`ALTER TABLE items ADD COLUMN ask_key TEXT`);
  }
}

/** "inb_" + 10 url-safe random characters. */
export function newItemId(): string {
  return `inb_${randomBytes(8).toString("base64url").slice(0, 10)}`;
}

/** "rej_" + 10 url-safe random characters. */
export function newExampleId(): string {
  return `rej_${randomBytes(8).toString("base64url").slice(0, 10)}`;
}

/** Lowercase, collapse whitespace, drop trailing punctuation. Used for repeats. */
export function normalizeQuestion(question: string): string {
  return question
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\s?.!:;,]+$/, "");
}

export function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/**
 * The display fields of a card item that becomes a plain item: one decision's
 * option labels and suggested option, and every decision in the context. The
 * choices come first; a long context is clipped after them.
 */
export function cardAsPlainItem(item: Pick<Item, "card" | "context" | "options" | "recommendation">): {
  options: string[] | null;
  recommendation: string | null;
  context: string | null;
} {
  const decisions = item.card?.decisions ?? [];
  if (!decisions.length) return { options: item.options, recommendation: item.recommendation, context: item.context };
  const single = decisions.length === 1 ? decisions[0]! : null;
  const options = single ? cleanOptions(single.options.map((option) => option.label)) : null;
  const suggested = single && single.suggested !== null ? single.options[single.suggested]?.label : undefined;
  const title = (question: string, index: number) =>
    decisions.length > 1 ? `**${index + 1}. ${question}**` : `**${question}**`;
  // Every choice first, then the longer decision contexts.
  const choices = decisions.map((decision, index) => [
    title(decision.question, index),
    ...decision.options.map((option, at) =>
      `- ${option.label}${option.does ? ` — ${option.does}` : ""}${at === decision.suggested ? " (suggested)" : ""}`),
  ].join("\n"));
  const contexts = decisions
    .map((decision, index) => (decision.context.trim() ? `${title(decision.question, index)}\n${decision.context.trim()}` : ""));
  return {
    options,
    recommendation: suggested ? clip(suggested, LIMITS.recommendation) : item.recommendation,
    context: clip([...choices, item.context?.trim(), ...contexts].filter(Boolean).join("\n\n"), LIMITS.context),
  };
}

function clipOrNull(value: string | null | undefined, max: number): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : clip(trimmed, max);
}

function cleanOptions(options: readonly string[] | null | undefined): string[] | null {
  if (!options) return null;
  const list = options
    .map((option) => option.trim())
    .filter((option) => option !== "")
    .slice(0, LIMITS.options)
    .map((option) => clip(option, LIMITS.option));
  return list.length === 0 ? null : list;
}

interface ItemRow {
  id: string;
  thread_id: string;
  project_id: string | null;
  thread_title: string | null;
  project_name: string | null;
  parent_thread_id: string | null;
  kind: string;
  question: string;
  context: string | null;
  options: string | null;
  recommendation: string | null;
  ref: string | null;
  source: string;
  card: string | null;
  status: string;
  created_at: number;
  updated_at: number;
  last_asked_at: number;
  ask_count: number;
  read_at: number | null;
  snoozed_until: number | null;
  closed_at: number | null;
  close_reason: string | null;
  answer: string | null;
  message_seq: number | null;
  excerpt: string | null;
}

function toItem(row: ItemRow): Item {
  return {
    id: row.id,
    threadId: row.thread_id,
    projectId: row.project_id,
    threadTitle: row.thread_title,
    projectName: row.project_name,
    parentThreadId: row.parent_thread_id,
    kind: row.kind as ItemKind,
    question: row.question,
    context: row.context,
    options: row.options === null ? null : (JSON.parse(row.options) as string[]),
    recommendation: row.recommendation,
    ref: row.ref,
    source: row.source as ItemSource,
    card: row.card === null ? null : (JSON.parse(row.card) as Card),
    status: row.status as Item["status"],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastAskedAt: row.last_asked_at,
    askCount: row.ask_count,
    readAt: row.read_at,
    snoozedUntil: row.snoozed_until,
    closedAt: row.closed_at,
    closeReason: row.close_reason as CloseReason | null,
    answer: row.answer,
    messageSeq: row.message_seq,
    excerpt: row.excerpt,
  };
}

/** Facts about the source thread, snapshotted on the item. */
export interface ThreadSnapshot {
  threadId: string;
  projectId: string | null;
  threadTitle: string | null;
  projectName: string | null;
  parentThreadId: string | null;
}

/** The ask fields a new item or a repeat carries. */
export interface AskFields {
  kind: ItemKind;
  question: string;
  key?: string;
  context?: string | null;
  options?: readonly string[] | null;
  recommendation?: string | null;
  ref?: string | null;
  excerpt?: string | null;
}

export interface NewItem extends ThreadSnapshot, AskFields {
  source: ItemSource;
  card?: Card | null;
  messageSeq?: number | null;
}

export interface DetectionLogRow {
  id: number;
  threadId: string;
  at: number;
  /** "answer-miss" and "answer-error": an answer check that closed nothing. */
  outcome: DetectionOutcome | "answered-in-thread" | "answer-miss" | "answer-error" | "active-thread";
  scores: unknown;
  passTwoRan: boolean;
  createdIds: string[];
  repeatedIds: string[];
  resolvedIds: string[];
  durationMs: number;
  error: string | null;
}

export interface Counts {
  openCount: number;
  snoozedCount: number;
  unreadCount: number;
}

export type Store = ReturnType<typeof createStore>;

export function createStore(
  db: Db,
  now: () => number = Date.now,
  /** Called when a read wakes snoozed items, so the caller can publish. */
  onWake: () => void = () => {},
) {
  initStore(db);

  const one = (sql: string, ...params: unknown[]): Item | null => {
    const row = db.prepare(sql).get(...params) as ItemRow | undefined;
    return row === undefined ? null : toItem(row);
  };
  const many = (sql: string, ...params: unknown[]): Item[] =>
    (db.prepare(sql).all(...params) as ItemRow[]).map(toItem);

  /**
   * Turns snoozed items whose time passed back into open, unread items.
   * Returns the number of items it woke.
   */
  function wakeSnoozed(): number {
    const at = now();
    const woken = db
      .prepare(
        `UPDATE items
            SET status = 'open', snoozed_until = NULL, read_at = NULL,
                updated_at = MAX(updated_at + 1, ?)
          WHERE status = 'snoozed' AND snoozed_until <= ?`,
      )
      .run(at, at).changes;
    if (woken > 0) onWake();
    return woken;
  }

  function get(id: string): Item | null {
    wakeSnoozed();
    return one(`SELECT * FROM items WHERE id = ?`, id);
  }

  function require(id: string): Item {
    const item = get(id);
    if (item === null) throw new Error(`no inbox item ${id}`);
    return item;
  }

  function insert(input: NewItem): Item {
    const at = now();
    const id = newItemId();
    const question = clip(input.question.trim(), LIMITS.question);
    const options = cleanOptions(input.options);
    db.prepare(
      `INSERT INTO items (
         id, thread_id, project_id, thread_title, project_name, parent_thread_id,
         kind, question, question_norm, context, options, recommendation, ref,
         source, card, interaction_id, status, created_at, updated_at,
         last_asked_at, ask_count, read_at, snoozed_until, closed_at,
         close_reason, answer, message_seq, excerpt, ask_key
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, 1,
                 NULL, NULL, NULL, NULL, NULL, ?, ?, ?)`,
    ).run(
      id,
      input.threadId,
      input.projectId,
      input.threadTitle,
      input.projectName,
      input.parentThreadId,
      input.kind,
      question,
      normalizeQuestion(question),
      clipOrNull(input.context, LIMITS.context),
      options === null ? null : JSON.stringify(options),
      clipOrNull(input.recommendation, LIMITS.recommendation),
      clipOrNull(input.ref, LIMITS.ref),
      input.source,
      input.card ? JSON.stringify(input.card) : null,
      input.card ? input.card.interactionId : null,
      at,
      at,
      at,
      input.messageSeq ?? null,
      clipOrNull(input.excerpt, LIMITS.excerpt),
      input.key ?? null,
    );
    return require(id);
  }

  /**
   * A repeat of an open ask: bump askCount and lastAskedAt, refresh the
   * fields the new ask carries (a detected repeat can reword the question). Never changes status or read state.
   */
  function bump(id: string, fields: Partial<AskFields> & { snapshot?: ThreadSnapshot }): Item {
    const item = require(id);
    const at = now();
    const options =
      fields.options === undefined ? item.options : cleanOptions(fields.options);
    const question = fields.question?.trim() ? clip(fields.question.trim(), LIMITS.question) : item.question;
    db.prepare(
      `UPDATE items
          SET ask_count = ask_count + 1, last_asked_at = ?,
              updated_at = MAX(updated_at + 1, ?),
              question = ?, question_norm = ?, context = ?, options = ?, recommendation = ?, ref = ?,
              excerpt = ?, thread_title = ?, project_name = ?, ask_key = COALESCE(ask_key, ?)
        WHERE id = ?`,
    ).run(
      at,
      at,
      question,
      normalizeQuestion(question),
      fields.context === undefined ? item.context : clipOrNull(fields.context, LIMITS.context),
      options === null ? null : JSON.stringify(options),
      fields.recommendation === undefined
        ? item.recommendation
        : clipOrNull(fields.recommendation, LIMITS.recommendation),
      fields.ref === undefined || fields.ref === null ? item.ref : clipOrNull(fields.ref, LIMITS.ref),
      fields.excerpt === undefined || fields.excerpt === null
        ? item.excerpt
        : clipOrNull(fields.excerpt, LIMITS.excerpt),
      fields.snapshot?.threadTitle ?? item.threadTitle,
      fields.snapshot?.projectName ?? item.projectName,
      fields.key ?? null,
      id,
    );
    return require(id);
  }

  /** Match within the project, or within the source thread if its project is unknown. */
  function findRepeat(snapshot: ThreadSnapshot, input: AskFields): Item | null {
    const key = input.key ?? null;
    return one(
      `SELECT * FROM items
        WHERE source = 'tool' AND kind = @kind
          AND (project_id = @project OR (
            thread_id = @thread AND (project_id IS NULL OR @project IS NULL)
          ))
          AND (ask_key = @key OR ((ask_key IS NULL OR @key IS NULL) AND question_norm = @question))
          AND (status != 'closed' OR (
            close_reason IN ('answered', 'answered-in-thread') AND answer IS NOT NULL AND closed_at >= @cutoff
          ))
        ORDER BY CASE WHEN ask_key = @key THEN 0 ELSE 1 END,
                 status = 'closed', COALESCE(closed_at, last_asked_at) DESC, id
        LIMIT 1`,
      {
        kind: input.kind,
        project: snapshot.projectId,
        thread: snapshot.threadId,
        key,
        question: normalizeQuestion(input.question),
        cutoff: now() - ANSWER_MAX_AGE_MS,
      },
    );
  }

  /** The item that mirrors a card, in any status. */
  function byInteraction(interactionId: string): Item | null {
    return one(`SELECT * FROM items WHERE interaction_id = ?`, interactionId);
  }

  function markRead(id: string): Item {
    const item = require(id);
    if (item.readAt !== null) return item;
    const at = now();
    db.prepare(`UPDATE items SET read_at = ?, updated_at = MAX(updated_at + 1, ?) WHERE id = ?`).run(at, at, id);
    return require(id);
  }

  function snooze(id: string, until: number): Item {
    require(id);
    db.prepare(
      `UPDATE items SET status = 'snoozed', snoozed_until = ?, updated_at = MAX(updated_at + 1, ?)
        WHERE id = ? AND status != 'closed'`,
    ).run(until, now(), id);
    return require(id);
  }

  function unsnooze(id: string): Item {
    require(id);
    db.prepare(
      `UPDATE items SET status = 'open', snoozed_until = NULL, updated_at = MAX(updated_at + 1, ?)
        WHERE id = ? AND status = 'snoozed'`,
    ).run(now(), id);
    return require(id);
  }

  /** Sets the message that the item points to in its thread. */
  function setMessageSeq(id: string, messageSeq: number): Item {
    db.prepare(`UPDATE items SET message_seq = ? WHERE id = ?`).run(messageSeq, id);
    return require(id);
  }

  /** Closes an item. A closed item stays as it was. */
  function close(id: string, reason: CloseReason, answer: string | null = null): Item {
    const at = now();
    db.prepare(
      `UPDATE items
          SET status = 'closed', closed_at = ?, updated_at = MAX(updated_at + 1, ?), close_reason = ?,
              answer = ?, snoozed_until = NULL
        WHERE id = ? AND status != 'closed'`,
    ).run(at, at, reason, answer === null ? null : clip(answer, LIMITS.answer), id);
    return require(id);
  }

  /**
   * Opens a closed item again, unread, with no answer. A card item becomes a
   * plain item: its card was cancelled, so an answer goes to the thread as a
   * message.
   */
  /**
   * Opens a closed item again. A card item becomes a plain ("tool") item: its
   * card was cancelled, so answers go to the thread as text. The card data
   * stays as a detached copy (no interaction id), so the answer check still
   * sees every decision. One decision's choices become the options, and the
   * decisions are written into the context for display.
   */
  function reopen(id: string): Item {
    const at = now();
    const before = require(id);
    const plain = before.source === "card" && before.card ? cardAsPlainItem(before) : null;
    db.prepare(
      `UPDATE items
          SET status = 'open', closed_at = NULL, close_reason = NULL, answer = NULL, read_at = NULL,
              updated_at = MAX(updated_at + 1, ?),
              source = CASE WHEN source = 'card' THEN 'tool' ELSE source END,
              interaction_id = NULL,
              options = CASE WHEN ? THEN ? ELSE options END,
              recommendation = CASE WHEN ? THEN ? ELSE recommendation END,
              context = CASE WHEN ? THEN ? ELSE context END
        WHERE id = ? AND status = 'closed'`,
    ).run(
      at,
      plain ? 1 : 0, plain?.options ? JSON.stringify(plain.options) : null,
      plain ? 1 : 0, plain?.recommendation ?? null,
      plain ? 1 : 0, plain?.context ?? null,
      id,
    );
    return require(id);
  }

  /** Closes every not-closed item of a thread. Returns their ids. */
  function closeThread(threadId: string, reason: CloseReason): string[] {
    const ids = (
      db
        .prepare(`SELECT id FROM items WHERE thread_id = ? AND status != 'closed'`)
        .all(threadId) as { id: string }[]
    ).map((row) => row.id);
    for (const id of ids) close(id, reason);
    return ids;
  }

  /** Open and snoozed items, newest ask first. Closed ones too when asked. */
  function list(options: { includeClosed?: boolean; closedLimit?: number } = {}): Item[] {
    wakeSnoozed();
    const live = many(
      `SELECT * FROM items WHERE status != 'closed' ORDER BY last_asked_at DESC, id`,
    );
    if (!options.includeClosed) return live;
    const closed = many(
      `SELECT * FROM items WHERE status = 'closed' ORDER BY closed_at DESC, id LIMIT ?`,
      options.closedLimit ?? 200,
    );
    return [...live, ...closed];
  }

  /** Open and snoozed items of one thread; closed ones too when asked, plus whether more closed rows exist. */
  function listThreadPage(
    threadId: string,
    options: { includeClosed?: boolean; closedLimit?: number } = {},
  ): { items: Item[]; hasMoreClosed: boolean } {
    wakeSnoozed();
    const live = many(
      `SELECT * FROM items WHERE thread_id = ? AND status != 'closed'
        ORDER BY last_asked_at DESC, id`,
      threadId,
    );
    if (!options.includeClosed) return { items: live, hasMoreClosed: false };
    const limit = options.closedLimit ?? 200;
    const closed = many(
      `SELECT * FROM items WHERE thread_id = ? AND status = 'closed'
        ORDER BY closed_at DESC, id LIMIT ?`,
      threadId,
      limit + 1,
    );
    const hasMoreClosed = closed.length > limit;
    return {
      items: [...live, ...(hasMoreClosed ? closed.slice(0, limit) : closed)],
      hasMoreClosed,
    };
  }

  /** Open and snoozed items of one thread; closed ones too when asked. */
  function threadItems(
    threadId: string,
    options: { includeClosed?: boolean; closedLimit?: number } = {},
  ): Item[] {
    return listThreadPage(threadId, options).items;
  }

  /** Not-closed card items, optionally of one thread. */
  function liveCards(threadId?: string): Item[] {
    return threadId === undefined
      ? many(`SELECT * FROM items WHERE source = 'card' AND status != 'closed'`)
      : many(
          `SELECT * FROM items WHERE source = 'card' AND status != 'closed' AND thread_id = ?`,
          threadId,
        );
  }

  function counts(): Counts {
    wakeSnoozed();
    const row = db
      .prepare(
        `SELECT
           SUM(status = 'open') AS open_count,
           SUM(status = 'snoozed') AS snoozed_count,
           SUM(status = 'open' AND read_at IS NULL) AS unread_count
         FROM items`,
      )
      .get() as { open_count: number | null; snoozed_count: number | null; unread_count: number | null };
    return {
      openCount: row.open_count ?? 0,
      snoozedCount: row.snoozed_count ?? 0,
      unreadCount: row.unread_count ?? 0,
    };
  }

  /** The oldest open item's createdAt, or null. */
  function oldestOpenAt(): number | null {
    wakeSnoozed();
    const row = db
      .prepare(`SELECT MIN(created_at) AS at FROM items WHERE status = 'open'`)
      .get() as { at: number | null };
    return row.at;
  }

  function logDetection(row: Omit<DetectionLogRow, "id">): void {
    db.prepare(
      `INSERT INTO detection_log
         (thread_id, at, outcome, scores, pass_two_ran, created_ids, repeated_ids,
          resolved_ids, duration_ms, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.threadId,
      row.at,
      row.outcome,
      row.scores === null || row.scores === undefined ? null : JSON.stringify(row.scores),
      row.passTwoRan ? 1 : 0,
      JSON.stringify(row.createdIds),
      JSON.stringify(row.repeatedIds),
      JSON.stringify(row.resolvedIds),
      Math.max(0, Math.round(row.durationMs)),
      row.error,
    );
    db.prepare(
      `DELETE FROM detection_log
        WHERE id NOT IN (SELECT id FROM detection_log ORDER BY id DESC LIMIT ?)`,
    ).run(DETECTION_LOG_KEEP);
  }

  function listDetections(limit: number): DetectionLogRow[] {
    const rows = db
      .prepare(`SELECT * FROM detection_log ORDER BY id DESC LIMIT ?`)
      .all(limit) as {
      id: number;
      thread_id: string;
      at: number;
      outcome: string;
      scores: string | null;
      pass_two_ran: number;
      created_ids: string;
      repeated_ids: string;
      resolved_ids: string;
      duration_ms: number;
      error: string | null;
    }[];
    return rows.map((row) => ({
      id: row.id,
      threadId: row.thread_id,
      at: row.at,
      outcome: row.outcome as DetectionLogRow["outcome"],
      scores: row.scores === null ? null : JSON.parse(row.scores),
      passTwoRan: row.pass_two_ran === 1,
      createdIds: JSON.parse(row.created_ids) as string[],
      repeatedIds: JSON.parse(row.repeated_ids) as string[],
      resolvedIds: JSON.parse(row.resolved_ids) as string[],
      durationMs: row.duration_ms,
      error: row.error,
    }));
  }

  interface ExampleRow {
    id: string;
    item_id: string;
    source: string;
    kind: string;
    question: string;
    excerpt: string | null;
    reason: string;
    created_at: number;
  }
  const toExample = (row: ExampleRow): RejectedExample => ({
    id: row.id,
    itemId: row.item_id,
    source: row.source as ItemSource,
    kind: row.kind as ItemKind,
    question: row.question,
    excerpt: row.excerpt,
    reason: row.reason,
    createdAt: row.created_at,
  });

  /**
   * Stores a rejected item as a labeled example: its question, kind,
   * source, a short excerpt (source passage, else context), and the reason.
   * Text is scrubbed of secret-like tokens.
   */
  function addExample(item: Item, reason: string): RejectedExample {
    const id = newExampleId();
    const question = clip(redactSecrets(item.question), LIMITS.question);
    const passage = item.excerpt ?? item.context;
    db.prepare(
      `INSERT INTO rejected_examples
         (id, item_id, source, kind, question, question_norm, excerpt, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      item.id,
      item.source,
      item.kind,
      question,
      normalizeQuestion(question),
      clipOrNull(passage === null ? null : redactSecrets(passage), LIMITS.exampleExcerpt),
      clip(redactSecrets(reason.trim()), LIMITS.rejectReason),
      now(),
    );
    return toExample(db.prepare(`SELECT * FROM rejected_examples WHERE id = ?`).get(id) as ExampleRow);
  }

  /** Every stored example, newest first. */
  function listExamples(): RejectedExample[] {
    return (
      db.prepare(`SELECT * FROM rejected_examples ORDER BY created_at DESC, rowid DESC`).all() as ExampleRow[]
    ).map(toExample);
  }

  /** The newest examples, one per question, at most `limit`. For prompts. */
  function promptExamples(limit: number): RejectedExample[] {
    return (
      db
        .prepare(
          `SELECT * FROM rejected_examples e
            WHERE NOT EXISTS (
              SELECT 1 FROM rejected_examples n
               WHERE n.question_norm = e.question_norm
                 AND (n.created_at > e.created_at OR (n.created_at = e.created_at AND n.rowid > e.rowid))
            )
            ORDER BY created_at DESC, rowid DESC
            LIMIT ?`,
        )
        .all(limit) as ExampleRow[]
    ).map(toExample);
  }

  function deleteExample(id: string): boolean {
    return db.prepare(`DELETE FROM rejected_examples WHERE id = ?`).run(id).changes > 0;
  }

  /** Logs that the user resolved or rejected an item. Text is scrubbed. */
  function logAction(item: Item, action: LogAction, reason: string | null, exampleId: string | null = null): void {
    const at = now();
    db.prepare(
      `INSERT INTO action_log
         (at, action, item_id, kind, source, project_id, project_name, thread_id, question, age_ms, reason, example_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      at,
      action,
      item.id,
      item.kind,
      item.source,
      item.projectId,
      item.projectName,
      item.threadId,
      clip(redactSecrets(item.question), LIMITS.question),
      Math.max(0, at - item.createdAt),
      reason === null ? null : clip(redactSecrets(reason.trim()), LIMITS.rejectReason),
      exampleId,
    );
  }

  /** The newest log rows first, optionally one action only. */
  function listActions(options: { action?: LogAction; limit?: number } = {}): ActionLogEntry[] {
    const rows = db
      .prepare(
        `SELECT * FROM action_log WHERE (? IS NULL OR action = ?) ORDER BY at DESC, id DESC LIMIT ?`,
      )
      .all(options.action ?? null, options.action ?? null, options.limit ?? 50) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: row.id as number,
      at: row.at as number,
      action: row.action as LogAction,
      itemId: row.item_id as string,
      kind: row.kind as string,
      source: row.source as string,
      projectId: row.project_id as string | null,
      projectName: row.project_name as string | null,
      threadId: row.thread_id as string,
      question: row.question as string,
      ageMs: row.age_ms as number,
      reason: row.reason as string | null,
    }));
  }

  return {
    logAction,
    listActions,
    addExample,
    listExamples,
    promptExamples,
    deleteExample,
    wakeSnoozed,
    get,
    require,
    insert,
    bump,
    findRepeat,
    byInteraction,
    markRead,
    snooze,
    unsnooze,
    setMessageSeq,
    close,
    reopen,
    closeThread,
    list,
    listThreadPage,
    threadItems,
    liveCards,
    counts,
    oldestOpenAt,
    logDetection,
    listDetections,
  };
}
