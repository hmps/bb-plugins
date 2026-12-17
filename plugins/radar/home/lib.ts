// Pure logic for the Home page: greeting, summary lines, card actions, and
// times. No React, no SDK runtime; app.tsx and the tests import it.
import type { CardAnswer, HomeItem } from "./contract";

// ---------------------------------------------------------------------------
// Greeting and summary

export function greetingFor(hour: number): string {
  if (hour >= 5 && hour < 12) return "Good morning";
  if (hour >= 12 && hour < 17) return "Good afternoon";
  if (hour >= 17 && hour < 23) return "Good evening";
  return "Working late";
}

/** The page is in English, so its dates are too, whatever the system locale. */
export const DATE_LOCALE = "en-US";

/** "Thursday, December 10", for the second greeting line without a name. */
export function dayLine(now: number): string {
  return new Date(now).toLocaleDateString(DATE_LOCALE, {
    weekday: "long",
    month: "long",
    day: "numeric",
  });
}

const WORDS = [
  "Zero", "One", "Two", "Three", "Four", "Five", "Six",
  "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve",
];

export function countWord(n: number): string {
  return WORDS[n] ?? String(n);
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

export function clip(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  // Cut at a word boundary when one is near, not inside a word.
  const head = line.slice(0, max - 1);
  const space = head.lastIndexOf(" ");
  const cut = space >= max * 0.6 ? head.slice(0, space) : head;
  return `${cut.replace(/[\s,;:.-]+$/, "")}…`;
}

export interface SummaryInput {
  open: readonly Pick<HomeItem, "kind" | "projectName" | "readAt">[];
  snoozedCount: number;
  /** Threads that run now. */
  runningCount: number;
}

export interface Summary {
  /** "I checked your inbox and 2 running threads." */
  checked: string;
  /** "Three things are ready for your review." */
  ready: string;
  /**
   * "3 decisions and 1 approval across web and api. 2 of them are new.", or
   * null. Built from whole words and names only: it never cuts text.
   */
  hint: string | null;
}

/** "a", "a and b", "a, b, and c". */
export function listWords(words: readonly string[]): string {
  if (words.length <= 1) return words[0] ?? "";
  if (words.length === 2) return `${words[0]} and ${words[1]}`;
  return `${words.slice(0, -1).join(", ")}, and ${words.at(-1)}`;
}

const KIND_NOUNS: Record<KnownKind, [one: string, many: string]> = {
  decide: ["decision", "decisions"],
  approve: ["approval", "approvals"],
  do: ["to-do", "to-dos"],
};

/** Projects named in full before "and N more". */
const PROJECTS_NAMED = 2;

/** "across web, api, and 3 more", most items first; null with no project. */
function projectPhrase(open: SummaryInput["open"]): string | null {
  const counts = new Map<string, number>();
  for (const item of open) {
    const name = item.projectName?.trim();
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const names = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name]) => name);
  if (names.length === 0) return null;
  if (names.length === 1) return `in ${names[0]}`;
  // "and 1 more" reads worse than the third name, so name up to three.
  if (names.length <= PROJECTS_NAMED + 1) return `across ${listWords(names)}`;
  const rest = names.length - PROJECTS_NAMED;
  return `across ${listWords([...names.slice(0, PROJECTS_NAMED), `${rest} more`])}`;
}

/** The two summary lines and the small hint under them. Deterministic. */
export function summarize({ open, snoozedCount, runningCount }: SummaryInput): Summary {
  const runningPart =
    runningCount > 0
      ? `${runningCount} running ${plural(runningCount, "thread", "threads")}`
      : null;

  const checked = `I checked your inbox${runningPart ? ` and ${runningPart}` : ""}.`;

  let ready: string;
  if (open.length === 0) ready = "Nothing waits on you right now.";
  else if (open.length === 1) ready = "One thing is ready for your review.";
  else ready = `${countWord(open.length)} things are ready for your review.`;

  const sentences: string[] = [];
  if (open.length > 0) {
    const kinds = (["decide", "approve", "do"] as const)
      .map((kind) => {
        const n = open.filter((item) => kindOf(item) === kind).length;
        const [one, many] = KIND_NOUNS[kind];
        return n > 0 ? `${n} ${plural(n, one, many)}` : null;
      })
      .filter((part): part is string => part !== null);
    const where = projectPhrase(open);
    sentences.push(`${listWords(kinds)}${where ? ` ${where}` : ""}.`);

    const unread = open.filter((item) => item.readAt === null).length;
    // All new or none new says nothing the dots do not show.
    if (unread > 0 && unread < open.length) {
      sentences.push(`${unread} of them ${plural(unread, "is", "are")} new.`);
    }
  }
  if (snoozedCount > 0) {
    sentences.push(
      open.length > 0
        ? `${snoozedCount} more ${plural(snoozedCount, "is", "are")} snoozed.`
        : `${snoozedCount} ${plural(snoozedCount, "item is", "items are")} snoozed for later.`,
    );
  }
  return { checked, ready, hint: sentences.length > 0 ? sentences.join(" ") : null };
}

