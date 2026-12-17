// Pure logic for the Home page: greeting, summary lines, tabs, card choices,
// and times. No React, no SDK runtime; app.tsx and the tests import it.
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
  open: readonly Pick<HomeItem, "kind">[];
  /** Threads that run now. */
  runningCount: number;
}

export interface Summary {
  /** "Seven things need you." */
  title: string;
  /** "4 decisions, 1 approval, and 2 to-dos. 3 threads are working.", or null. */
  detail: string | null;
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

/** The two summary lines under the greeting. Deterministic. */
export function summarize({ open, runningCount }: SummaryInput): Summary {
  let title: string;
  if (open.length === 0) title = "Nothing needs you.";
  else if (open.length === 1) title = "One thing needs you.";
  else title = `${countWord(open.length)} things need you.`;

  const sentences: string[] = [];
  if (open.length > 0) {
    const kinds = (["decide", "approve", "do"] as const)
      .map((kind) => {
        const n = open.filter((item) => kindOf(item) === kind).length;
        const [one, many] = KIND_NOUNS[kind];
        return n > 0 ? `${n} ${plural(n, one, many)}` : null;
      })
      .filter((part): part is string => part !== null);
    sentences.push(`${listWords(kinds)}.`);
  }
  if (runningCount > 0) {
    sentences.push(`${runningCount} ${plural(runningCount, "thread is", "threads are")} working.`);
  }
  return { title, detail: sentences.length > 0 ? sentences.join(" ") : null };
}

// ---------------------------------------------------------------------------
// Project tabs

/** The tab key of items with no project. */
export const NO_PROJECT_TAB = "none";
/** The tab key of every item. */
export const ALL_TAB = "all";

export interface ProjectTab {
  key: string;
  label: string;
  count: number;
}

/** The tab key of an item: its project, or NO_PROJECT_TAB. */
export function tabOf(item: Pick<HomeItem, "projectId">): string {
  return item.projectId ?? NO_PROJECT_TAB;
}

/**
 * "All", then one tab per project with open items, most items first (then by
 * name), then "No project" when some items have none.
 */
export function projectTabs(open: readonly Pick<HomeItem, "projectId" | "projectName">[]): ProjectTab[] {
  const projects = new Map<string, ProjectTab>();
  let loose = 0;
  for (const item of open) {
    if (item.projectId === null) {
      loose++;
      continue;
    }
    const tab = projects.get(item.projectId);
    if (tab) tab.count++;
    else projects.set(item.projectId, { key: item.projectId, label: item.projectName?.trim() || "Project", count: 1 });
  }
  const sorted = [...projects.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  return [
    { key: ALL_TAB, label: "All", count: open.length },
    ...sorted,
    ...(loose > 0 ? [{ key: NO_PROJECT_TAB, label: "No project", count: loose }] : []),
  ];
}

export function inTab(item: Pick<HomeItem, "projectId">, tab: string): boolean {
  return tab === ALL_TAB || tabOf(item) === tab;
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

/** One option of a card, shown as a radio row. */
export interface Choice {
  label: string;
  /** What the option does, or null. */
  does: string | null;
  input: AnswerInput;
  recommended: boolean;
}

/** The filled button of a card when no option is selected. */
export type PrimaryAction =
  | { type: "answer"; label: string; input: AnswerInput }
  | { type: "done"; label: string };

export interface CardChoices {
  options: Choice[];
  /** The option selected at first: the recommended one, or null. */
  preselected: number | null;
  /** The primary action with no option selected, or null. */
  fallback: PrimaryAction | null;
}

/** The longest label of the primary button. */
export const PRIMARY_LABEL_MAX = 48;

/** The options a card shows, and its primary action with no option selected. */
export function choicesFor(item: HomeItem): CardChoices {
  const kind = kindOf(item);
  const options: Choice[] = [];
  let fallback: PrimaryAction | null = null;

  if (item.source === "card" && item.card) {
    const decisions = item.card.decisions;
    if (decisions.length === 1) {
      const decision = decisions[0]!;
      decision.options.forEach((option, index) => {
        options.push({
          label: option.label,
          does: option.does.trim() || null,
          input: { answers: [{ option: index }] },
          recommended: decision.suggested === index,
        });
      });
    } else if (decisions.every((decision) => decision.suggested !== null)) {
      // Several decisions do not fit as rows; offer the suggested set.
      fallback = { type: "answer", label: "Accept suggestions", input: { acceptRecommendation: true } };
    }
  } else {
    const recommendation = item.recommendation?.trim() || null;
    for (const option of item.options ?? []) {
      options.push({
        label: option,
        does: null,
        input: { text: option },
        recommended: recommendation !== null && recommendation === option.trim(),
      });
    }
    const recommendationIsOption = options.some((option) => option.recommended);
    if (recommendation && !recommendationIsOption) {
      // Send the text on screen: a repeated ask can change the
      // recommendation before this page refreshes.
      fallback = {
        type: "answer",
        label:
          recommendation.length <= PRIMARY_LABEL_MAX
            ? recommendation
            : kind === "approve"
              ? "Approve"
              : "Accept recommendation",
        input: { text: recommendation },
      };
    } else if (!recommendation && options.length === 0 && kind === "approve") {
      fallback = { type: "answer", label: "Approve", input: { text: "Approved." } };
    }
  }
  // A to-do has no separate Done: "Mark done" is its primary action.
  if (kind === "do" && options.length === 0 && fallback === null) {
    fallback = { type: "done", label: "Mark done" };
  }
  const recommended = options.findIndex((option) => option.recommended);
  return { options, preselected: recommended === -1 ? null : recommended, fallback };
}

/** The primary action for a selected option, or the fallback. */
export function primaryFor(choices: CardChoices, selected: number | null): PrimaryAction | null {
  const option = selected === null ? undefined : choices.options[selected];
  if (option) return { type: "answer", label: clip(option.label, PRIMARY_LABEL_MAX), input: option.input };
  return choices.fallback;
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
// Focus view lists

/** Close reasons of items the user acted on; their thread may still work on them. */
const ACTED = new Set(["answered", "done", "handed"]);

/**
 * Splits the closed items into "In progress" (the user acted, and the thread
 * that has it runs now) and "Closed" (the rest).
 */
export function splitClosed<T extends Pick<HomeItem, "threadId" | "closeReason"> & { parentThreadId?: string | null }>(
  closed: readonly T[],
  runningThreadIds: ReadonlySet<string>,
): { inProgress: T[]; done: T[] } {
  const inProgress: T[] = [];
  const done: T[] = [];
  for (const item of closed) {
    // A handed item is in the parent thread's hands.
    const owner = item.closeReason === "handed" ? (item.parentThreadId ?? item.threadId) : item.threadId;
    if (ACTED.has(item.closeReason ?? "") && runningThreadIds.has(owner)) inProgress.push(item);
    else done.push(item);
  }
  return { inProgress, done };
}

/** "Answered", "Done", "Handed to parent", ... for a closed item's status chip. */
export function closedLabel(reason: string | null): string {
  switch (reason) {
    case "answered":
      return "Answered";
    case "answered-in-thread":
      return "Answered in thread";
    case "done":
      return "Done";
    case "dismissed":
      return "Archived";
    case "rejected":
      return "Not shown again";
    case "handed":
      return "Handed to parent";
    case "card-settled":
      return "Settled in thread";
    case "resolved":
      return "Resolved";
    default:
      return "Closed";
  }
}

/** Closed items whose close time is today, local time. */
export function closedTodayCount(closed: readonly Pick<HomeItem, "closedAt">[], now: number): number {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  return closed.filter((item) => item.closedAt !== null && item.closedAt >= midnight.getTime()).length;
}

/** The time of day, "10:02". */
export function clock(at: number): string {
  return new Date(at).toLocaleTimeString(DATE_LOCALE, { hour: "2-digit", minute: "2-digit", hour12: false });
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

/** The next item to make active when `id` leaves the list: below it, else above. */
export function neighbourOf(ids: readonly string[], id: string): string | null {
  const index = ids.indexOf(id);
  if (index === -1) return null;
  return ids[index + 1] ?? ids[index - 1] ?? null;
}
