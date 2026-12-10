// Pure logic for the Home page: greeting, summary lines, card actions, and
// times. No React, no SDK runtime; app.tsx and the tests import it.
import type { CardAnswer, HomeItem } from "../contract";

// ---------------------------------------------------------------------------
// Greeting and summary

export function greetingFor(hour: number): string {
  if (hour >= 5 && hour < 12) return "Good morning";
  if (hour >= 12 && hour < 17) return "Good afternoon";
  if (hour >= 17 && hour < 23) return "Good evening";
  return "Working late";
}

/** "Thursday, 10 December", for the second greeting line without a name. */
export function dayLine(now: number): string {
  return new Date(now).toLocaleDateString(undefined, {
    weekday: "long",
    day: "numeric",
    month: "long",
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
  return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
}

export interface SummaryInput {
  inboxAvailable: boolean;
  open: readonly Pick<HomeItem, "question" | "readAt">[];
  snoozedCount: number;
  moving: readonly { title: string }[];
}

export interface Summary {
  /** "I checked your inbox and 2 running threads." */
  checked: string;
  /** "Three things are ready for your review." */
  ready: string;
  /** "Deploy is moving; Fix login needs you; 1 snoozed", or null. */
  hint: string | null;
}

/** The two summary lines and the small hint under them. Deterministic. */
export function summarize({ inboxAvailable, open, snoozedCount, moving }: SummaryInput): Summary {
  const running = moving.length;
  const runningPart =
    running > 0 ? `${running} running ${plural(running, "thread", "threads")}` : null;

  const checked = inboxAvailable
    ? `I checked your inbox${runningPart ? ` and ${runningPart}` : ""}.`
    : `I could not reach your inbox${runningPart ? `, but I see ${runningPart}` : ""}.`;

  let ready: string;
  if (!inboxAvailable) ready = "Your open items show here once the Inbox runs.";
  else if (open.length === 0) ready = "Nothing waits on you right now.";
  else if (open.length === 1) ready = "One thing is ready for your review.";
  else ready = `${countWord(open.length)} things are ready for your review.`;

  const hints: string[] = [];
  if (running > 0) {
    const first = clip(moving[0]!.title, 32);
    hints.push(running === 1 ? `${first} is moving` : `${first} and ${running - 1} more are moving`);
  }
  // Unread asks first: they are what the user has not seen yet.
  const pressing = [
    ...open.filter((item) => item.readAt === null),
    ...open.filter((item) => item.readAt !== null),
  ].slice(0, 2);
  if (pressing.length > 0) {
    const names = pressing.map((item) => clip(item.question, 36));
    hints.push(
      names.length === 1 ? `${names[0]} needs you` : `${names[0]} and ${names[1]} need you`,
    );
  }
  if (snoozedCount > 0) hints.push(`${snoozedCount} snoozed`);

  return { checked, ready, hint: hints.length > 0 ? hints.join("; ") : null };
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