// ---------------------------------------------------------------------------
// Items

export type KnownKind = "decide" | "approve" | "do";

export function kindOf(item: Pick<HomeItem, "kind">): KnownKind {
  return item.kind === "approve" || item.kind === "do" ? item.kind : "decide";
}

export const KIND_LABELS: Record<KnownKind, string> = {
  decide: "Decision",
  approve: "Approval",
  do: "To do",
};

/** "Project › Thread" parts; either part can be missing. */
export function breadcrumb(item: Pick<HomeItem, "projectName" | "threadTitle">): string[] {
  return [item.projectName, item.threadTitle ?? "Untitled thread"].filter(
    (part): part is string => Boolean(part && part.trim()),
  );
}

/** The card's short description, as plain text. Markdown marks are removed. */
export function describe(item: Pick<HomeItem, "context" | "card">): string | null {
  const source = item.context ?? item.card?.decisions[0]?.context ?? null;
  if (!source) return null;
  const text = source
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|[-*+]|\d+\.|>)\s+/gm, "")
    .replace(/[*_`~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return text || null;
}

/** The input `home_answer` takes, without the id. */
export type AnswerInput =
  | { answers: CardAnswer[] }
  | { text: string }
  | { acceptRecommendation: true };

export type CardAction =
  | { type: "answer"; label: string; input: AnswerInput; suggested: boolean }
  | { type: "done"; label: string; suggested: boolean };

const PILL_LABEL_MAX = 48;

/**
 * The inline pills of a card, in display order. "Open chat" is not here: the
 * page adds it to every card.
 */
export function actionsFor(item: HomeItem): CardAction[] {
  const actions: CardAction[] = [];
  const kind = kindOf(item);

  if (item.source === "card" && item.card) {
    const decisions = item.card.decisions;
    if (decisions.length === 1) {
      const decision = decisions[0]!;
      decision.options.forEach((option, index) => {
        actions.push({
          type: "answer",
          label: clip(option.label, PILL_LABEL_MAX),
          input: { answers: [{ option: index }] },
          suggested: decision.suggested === index,
        });
      });
    } else if (decisions.every((decision) => decision.suggested !== null)) {
      // Several decisions do not fit as pills; offer the suggested set.
      actions.push({
        type: "answer",
        label: "Accept suggestions",
        input: { acceptRecommendation: true },
        suggested: true,
      });
    }
  } else {
    const recommendation = item.recommendation?.trim() || null;
    const options = item.options ?? [];
    for (const option of options) {
      actions.push({
        type: "answer",
        label: clip(option, PILL_LABEL_MAX),
        input: { text: option },
        suggested: recommendation !== null && recommendation === option.trim(),
      });
    }
    const recommendationIsOption = options.some((option) => option.trim() === recommendation);
    if (recommendation && !recommendationIsOption) {
      // Send the text on screen, as the Inbox page does: a repeated ask can
      // change the recommendation before this page refreshes.
      actions.push({
        type: "answer",
        label:
          recommendation.length <= PILL_LABEL_MAX
            ? recommendation
            : kind === "approve"
              ? "Approve"
              : "Accept recommendation",
        input: { text: recommendation },
        suggested: true,
      });
    } else if (!recommendation && options.length === 0 && kind === "approve") {
      actions.push({
        type: "answer",
        label: "Approve",
        input: { text: "Approved." },
        suggested: true,
      });
    }
  }

  if (kind === "do") {
    actions.push({ type: "done", label: "Mark done", suggested: actions.length === 0 });
  }
  return actions;
}

// ---------------------------------------------------------------------------
// Times

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** "now", "6m", "2h 5m", "3d". */
export function elapsed(since: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - since) / MINUTE);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d`;
}

const DAY = 24 * HOUR;

/**
 * How old a request is, in one short unit: "now", "6m", "3h", "2d", "3w";
 * from eight weeks on, the date ("Oct 3", or "Oct 3, 2025" in another year).
 */
export function age(since: number, now: number): string {
  const ms = Math.max(0, now - since);
  if (ms < MINUTE) return "now";
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)}m`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)}h`;
  if (ms < 7 * DAY) return `${Math.floor(ms / DAY)}d`;
  if (ms < 56 * DAY) return `${Math.floor(ms / (7 * DAY))}w`;
  const date = new Date(since);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString(DATE_LOCALE, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}

/** "Asked Tuesday, December 8, 2026 at 2:05 PM", for the hover title of an age. */
export function askedTitle(at: number): string {
  const date = new Date(at);
  const day = date.toLocaleDateString(DATE_LOCALE, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  const time = date.toLocaleTimeString(DATE_LOCALE, { hour: "numeric", minute: "2-digit" });
  return `Asked ${day} at ${time}`;
}

export interface SnoozeChoice {
  label: string;
  until: number;
}

/** "14:00" today, "Mon 09:00" within the week, else "Dec 24 09:00". */
export function wakeLabel(until: number, now: number): string {
  const date = new Date(until);
  const time = date.toLocaleTimeString(DATE_LOCALE, { hour: "2-digit", minute: "2-digit" });
  if (new Date(now).toDateString() === date.toDateString()) return time;
  if (until - now < 6 * 24 * 60 * 60 * 1000) {
    return `${date.toLocaleDateString(DATE_LOCALE, { weekday: "short" })} ${time}`;
  }
  return `${date.toLocaleDateString(DATE_LOCALE, { month: "short", day: "numeric" })} ${time}`;
}

/** Later today (+3h), tomorrow 09:00, and next Monday 09:00, local time. */
export function snoozeChoices(now: number): SnoozeChoice[] {
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  const monday = new Date(now);
  const daysToMonday = ((8 - monday.getDay()) % 7) || 7;
  monday.setDate(monday.getDate() + daysToMonday);
  monday.setHours(9, 0, 0, 0);
  return [
    { label: "Later today", until: now + 3 * HOUR },
    { label: "Tomorrow morning", until: tomorrow.getTime() },
    { label: "Next week", until: monday.getTime() },
  ];
}

// ---------------------------------------------------------------------------
// Moving threads

/** The fields of a sidebar thread Home reads to decide it is moving. */
export interface MovingCandidate {
  status: string;
  isArchived: boolean;
  isHidden: boolean;
  activity: {
    workflows: number;
    backgroundAgents: number;
    backgroundCommands: number;
  };
}

/** A thread is moving while its turn runs or background work runs in it. */
export function isMoving(thread: MovingCandidate): boolean {
  if (thread.isArchived || thread.isHidden) return false;
  if (thread.status === "active" || thread.status === "starting") return true;
  const { workflows, backgroundAgents, backgroundCommands } = thread.activity;
  return workflows + backgroundAgents + backgroundCommands > 0;
}

/**
 * How a free-text reply reaches the Inbox: as the one decision's answer on a
 * card, as the answer text on any other item, or not at all (a card with
 * several decisions, or one Home could not read).
 */
export function replyInput(item: HomeItem, text: string): AnswerInput | null {
  if (item.source === "card") {
    return item.card?.decisions.length === 1 ? { answers: [{ text }] } : null;
  }
  return { text };
}

export function canReply(item: HomeItem): boolean {
  return replyInput(item, "reply") !== null;
}

/** The next item to make active when `id` leaves the list: below it, else above. */
export function neighbourOf(ids: readonly string[], id: string): string | null {
  const index = ids.indexOf(id);
  if (index === -1) return null;
  return ids[index + 1] ?? ids[index - 1] ?? null;
}
