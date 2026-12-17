// bb-plugin-inbox — the frontend bundle.
//
// One "Inbox" destination in the navigation rail:
//   - a badge with the number of open items (warning tone while one is unread);
//   - a sidebar with the item list: unread first, then newest ask first, and a
//     collapsed "Snoozed (N)" group at the bottom;
//   - a page that shows one item (its id is the subPath) with the actions that
//     answer, finish, snooze, dismiss, or hand it on.
// And one thread view, out of the rail:
//   - an "Inbox (N)" button in the thread header while the thread has open or
//     snoozed items;
//   - a hidden page (`thread/<threadId>`) with every item of that thread as a
//     card with the same actions, its resolved items, and a follow-up composer.
// They share one store (hooks/use-inbox.ts); the thread page also loads its
// thread's closed items. This file talks to the
// server only through the RPC contract, and imports its types only.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClipboardEvent, DragEvent, ReactNode } from "react";
import {
  Markdown,
  UrlLink,
  definePluginApp,
  experimental_FollowUpComposer as FollowUpComposer,
  experimental_threadDisplayTitle,
  experimental_useSidebarThreadSplit,
  experimental_useThread,
  useBbNavigate,
  useRealtime,
  useSdk,
  type ExperimentalPageTitle,
  type PluginNavPanelProps,
  type PluginThreadActionDataInput,
} from "@get-bb/plugin-sdk/app";
import type { CardDecision, CloseReason, Item, ItemKind } from "./contract";
import { OPEN_INBOX } from "./navigation";
import {
  KIND_LABELS,
  SOURCE_LABELS,
  SOURCE_PHRASES,
  badgeFor,
  canAcceptRecommendation,
  cardAnswers,
  countsByThread,
  errorText,
  groupItems,
  groupThreadItems,
  isSnoozed,
  isUnread,
  laterToday,
  nextMondayMorning,
  parseLocalDateTime,
  recommendationText,
  relativeAge,
  threadButtonText,
  threadLine,
  tomorrowMorning,
  wakeLabel,
  type DecisionPick,
  type ThreadCounts,
} from "./lib/inbox";
import {
  upsertItem,
  useInbox,
  useNow,
  useThreadInbox,
  type InboxRpc,
} from "./hooks/use-inbox";
import {
  imageFiles,
  useReplyImages,
  type ReplyImage,
} from "./hooks/use-reply-images";
import { Button } from "./components/ui/button";
import { Icon } from "./components/ui/icon";
import {
  ApproveGlyph,
  CheckGlyph,
  CircleCheckGlyph,
  HandGlyph,
  SplitGlyph,
  ThumbGlyph,
  TrayGlyph,
} from "./components/ui/glyphs";
import { useIsCompactViewport } from "./components/ui/hooks/use-compact-viewport";
import { cn } from "./lib/utils";

const PANEL_ID = "inbox";
const PANEL_PATH = "inbox";
/** The thread page: one thread's items; its id is the subPath. */
const THREAD_PANEL_ID = "thread-inbox";
const THREAD_PANEL_PATH = "thread";
/** How long the confirmation line stays after an action. */
const FLASH_MS = 4_000;

/** The item id in the subPath, or null at the panel root. */
function selectedIdFrom(subPath: string): string | null {
  const segment = subPath.split("/")[0] ?? "";
  if (!segment) return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT"
  );
}

// ---------------------------------------------------------------------------
// Badge

function useInboxBadge() {
  const { items } = useInbox();
  const now = useNow();
  return badgeFor(items, now);
}

// ---------------------------------------------------------------------------
// Small pieces

/** Each kind keeps one glyph and one hue, in the list and on the page. */
const KIND_STYLE: Record<
  ItemKind,
  { Glyph: typeof SplitGlyph; hue: string }
> = {
  decide: { Glyph: SplitGlyph, hue: "text-timeline-accent" },
  approve: { Glyph: ApproveGlyph, hue: "text-attention" },
  do: { Glyph: HandGlyph, hue: "text-warning" },
};

function KindTag({ kind, large = false }: { kind: ItemKind; large?: boolean }) {
  const { Glyph, hue } = KIND_STYLE[kind];
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center font-medium",
        large
          ? "gap-1.5 text-xs text-foreground"
          : "gap-1 text-[11px] text-muted-foreground",
      )}
    >
      <Glyph className={cn(large ? "size-3.5" : "size-3", hue)} strokeWidth={2.25} />
      {KIND_LABELS[kind]}
    </span>
  );
}

/** Key caps for keyboard hints. */
function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded border border-border bg-surface-raised px-1 font-sans text-[10px] font-medium text-muted-foreground">
      {children}
    </kbd>
  );
}

function UnreadDot({ unread }: { unread: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "mt-[7px] size-1.5 shrink-0 rounded-full",
        unread ? "bg-primary" : "bg-transparent",
      )}
    />
  );
}

function ItemRow({
  item,
  selected,
  now,
  onSelect,
}: {
  item: Item;
  selected: boolean;
  now: number;
  onSelect: (item: Item) => void;
}) {
  const unread = isUnread(item);
  const snoozed = isSnoozed(item, now);
  return (
    <li>
      <button
        type="button"
        data-item-id={item.id}
        aria-current={selected ? "page" : undefined}
        aria-label={`${unread ? "Unread. " : ""}${KIND_LABELS[item.kind]}: ${item.question}`}
        onClick={() => onSelect(item)}
        className={cn(
          "flex w-full gap-2 rounded-md px-2 py-2 text-left transition-colors duration-150",
          "hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
          selected && "bg-state-active hover:bg-state-active",
        )}
      >
        <UnreadDot unread={unread} />
        <span className="min-w-0 flex-1 space-y-0.5">
          <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <KindTag kind={item.kind} />
            {snoozed && item.snoozedUntil !== null && (
              <span className="truncate">
                until {wakeLabel(item.snoozedUntil, now)}
              </span>
            )}
            <span className="flex-1" />
            {item.askCount > 1 && (
              <span
                className="tabular-nums"
                title={`Asked ${item.askCount} times`}
              >
                ×{item.askCount}
              </span>
            )}
            <span className="tabular-nums">
              {relativeAge(item.lastAskedAt, now)}
            </span>
          </span>
          <span
            className={cn(
              "line-clamp-2 text-[13px] leading-snug break-words",
              unread ? "font-medium text-foreground" : "text-foreground/85",
            )}
          >
            {item.question}
          </span>
          <span className="flex items-center gap-2 text-[11px] text-muted-foreground">
            <span className="min-w-0 flex-1 truncate">{threadLine(item)}</span>
            <span className="shrink-0 opacity-70">
              {SOURCE_LABELS[item.source]}
            </span>
          </span>
        </span>
      </button>
    </li>
  );
}

/** The list the sidebar shows, and the page shows on a phone. */
function ItemList({ selectedId }: { selectedId: string | null }) {
  const { items, loaded, error } = useInbox();
  const now = useNow();
  const navigate = useBbNavigate();
  const { open, snoozed } = groupItems(items, now);
  const selectedIsSnoozed = snoozed.some((item) => item.id === selectedId);
  const [showSnoozed, setShowSnoozed] = useState(selectedIsSnoozed);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (selectedIsSnoozed) setShowSnoozed(true);
  }, [selectedIsSnoozed]);

  // When j/k moves the selection while a row has focus, focus follows it.
  useEffect(() => {
    const root = listRef.current;
    if (!root || !selectedId) return;
    if (!root.contains(document.activeElement)) return;
    const row = root.querySelector<HTMLElement>(
      `[data-item-id="${CSS.escape(selectedId)}"]`,
    );
    row?.focus();
  }, [selectedId]);

  const select = (item: Item) =>
    navigate.toPluginPanel(PANEL_PATH, { subPath: item.id });

  return (
    <div ref={listRef} className="flex flex-col gap-1">
      {error && (
        <p role="alert" className="px-2 py-1 text-xs text-destructive">
          {error}
        </p>
      )}
      {!loaded && (
        <p className="px-2 py-3 text-xs text-muted-foreground">Loading…</p>
      )}
      {loaded && !error && open.length === 0 && (
        <p className="flex items-center gap-2 px-2 py-2 text-[13px] text-muted-foreground">
          <CheckGlyph className="size-3.5 text-success" strokeWidth={2.5} />
          All clear
        </p>
      )}
      {open.length > 0 && (
        <ul aria-label="Waiting" className="flex flex-col gap-px">
          {open.map((item) => (
            <ItemRow
              key={item.id}
              item={item}
              now={now}
              selected={item.id === selectedId}
              onSelect={select}
            />
          ))}
        </ul>
      )}
      {snoozed.length > 0 && (
        <div className="mt-2 border-t border-border pt-2">
          <button
            type="button"
            aria-expanded={showSnoozed}
            onClick={() => setShowSnoozed((value) => !value)}
            className="flex w-full items-center gap-1 rounded-md px-2 py-1 text-left text-xs font-medium text-muted-foreground hover:bg-state-hover hover:text-foreground"
          >
            <Icon
              name={showSnoozed ? "ChevronDown" : "ChevronRight"}
              className="size-3.5"
              aria-hidden
            />
            Snoozed ({snoozed.length})
          </button>
          {showSnoozed && (
            <ul aria-label="Snoozed" className="mt-1 flex flex-col gap-px">
              {snoozed.map((item) => (
                <ItemRow
                  key={item.id}
                  item={item}
                  now={now}
                  selected={item.id === selectedId}
                  onSelect={select}
                />
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function InboxSidebar({ subPath }: PluginNavPanelProps) {
  return (
    <nav aria-label="Inbox items" className="h-full overflow-y-auto p-2">
      <ItemList selectedId={selectedIdFrom(subPath)} />
    </nav>
  );
}

// ---------------------------------------------------------------------------
// Page

/** Whether final replies are read for asks, as one quiet status line. */
function DetectionStatus() {
  const { detection } = useInbox();
  if (!detection) return null;
  return (
    <p className="flex items-start justify-center gap-2 text-xs text-muted-foreground">
      <span
        aria-hidden
        className={cn(
          "mt-[5px] size-1.5 shrink-0 rounded-full",
          detection.enabled ? "bg-success" : "bg-muted-foreground/40",
        )}
      />
      <span className="text-balance">
        {detection.enabled
          ? `Final replies are scanned for asks (${detection.model}).`
          : `Final replies are not scanned for asks: ${detection.reason ?? "not configured"}`}
      </span>
    </p>
  );
}

/**
 * The confirmation after an action. It floats over the bottom of the page,
 * out of the layout flow, so nothing moves when it shows or goes away.
 */
function Flash({ text, count }: { text: string | null; count: number }) {
  return (
    <div
      role="status"
      className="pointer-events-none absolute inset-x-0 bottom-5 z-10 flex justify-center px-4"
    >
      {text && (
        <p
          key={count}
          className="flex items-center gap-2 rounded-lg border border-border bg-surface-raised px-3 py-2 text-[13px] text-foreground shadow-lg motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 motion-safe:duration-200"
        >
          <CheckGlyph className="size-3.5 shrink-0 text-success" strokeWidth={2.5} />
          {text}
        </p>
      )}
    </div>
  );
}

/** The tray mark; with `cleared`, a check settles on its corner. */
function TrayEmblem({ cleared }: { cleared: boolean }) {
  return (
    <div className="relative grid size-16 place-items-center rounded-2xl border border-border bg-surface-raised text-muted-foreground">
      <TrayGlyph className="size-7" strokeWidth={1.5} />
      {cleared && (
        <span className="absolute -right-2 -bottom-2 grid size-6 place-items-center rounded-full bg-success text-background ring-4 ring-background motion-safe:animate-in motion-safe:zoom-in-50 motion-safe:fade-in motion-safe:duration-500 motion-safe:ease-out">
          <CheckGlyph className="size-3.5" strokeWidth={3} />
        </span>
      )}
    </div>
  );
}

function InboxHome() {
  const { items, loaded, error } = useInbox();
  const now = useNow();
  const compact = useIsCompactViewport();
  const navigate = useBbNavigate();
  const { open, snoozed } = groupItems(items, now);
  const unread = open.filter(isUnread).length;
  const nextWake = snoozed[0]?.snoozedUntil ?? null;
  // A phone has no sidebar: the page shows the list while it has rows,
  // and shows it on a load error, which only the list displays.
  const showList =
    compact && (open.length > 0 || snoozed.length > 0 || error !== null);

  return (
    <div className="flex h-full flex-col overflow-y-auto p-4 md:p-6">
      {showList ? (
        <div className="mx-auto w-full max-w-2xl flex-1 pt-2">
          <ItemList selectedId={null} />
        </div>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center px-2 py-12 text-center">
          {!loaded ? (
            <p className="text-sm text-muted-foreground">Loading…</p>
          ) : open.length === 0 ? (
            <>
              <TrayEmblem cleared />
              <h1 className="mt-7 text-xl font-semibold tracking-[-0.02em] text-foreground">
                Nothing waits on you.
              </h1>
              <p className="mt-2 max-w-sm text-sm leading-relaxed text-balance text-muted-foreground">
                When a thread needs a decision, an approval, or a task only
                you can do, it lands here.
              </p>
              {snoozed.length > 0 && nextWake !== null && (
                <p className="mt-4 text-xs text-muted-foreground tabular-nums">
                  {snoozed.length} snoozed · the next one is back{" "}
                  {wakeLabel(nextWake, now)}
                </p>
              )}
            </>
          ) : (
            <>
              <TrayEmblem cleared={false} />
              <h1 className="mt-7 text-xl font-semibold tracking-[-0.02em] text-foreground tabular-nums">
                {open.length} waiting
                {unread > 0 && (
                  <span className="font-normal text-muted-foreground">
                    {" "}
                    · {unread} unread
                  </span>
                )}
              </h1>
              <Button
                className="mt-5"
                onClick={() =>
                  navigate.toPluginPanel(PANEL_PATH, {
                    subPath: open[0]!.id,
                  })
                }
              >
                Open the first
              </Button>
              <p className="mt-4 flex items-center gap-1.5 text-xs text-muted-foreground">
                <Kbd>J</Kbd>
                <Kbd>K</Kbd>
                move through the list
              </p>
            </>
          )}
        </div>
      )}
      {loaded && (
        <div className="shrink-0 pt-6 pb-2">
          <DetectionStatus />
        </div>
      )}
    </div>
  );
}

const CLOSE_LABELS: Record<CloseReason, string> = {
  answered: "Answered",
  "answered-in-thread": "Answered in the thread",
  done: "Done",
  dismissed: "Dismissed",
  rejected: "Rejected as not an inbox item",
  handed: "Handed to the parent thread",
  archived: "Thread archived",
  "card-settled": "Settled in the thread",
  resolved: "Resolved in the thread",
  closed: "Closed",
};

type Run = (
  confirmation: string | ((item: Item) => string),
  action: () => Promise<Item>,
  /** Where a failure shows: next to the header actions or the answer. */
  place?: "header" | "answer",
) => Promise<void>;

type Failure = { text: string; place: "header" | "answer" };

/**
 * The action runner one item view owns: it tracks busy and the failure of
 * the last action, hands the updated item to `settle`, and shows the
 * confirmation. The item page and each thread page card use one each, so a
 * failure stays with the item it belongs to.
 */
function useItemRun(
  onFlash: (text: string) => void,
  settle: (updated: Item) => void,
  onDetachedError?: (text: string) => void,
) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailureState] = useState<Failure | null>(null);
  const mountedRef = useRef(true);
  const failureRef = useRef<Failure | null>(null);
  const onDetachedErrorRef = useRef(onDetachedError);
  onDetachedErrorRef.current = onDetachedError;

  const setFailure = useCallback((next: Failure | null) => {
    failureRef.current = next;
    setFailureState(next);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (failureRef.current) {
        onDetachedErrorRef.current?.(failureRef.current.text);
      }
    };
  }, []);

  const run: Run = async (confirmation, action, place = "answer") => {
    setBusy(true);
    setFailure(null);
    try {
      const updated = await action();
      // The card can settle in its thread before this answer reaches it.
      const text =
        updated.closeReason === "card-settled"
          ? "The card was already settled in its thread"
          : typeof confirmation === "function"
            ? confirmation(updated)
            : confirmation;
      settle(updated);
      onFlash(text);
    } catch (caught) {
      const text = errorText(caught);
      if (mountedRef.current) {
        setFailure({ text, place });
      } else {
        onDetachedErrorRef.current?.(text);
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };
  return { run, busy, failure, setFailure };
}

function dismissItem(item: Item, run: Run, rpc: InboxRpc): Promise<void> {
  return run("Dismissed", () => rpc.call("items_dismiss", { id: item.id }), "header");
}

/** The confirmation line of a page: its text and a counter that restarts the timer. */
function useFlash() {
  // The count restarts the timer when the same text shows twice in a row.
  const [flash, setFlash] = useState<{ text: string; count: number } | null>(
    null,
  );
  const showFlash = useCallback(
    (text: string) =>
      setFlash((last) => ({ text, count: (last?.count ?? 0) + 1 })),
    [],
  );
  useEffect(() => {
    if (!flash) return;
    const timer = setTimeout(() => setFlash(null), FLASH_MS);
    return () => clearTimeout(timer);
  }, [flash]);
  return { flash, showFlash };
}

/** A quiet sentence-case label over a group inside the answer panel. */
function PanelLabel({ children }: { children: ReactNode }) {
  return (
    <p className="px-4 pt-3 pb-1.5 text-xs font-medium text-muted-foreground">
      {children}
    </p>
  );
}

/**
 * Why the item should not be in the inbox. The reason is required: it is
 * stored as a labeled example, so agents and detection stop making items
 * like it.
 */
function RejectBox({
  item,
  busy,
  run,
  rpc,
  onCancel,
}: {
  item: Item;
  busy: boolean;
  run: Run;
  rpc: InboxRpc;
  onCancel: () => void;
}) {
  const [text, setText] = useState("");
  const reason = text.trim();
  const canSend = !busy && reason !== "";
  const send = () => {
    if (!canSend) return;
    void run("Rejected; the inbox learns from the reason", () =>
      rpc.call("items_reject", { id: item.id, reason }),
      "header",
    );
  };
  return (
    <div className="mt-4 overflow-hidden rounded-xl border border-border transition-colors duration-150 focus-within:bg-surface-raised focus-within:ring-1 focus-within:ring-ring focus-within:ring-inset">
      <PanelLabel>Why should this not be in the inbox?</PanelLabel>
      <textarea
        aria-label="Reason to reject"
        value={text}
        rows={2}
        maxLength={500}
        autoFocus
        placeholder="For example: a status report, not a question for me"
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            onCancel();
          } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            send();
          }
        }}
        className="block field-sizing-content min-h-14 w-full resize-y bg-transparent px-4 py-1 text-sm leading-relaxed placeholder:text-muted-foreground/80 focus-visible:outline-none"
      />
      <div className="flex items-center justify-end gap-3 px-4 pt-1 pb-3">
        <span className="mr-auto text-[11px] text-muted-foreground">
          {item.source === "detected"
            ? "Detection learns from the reason."
            : "The agent and detection learn from the reason."}
        </span>
        <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          size="sm"
          variant={canSend ? "default" : "outline"}
          disabled={!canSend}
          onClick={send}
        >
          Reject
        </Button>
      </div>
    </div>
  );
}

/** The passage of the agent message an ask came from, collapsed by default. */
function SourceExcerpt({ text, className = "mt-5" }: { text: string; className?: string }) {
  return (
    <details className={cn("group max-w-[66ch]", className)}>
      <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded-sm text-xs font-medium text-muted-foreground transition-colors duration-150 select-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none [&::-webkit-details-marker]:hidden">
        <Icon
          name="ChevronRight"
          className="size-3 transition-transform duration-150 group-open:rotate-90"
          aria-hidden
        />
        From the thread
      </summary>
      <blockquote className="mt-2 border-l-2 border-border pl-3.5">
        <Markdown
          content={text}
          className="text-[13px] leading-relaxed text-muted-foreground"
        />
      </blockquote>
    </details>
  );
}

function RecommendedTag() {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-success/12 px-2 py-0.5 text-[11px] font-medium text-foreground">
      <ThumbGlyph className="size-3 text-success" strokeWidth={2.25} />
      Recommended
    </span>
  );
}

/** One answer. A click sends it at once, so the row reads as a choice. */
function OptionButton({
  label,
  detail,
  recommended,
  disabled,
  onClick,
}: {
  label: string;
  detail?: string;
  recommended: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <li>
      <button
        type="button"
        disabled={disabled}
        onClick={onClick}
        className={cn(
          "group flex w-full items-center gap-3 px-4 py-3 text-left transition-colors duration-150",
          "hover:bg-state-hover focus-visible:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
          "disabled:cursor-not-allowed disabled:opacity-50",
        )}
      >
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium text-foreground break-words">
            {label}
          </span>
          {detail && (
            <span className="mt-0.5 block text-[13px] leading-snug text-muted-foreground break-words">
              {detail}
            </span>
          )}
        </span>
        {recommended && <RecommendedTag />}
        <Icon
          name="ChevronRight"
          aria-hidden
          className="size-4 shrink-0 text-muted-foreground/60 transition-transform duration-150 ease-out group-hover:translate-x-0.5 group-hover:text-foreground"
        />
      </button>
    </li>
  );
}

/**
 * The source thread chip: open the thread in place, or beside the inbox in a
 * split. Both open at the item's source message when it is known.
 */
function ThreadLinks({ item }: { item: Item }) {
  const navigate = useBbNavigate();
  // False on compact viewports, with splits off, and for unknown threads.
  const { isAvailable: canSplit } = experimental_useSidebarThreadSplit(item.threadId);
  const line = threadLine(item);
  const open = (split: boolean) =>
    navigate.toThread(item.threadId, {
      ...(split ? { split: true } : {}),
      ...(item.messageSeq !== null && item.messageSeq >= 0 ? { messageSeq: item.messageSeq } : {}),
    });
  const part =
    "inline-flex items-center py-1 text-xs text-foreground transition-colors duration-150 hover:bg-state-hover focus-visible:relative focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

  return (
    <div className="-my-1 inline-flex min-w-0 max-w-full items-stretch rounded-md border border-border">
      <button
        type="button"
        onClick={() => open(false)}
        title="Open thread"
        aria-label={`Open thread: ${line}`}
        className={`group min-w-0 gap-1 px-2 ${canSplit ? "rounded-l-[5px]" : "rounded-[5px]"} ${part}`}
      >
        <span className="min-w-0 truncate">{line}</span>
        <Icon
          name="ArrowUpRight"
          className="size-3 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground"
          aria-hidden
        />
      </button>
      {canSplit && (
        <button
          type="button"
          onClick={() => open(true)}
          title="Open in split"
          aria-label={`Open thread in split: ${line}`}
          className={`group shrink-0 rounded-r-[5px] border-l border-border px-1.5 ${part}`}
        >
          <Icon
            name="Columns2"
            className="size-3.5 text-muted-foreground transition-colors group-hover:text-foreground"
            aria-hidden
          />
        </button>
      )}
    </div>
  );
}

function Links({ decision }: { decision: CardDecision }) {
  if (decision.links.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 px-4 pb-3 text-xs">
      {decision.links.map((link) => (
        <li key={link.href}>
          <UrlLink
            href={link.href}
            className="inline-flex items-center gap-1 text-foreground underline decoration-border underline-offset-[3px] hover:decoration-foreground"
          >
            {link.label}
            <Icon name="ArrowUpRight" className="size-3" aria-hidden />
          </UrlLink>
        </li>
      ))}
    </ul>
  );
}

/** Options for a tool or detected item, or a card with one decision. */
function SingleOptions({
  item,
  busy,
  run,
  rpc,
  label,
}: {
  item: Item;
  busy: boolean;
  run: Run;
  rpc: InboxRpc;
  label: string;
}) {
  const decision = item.card?.decisions.length === 1 ? item.card.decisions[0]! : null;
  if (decision) {
    if (decision.options.length === 0) return null;
    return (
      <div className="border-t border-border first:border-t-0">
        <PanelLabel>{label}</PanelLabel>
        <ul aria-label="Options" className="pb-1">
          {decision.options.map((option, index) => (
            <OptionButton
              key={index}
              label={option.label}
              detail={option.does}
              recommended={decision.suggested === index}
              disabled={busy}
              onClick={() =>
                void run(`Answered: ${option.label}`, () =>
                  rpc.call("items_answer", {
                    id: item.id,
                    answers: [{ option: index }],
                  }),
                )
              }
            />
          ))}
        </ul>
        <Links decision={decision} />
      </div>
    );
  }
  if (item.source === "card" || !item.options || item.options.length === 0) {
    return null;
  }
  return (
    <div className="border-t border-border first:border-t-0">
      <PanelLabel>{label}</PanelLabel>
      <ul aria-label="Options" className="pb-1">
        {item.options.map((option) => (
          <OptionButton
            key={option}
            label={option}
            recommended={item.recommendation === option}
            disabled={busy}
            onClick={() =>
              void run(`Answered: ${option}`, () =>
                rpc.call("items_answer", { id: item.id, text: option }),
              )
            }
          />
        ))}
      </ul>
    </div>
  );
}

/** A card with several decisions: one pick or own answer each, one Submit. */
function MultiDecisionForm({
  item,
  decisions,
  busy,
  run,
  rpc,
}: {
  item: Item;
  decisions: CardDecision[];
  busy: boolean;
  run: Run;
  rpc: InboxRpc;
}) {
  const [picks, setPicks] = useState<DecisionPick[]>(() =>
    decisions.map(() => null),
  );
  const answers = cardAnswers(picks);
  const answered = picks.filter((pick) => cardAnswers([pick]) !== null).length;
  const setPick = (index: number, pick: DecisionPick) =>
    setPicks((current) => current.map((value, i) => (i === index ? pick : value)));

  return (
    <form
      className="border-t border-border first:border-t-0"
      onSubmit={(event) => {
        event.preventDefault();
        if (!answers) return;
        void run("Answered", () =>
          rpc.call("items_answer", { id: item.id, answers }),
        );
      }}
    >
      {decisions.map((decision, index) => {
        const pick = picks[index] ?? null;
        const name = `${item.id}-decision-${index}`;
        return (
          <fieldset
            key={index}
            className="space-y-2.5 border-b border-border px-4 py-4"
          >
            <legend className="float-left mb-1 flex w-full items-baseline gap-2 text-sm font-semibold text-foreground">
              <span className="grid size-5 shrink-0 translate-y-px place-items-center rounded-full bg-surface-recessed text-[11px] font-medium text-muted-foreground tabular-nums">
                {index + 1}
              </span>
              <span className="min-w-0 break-words">{decision.question}</span>
            </legend>
            {decision.context && (
              <Markdown
                content={decision.context}
                className="clear-left max-w-[66ch] pl-7 text-[13px] leading-relaxed text-muted-foreground"
              />
            )}
            <div className="clear-left space-y-1.5 pl-7">
              {decision.options.map((option, optionIndex) => {
                const checked =
                  pick?.kind === "option" && pick.option === optionIndex;
                return (
                  <label
                    key={optionIndex}
                    className={cn(
                      "flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 text-sm transition-colors duration-150",
                      "has-[:focus-visible]:ring-1 has-[:focus-visible]:ring-ring",
                      checked
                        ? "border-foreground/30 bg-surface-selected"
                        : "border-border hover:bg-state-hover",
                    )}
                  >
                    <input
                      type="radio"
                      name={name}
                      className="mt-[3px] accent-current"
                      checked={checked}
                      onChange={() =>
                        setPick(index, { kind: "option", option: optionIndex })
                      }
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block font-medium text-foreground">
                        {option.label}
                      </span>
                      {option.does && (
                        <span className="block text-[13px] leading-snug text-muted-foreground">
                          {option.does}
                        </span>
                      )}
                    </span>
                    {decision.suggested === optionIndex && <RecommendedTag />}
                  </label>
                );
              })}
              <input
                type="text"
                aria-label={`Own answer for decision ${index + 1}`}
                placeholder="Or write your own answer"
                value={pick?.kind === "text" ? pick.text : ""}
                onChange={(event) =>
                  setPick(
                    index,
                    event.target.value
                      ? { kind: "text", text: event.target.value }
                      : null,
                  )
                }
                className="h-9 w-full rounded-lg border border-dashed border-border bg-transparent px-3 text-sm placeholder:text-muted-foreground focus-visible:border-solid focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
            </div>
            {decision.links.length > 0 && (
              <div className="-mx-4 -mb-3 pl-7">
                <Links decision={decision} />
              </div>
            )}
          </fieldset>
        );
      })}
      <div className="flex items-center justify-between gap-3 bg-surface-raised px-4 py-3">
        <span className="text-xs text-muted-foreground tabular-nums">
          {answered} of {decisions.length} answered
        </span>
        <Button type="submit" size="sm" disabled={busy || !answers}>
          Submit answers
        </Button>
      </div>
    </form>
  );
}

/**
 * The pasted images of a reply, with the look of the bb composer's
 * attachment chips: a thumbnail with a remove button, dimmed while it uploads.
 */
function ReplyImages({
  images,
  onRemove,
}: {
  images: readonly ReplyImage[];
  onRemove: (id: string) => void;
}) {
  if (images.length === 0) return null;
  return (
    <div aria-label="Images" className="flex flex-wrap gap-2 px-4 pt-1 pb-1.5">
      {images.map((image) =>
        image.uploaded === null ? (
          <div
            key={image.id}
            role="status"
            aria-label={`Uploading ${image.name}`}
            className="relative shrink-0 overflow-hidden rounded-md border border-border bg-surface-recessed"
          >
            <img src={image.previewUrl} alt="" className="h-16 w-24 object-cover opacity-50" />
            <span className="absolute inset-x-0 bottom-0 flex items-center justify-center gap-1 bg-background/90 py-1 text-xs text-foreground">
              <Icon name="Loading" className="size-3 animate-spin motion-reduce:animate-none" />
              Uploading
            </span>
          </div>
        ) : (
          <div key={image.id} className="relative shrink-0">
            <div className="overflow-hidden rounded-md border border-border bg-surface-recessed">
              <img src={image.previewUrl} alt={image.name} className="h-16 w-24 object-cover" />
            </div>
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onRemove(image.id)}
              className="group/reply-image-remove absolute top-1 right-1 z-10 inline-flex size-4 items-center justify-center rounded-full text-white focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none max-md:pointer-coarse:-top-1 max-md:pointer-coarse:-right-1 max-md:pointer-coarse:size-7"
              aria-label={`Remove ${image.name}`}
            >
              <span className="inline-flex size-4 items-center justify-center rounded-full bg-black/55 transition-colors group-hover/reply-image-remove:bg-black/70">
                <Icon name="X" className="size-3" />
              </span>
            </button>
          </div>
        ),
      )}
    </div>
  );
}

function ReplyBox({
  item,
  busy,
  run,
  rpc,
  label,
}: {
  item: Item;
  busy: boolean;
  run: Run;
  rpc: InboxRpc;
  label: string;
}) {
  const [text, setText] = useState("");
  const isCard = item.source === "card";
  const images = useReplyImages(item);
  const value = text.trim();
  // A card takes its answer as text; its images go along with that text.
  const canSend =
    !busy && !images.uploading && (value !== "" || (!isCard && images.uploaded.length > 0));
  const send = () => {
    if (!canSend) return;
    const attached = images.uploaded.length ? { images: images.uploaded } : {};
    void run("Replied", () =>
      rpc.call(
        "items_answer",
        isCard
          ? { id: item.id, answers: [{ text: value }], ...attached }
          : { id: item.id, ...(value ? { text: value } : {}), ...attached },
      ),
    );
  };
  const takeImages = (event: ClipboardEvent | DragEvent, data: DataTransfer | null) => {
    const files = imageFiles(data);
    if (files.length === 0) return;
    event.preventDefault();
    images.add(files);
  };
  return (
    <div className="border-t border-border transition-colors duration-150 first:border-t-0 focus-within:bg-surface-raised focus-within:ring-1 focus-within:ring-ring focus-within:ring-inset">
      <PanelLabel>{label}</PanelLabel>
      <ReplyImages images={images.images} onRemove={images.remove} />
      <textarea
        aria-label={isCard ? "Own answer" : "Reply"}
        value={text}
        rows={2}
        placeholder={isCard ? "Write your own answer" : "Write a reply to the thread"}
        onChange={(event) => setText(event.target.value)}
        onPaste={(event) => takeImages(event, event.clipboardData)}
        onDragOver={(event) => {
          if (Array.from(event.dataTransfer.types).includes("Files")) event.preventDefault();
        }}
        onDrop={(event) => takeImages(event, event.dataTransfer)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            send();
          }
        }}
        className="block field-sizing-content min-h-14 w-full resize-y bg-transparent px-4 py-1 text-sm leading-relaxed placeholder:text-muted-foreground/80 focus-visible:outline-none"
      />
      {images.error && (
        <p role="alert" className="px-4 pt-1 text-xs text-destructive">
          {images.error}
        </p>
      )}
      <div className="flex items-center justify-end gap-3 px-4 pt-1 pb-3">
        <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
          <Kbd>Ctrl</Kbd>/<Kbd>⌘</Kbd>
          <span aria-hidden>+</span>
          <Kbd>Enter</Kbd>
          <span className="ml-0.5">sends</span>
        </span>
        <Button
          size="sm"
          variant={canSend ? "default" : "outline"}
          disabled={!canSend}
          onClick={send}
        >
          Send
        </Button>
      </div>
    </div>
  );
}

function SnoozeMenu({
  item,
  busy,
  run,
  rpc,
}: {
  item: Item;
  busy: boolean;
  run: Run;
  rpc: InboxRpc;
}) {
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);

  // A click outside closes the menu.
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    return () => document.removeEventListener("pointerdown", onPointer);
  }, [open]);
  const now = Date.now();
  const snooze = (until: number) => {
    setOpen(false);
    void run(`Snoozed until ${wakeLabel(until, Date.now())}`, () =>
      rpc.call("items_snooze", { id: item.id, until }),
      "header",
    );
  };
  const customUntil = parseLocalDateTime(custom, now);

  return (
    <div ref={rootRef}>
      <Button
        size="sm"
        variant="ghost"
        aria-expanded={open}
        disabled={busy}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name="Clock" aria-hidden />
        Snooze
      </Button>
      {open && (
        <div
          role="menu"
          aria-label="Snooze until"
          className="absolute top-full right-2 z-10 mt-1 w-64 max-w-[calc(100vw-2rem)] space-y-0.5 rounded-lg border border-border bg-popover p-1 text-sm text-popover-foreground shadow-lg"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setOpen(false);
            }
          }}
        >
          {[
            { label: "Later today", until: laterToday(now) },
            { label: "Tomorrow", until: tomorrowMorning(now) },
            { label: "Next Monday", until: nextMondayMorning(now) },
          ].map((choice) => (
            <button
              key={choice.label}
              type="button"
              role="menuitem"
              onClick={() => snooze(choice.until)}
              className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left hover:bg-state-hover"
            >
              <span>{choice.label}</span>
              <span className="text-xs text-muted-foreground tabular-nums">
                {wakeLabel(choice.until, now)}
              </span>
            </button>
          ))}
          <div className="flex items-center gap-1 border-t border-border px-1 pt-1.5 pb-1">
            <input
              type="datetime-local"
              aria-label="Snooze until date and time"
              value={custom}
              onChange={(event) => setCustom(event.target.value)}
              className="h-8 min-w-0 flex-1 rounded-md border border-input bg-transparent px-2 text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
            <Button
              size="sm"
              variant="outline"
              disabled={customUntil === null}
              onClick={() => customUntil !== null && snooze(customUntil)}
            >
              Set
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * The item page the user last clicked or focused. With two inbox pages in a
 * split, a key pressed outside both goes to this one.
 */
let activePane: HTMLElement | null = null;

function markActivePane(event: { currentTarget: HTMLElement }) {
  activePane = event.currentTarget;
}

/** True when a key on `target` is for this item page and no other. */
function ownsKey(pane: HTMLElement, target: EventTarget | null): boolean {
  if (target instanceof Node && pane.contains(target)) return true;
  if (target instanceof Element && target.closest("[data-inbox-pane]")) {
    return false;
  }
  return !activePane?.isConnected || activePane === pane;
}

/**
 * The actions beside an item's title: Snooze or Unsnooze, Hand to parent,
 * Reject (opens the reason box), and Dismiss. The parent places the snooze
 * menu: this row is `relative`.
 */
function ItemActions({
  item,
  snoozed,
  busy,
  run,
  rpc,
  rejecting,
  onToggleReject,
  dismissKey = false,
}: {
  item: Item;
  snoozed: boolean;
  busy: boolean;
  run: Run;
  rpc: InboxRpc;
  rejecting: boolean;
  onToggleReject: () => void;
  /** Show the e key cap; only the item page binds the key. */
  dismissKey?: boolean;
}) {
  return (
    <div className="relative -my-1 -mr-2 ml-auto flex shrink-0 items-center">
      {snoozed ? (
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() =>
            void run("Back in the inbox", () =>
              rpc.call("items_unsnooze", { id: item.id }),
              "header",
            )
          }
        >
          Unsnooze
        </Button>
      ) : (
        <SnoozeMenu item={item} busy={busy} run={run} rpc={rpc} />
      )}
      {item.parentThreadId && (
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() =>
            void run("Handed to the parent thread", () =>
              rpc.call("items_hand_to_parent", { id: item.id }),
              "header",
            )
          }
        >
          Hand to parent
        </Button>
      )}
      <Button
        size="sm"
        variant="ghost"
        disabled={busy}
        className="text-muted-foreground"
        aria-expanded={rejecting}
        onClick={onToggleReject}
      >
        Reject
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={busy}
        className="text-muted-foreground"
        aria-keyshortcuts={dismissKey ? "E" : undefined}
        onClick={() => void dismissItem(item, run, rpc)}
      >
        Dismiss
        {dismissKey && (
          <span aria-hidden className="contents">
            <Kbd>E</Kbd>
          </span>
        )}
      </Button>
    </div>
  );
}

/**
 * The answer area of an item: the recommendation (with Accept while the item
 * is not closed), Done for a "do" item, and the options, the decision form,
 * or the reply box. A closed item shows only its recommendation.
 */
function AnswerPanel({
  item,
  busy,
  run,
  rpc,
  className,
}: {
  item: Item;
  busy: boolean;
  run: Run;
  rpc: InboxRpc;
  className: string;
}) {
  const closed = item.status === "closed";
  const decisions = item.card?.decisions ?? [];
  const multi = item.source === "card" && decisions.length > 1;
  const recommendation = recommendationText(item);
  const canAccept = !closed && canAcceptRecommendation(item);

  const recommendationRow = recommendation && (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-3 bg-surface-raised px-4 py-3.5">
      <div className="min-w-[14rem] flex-1">
        <p className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <ThumbGlyph className="size-3.5 text-success" strokeWidth={2.25} />
          Recommended
        </p>
        <p className="mt-1 text-sm leading-relaxed text-foreground break-words">
          {recommendation}
        </p>
      </div>
      {canAccept && (
        <Button
          disabled={busy}
          onClick={() =>
            void run("Accepted the recommendation", () =>
              rpc.call(
                "items_answer",
                // Send the text on screen: a repeated ask can change the
                // recommendation before this page refreshes. A card's
                // suggested options do not change.
                item.source === "card" || !item.recommendation
                  ? { id: item.id, acceptRecommendation: true }
                  : { id: item.id, text: item.recommendation },
              ),
            )
          }
        >
          <CheckGlyph className="size-4" strokeWidth={2.5} />
          Accept recommendation
        </Button>
      )}
    </div>
  );

  if (closed) {
    return recommendation ? <div className={className}>{recommendationRow}</div> : null;
  }

  const doneRow = item.kind === "do" && (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-3 border-t border-border px-4 py-3.5 first:border-t-0">
      <p className="min-w-[14rem] flex-1 text-sm text-foreground">
        Did it yourself? Mark it done.
      </p>
      <Button
        variant={recommendation ? "outline" : "default"}
        disabled={busy}
        onClick={() =>
          void run("Marked done", () => rpc.call("items_done", { id: item.id }))
        }
      >
        <Icon name="Check" aria-hidden />
        Done
      </Button>
    </div>
  );
  const hasOptions =
    item.source === "card"
      ? decisions.length === 1 && decisions[0]!.options.length > 0
      : (item.options?.length ?? 0) > 0;

  return (
    <section aria-label="Answer" className={className}>
      {recommendationRow}
      {doneRow}
      {multi ? (
        <MultiDecisionForm
          key={item.id}
          item={item}
          decisions={decisions}
          busy={busy}
          run={run}
          rpc={rpc}
        />
      ) : (
        <>
          <SingleOptions
            item={item}
            busy={busy}
            run={run}
            rpc={rpc}
            label={recommendation ? "Or pick an answer" : "Pick an answer"}
          />
          <ReplyBox
            key={item.id}
            item={item}
            busy={busy}
            run={run}
            rpc={rpc}
            label={
              hasOptions || recommendation
                ? "Or answer in your own words"
                : item.source === "card"
                  ? "Your answer"
                  : "Reply to the thread"
            }
          />
        </>
      )}
    </section>
  );
}

/** Why a closed item closed, and the answer it recorded. */
function closeLine(item: Item): string {
  const label = CLOSE_LABELS[item.closeReason ?? "closed"] ?? "Closed";
  return item.answer ? `${label}: ${item.answer}` : `${label}.`;
}

/** Whether bb can open the item's thread at its source message. */
function hasMessage(item: Item): item is Item & { messageSeq: number } {
  return item.messageSeq !== null && item.messageSeq >= 0;
}

/** A quiet link to the item's source message in its thread. */
function JumpToMessage({ item }: { item: Item & { messageSeq: number } }) {
  const navigate = useBbNavigate();
  return (
    <button
      type="button"
      onClick={() =>
        navigate.toThread(item.threadId, { messageSeq: item.messageSeq })
      }
      className="inline-flex shrink-0 items-center gap-0.5 rounded-sm text-xs text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
    >
      Jump to message
      <Icon name="ArrowUpRight" className="size-3" aria-hidden />
    </button>
  );
}

/** The item ids in list order: open first, then snoozed. */
function listOrder(items: readonly Item[], now: number): string[] {
  const { open, snoozed } = groupItems(items, now);
  return [...open, ...snoozed].map((item) => item.id);
}

function ItemView({
  id,
  onFlash,
}: {
  id: string;
  onFlash: (text: string) => void;
}) {
  const { items, loaded, rpc } = useInbox();
  const now = useNow();
  const navigate = useBbNavigate();
  const listed = items.find((item) => item.id === id) ?? null;
  const [fetched, setFetched] = useState<Item | null>(null);
  const [missing, setMissing] = useState(false);
  const marked = useRef<string | null>(null);
  const item = listed ?? (fetched?.id === id ? fetched : null);

  // An item not in the list is closed or gone: fetch it once to show why.
  useEffect(() => {
    if (!loaded || listed || fetched?.id === id) return;
    let live = true;
    setMissing(false);
    rpc.call("items_get", { id }).then(
      (result) => live && setFetched(result),
      () => live && setMissing(true),
    );
    return () => {
      live = false;
    };
  }, [id, loaded, listed, fetched?.id, rpc]);

  // Opening an unread item marks it read, once.
  useEffect(() => {
    if (!listed || listed.readAt !== null || marked.current === id) return;
    marked.current = id;
    rpc.call("items_mark_read", { id }).then(upsertItem, () => {
      // Not fatal: the item stays unread and the next open tries again.
      marked.current = null;
    });
  }, [id, listed, rpc]);

  // The open list as it was when the action started, so the next item
  // is the neighbour the user saw.
  const { run, busy, failure, setFailure } = useItemRun(onFlash, (updated) => {
    const openIds = groupItems(items, Date.now()).open.map((other) => other.id);
    upsertItem(updated);
    // Keep showing the closed item until the next one opens.
    if (updated.status === "closed") setFetched(updated);
    if (updated.status === "open") return;
    // Go on to the next open item, or back to the empty state.
    const index = openIds.indexOf(id);
    const next =
      index >= 0 ? (openIds[index + 1] ?? openIds[index - 1]) : openIds[0];
    navigate.toPluginPanel(PANEL_PATH, { subPath: next ?? "" });
  });

  const [rejecting, setRejecting] = useState(false);
  useEffect(() => {
    setFailure(null);
    setRejecting(false);
  }, [id, setFailure]);

  const dismiss = () => {
    if (!item || busy || item.status === "closed") return;
    void dismissItem(item, run, rpc);
  };
  const dismissRef = useRef(dismiss);
  dismissRef.current = dismiss;

  // e dismisses the open item, as "archive" does in a mail app.
  const paneRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey
      ) {
        return;
      }
      if (event.key !== "e" || event.repeat) return;
      if (isEditable(event.target)) return;
      const pane = paneRef.current;
      if (!pane || !ownsKey(pane, event.target)) return;
      // An open menu (Snooze) takes the keys, not the page.
      if (pane.querySelector('[role="menu"]')) return;
      event.preventDefault();
      dismissRef.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  if (!item) {
    return (
      <div className="h-full overflow-y-auto p-4 md:p-5">
        <div className="mx-auto w-full max-w-2xl space-y-3 py-10 text-center">
          <p className="text-sm text-muted-foreground">
            {missing ? "This item is gone." : "Loading…"}
          </p>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => navigate.toPluginPanel(PANEL_PATH, { subPath: "" })}
          >
            Back to the inbox
          </Button>
        </div>
      </div>
    );
  }

  const closed = item.status === "closed";
  const snoozed = isSnoozed(item, now);
  const multi = item.source === "card" && (item.card?.decisions.length ?? 0) > 1;

  return (
    <div
      ref={paneRef}
      data-inbox-pane=""
      onPointerDown={markActivePane}
      onFocus={markActivePane}
      className="h-full overflow-y-auto px-4 py-5 md:px-8 md:py-8"
    >
      <article className="mx-auto w-full max-w-2xl" aria-busy={busy}>
        <header>
          {/* One line from md up: a long thread title truncates, so the
              actions keep their place from item to item. */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 md:flex-nowrap">
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <span className="shrink-0">
                <KindTag kind={item.kind} large />
              </span>
              <ThreadLinks item={item} />
            </div>
            {!closed && (
              <ItemActions
                item={item}
                snoozed={snoozed}
                busy={busy}
                run={run}
                rpc={rpc}
                rejecting={rejecting}
                onToggleReject={() => setRejecting((open) => !open)}
                dismissKey
              />
            )}
          </div>
          {failure?.place === "header" && (
            <p role="alert" className="mt-3 text-sm text-destructive">
              {failure.text}
            </p>
          )}
          {rejecting && !closed && (
            <RejectBox
              item={item}
              busy={busy}
              run={run}
              rpc={rpc}
              onCancel={() => setRejecting(false)}
            />
          )}
          <h1 className="mt-4 text-[22px] leading-[1.3] font-semibold tracking-[-0.02em] text-balance text-foreground break-words">
            {item.question}
          </h1>
          <p className="mt-2 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
            <span>{SOURCE_PHRASES[item.source]}</span>
            <span aria-hidden>·</span>
            <time
              dateTime={new Date(item.lastAskedAt).toISOString()}
              title={new Date(item.lastAskedAt).toLocaleString()}
              className="tabular-nums"
            >
              {relativeAge(item.lastAskedAt, now)} ago
            </time>
            {item.askCount > 1 && (
              <>
                <span aria-hidden>·</span>
                <span className="tabular-nums">asked {item.askCount} times</span>
              </>
            )}
            {snoozed && item.snoozedUntil !== null && (
              <>
                <span aria-hidden>·</span>
                <span className="inline-flex items-center gap-1">
                  <Icon name="Clock" className="size-3" aria-hidden />
                  snoozed until {wakeLabel(item.snoozedUntil, now)}
                </span>
              </>
            )}
          </p>
        </header>

        {closed && (
          <p className="mt-6 flex items-start gap-2 rounded-lg bg-surface-recessed px-3.5 py-3 text-sm text-foreground">
            <CircleCheckGlyph className="mt-px size-4 shrink-0 text-success" />
            <span className="min-w-0 break-words">{closeLine(item)}</span>
          </p>
        )}

        {item.context && !multi && (
          <Markdown
            content={item.context}
            className="mt-6 max-w-[66ch] text-sm leading-relaxed text-foreground/90"
          />
        )}

        {item.excerpt && <SourceExcerpt text={item.excerpt} />}

        <AnswerPanel
          item={item}
          busy={busy}
          run={run}
          rpc={rpc}
          className={cn(
            "overflow-hidden rounded-xl border border-border",
            closed ? "mt-6" : "mt-7",
          )}
        />

        {failure?.place === "answer" && (
          <p role="alert" className="mt-3 text-sm text-destructive">
            {failure.text}
          </p>
        )}
      </article>
    </div>
  );
}

function InboxPage({ subPath }: PluginNavPanelProps) {
  const selectedId = selectedIdFrom(subPath);
  const { items } = useInbox();
  const now = useNow();
  const navigate = useBbNavigate();
  const { flash, showFlash } = useFlash();

  // j / k move through the list from anywhere on the page or the sidebar.
  const order = listOrder(items, now);
  const orderRef = useRef(order);
  orderRef.current = order;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }
      if (event.key !== "j" && event.key !== "k") return;
      if (isEditable(event.target)) return;
      const ids = orderRef.current;
      if (ids.length === 0) return;
      // A second page in a split sees the event as handled and skips it.
      event.preventDefault();
      const index = selectedId ? ids.indexOf(selectedId) : -1;
      const nextIndex =
        event.key === "j"
          ? Math.min(ids.length - 1, index + 1)
          : Math.max(0, index - 1);
      const next = ids[nextIndex];
      if (next && next !== selectedId) {
        navigate.toPluginPanel(PANEL_PATH, { subPath: next });
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [navigate, selectedId]);

  return (
    <div className="relative h-full">
      {selectedId ? (
        <ItemView key={selectedId} id={selectedId} onFlash={showFlash} />
      ) : (
        <InboxHome />
      )}
      <Flash text={flash?.text ?? null} count={flash?.count ?? 0} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Thread page: every inbox item of one thread, opened from the thread header

/**
 * The thread's title: bb's own when it knows the thread, else the title the
 * items carry, else null.
 */
function useThreadTitle(threadId: string, items: readonly Item[]): string | null {
  const state = experimental_useThread(threadId);
  if (state.status === "ready") return experimental_threadDisplayTitle(state.thread);
  return items.find((item) => item.threadId === threadId)?.threadTitle ?? null;
}

/** One open or snoozed item of the thread page, with every action in place. */
function ThreadItemCard({
  item,
  now,
  rpc,
  applyItem,
  onFlash,
  onDetachedError,
}: {
  item: Item;
  now: number;
  rpc: InboxRpc;
  applyItem: (updated: Item) => void;
  onFlash: (text: string) => void;
  onDetachedError: (text: string) => void;
}) {
  const { run, busy, failure } = useItemRun(onFlash, applyItem, onDetachedError);
  const [rejecting, setRejecting] = useState(false);
  const snoozed = isSnoozed(item, now);
  const unread = isUnread(item);
  const multi = item.source === "card" && (item.card?.decisions.length ?? 0) > 1;

  return (
    <article
      aria-label={`${unread ? "Unread. " : ""}${KIND_LABELS[item.kind]}: ${item.question}`}
      aria-busy={busy}
      data-item-id={item.id}
      // No overflow clip here: the Snooze menu can reach below a short card.
      className="rounded-xl border border-border bg-card"
    >
      <div className="px-4 pt-3 pb-4 md:px-5">
        <header className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            {unread && (
              <span
                role="img"
                aria-label="Unread"
                className="size-1.5 shrink-0 rounded-full bg-primary"
              />
            )}
            <KindTag kind={item.kind} large />
            <span aria-hidden>·</span>
            <time
              dateTime={new Date(item.lastAskedAt).toISOString()}
              title={new Date(item.lastAskedAt).toLocaleString()}
              className="tabular-nums"
            >
              {relativeAge(item.lastAskedAt, now)} ago
            </time>
            {item.askCount > 1 && (
              <span className="tabular-nums" title={`Asked ${item.askCount} times`}>
                ×{item.askCount}
              </span>
            )}
            {snoozed && item.snoozedUntil !== null && (
              <span className="inline-flex items-center gap-1">
                <Icon name="Clock" className="size-3" aria-hidden />
                until {wakeLabel(item.snoozedUntil, now)}
              </span>
            )}
            {hasMessage(item) && (
              <>
                <span aria-hidden>·</span>
                <JumpToMessage item={item} />
              </>
            )}
          </div>
          <ItemActions
            item={item}
            snoozed={snoozed}
            busy={busy}
            run={run}
            rpc={rpc}
            rejecting={rejecting}
            onToggleReject={() => setRejecting((open) => !open)}
          />
        </header>
        {failure?.place === "header" && (
          <p role="alert" className="mt-2 text-sm text-destructive">
            {failure.text}
          </p>
        )}
        {rejecting && (
          <RejectBox
            item={item}
            busy={busy}
            run={run}
            rpc={rpc}
            onCancel={() => setRejecting(false)}
          />
        )}
        <h2 className="mt-3 text-base leading-snug font-semibold tracking-[-0.01em] text-balance text-foreground break-words">
          {item.question}
        </h2>
        {item.context && !multi && (
          <Markdown
            content={item.context}
            className="mt-2 max-w-[66ch] text-sm leading-relaxed text-foreground/90"
          />
        )}
        {item.excerpt && <SourceExcerpt text={item.excerpt} className="mt-3" />}
      </div>
      <AnswerPanel
        item={item}
        busy={busy}
        run={run}
        rpc={rpc}
        className="overflow-hidden rounded-b-[11px] border-t border-border"
      />
      {failure?.place === "answer" && (
        <p role="alert" className="border-t border-border px-4 py-2.5 text-sm text-destructive md:px-5">
          {failure.text}
        </p>
      )}
    </article>
  );
}

/** One closed item: what it asked, how it closed, and when. */
function ResolvedRow({ item, now }: { item: Item; now: number }) {
  const closedAt = item.closedAt ?? item.updatedAt;
  return (
    <li data-item-id={item.id} className="px-4 py-3 md:px-5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <KindTag kind={item.kind} />
        <span aria-hidden>·</span>
        <time
          dateTime={new Date(closedAt).toISOString()}
          title={new Date(closedAt).toLocaleString()}
          className="tabular-nums"
        >
          {relativeAge(closedAt, now)} ago
        </time>
        <span className="flex-1" />
        {hasMessage(item) && <JumpToMessage item={item} />}
      </div>
      <p className="mt-1 text-sm leading-snug text-foreground break-words">
        {item.question}
      </p>
      <p className="mt-1 flex items-start gap-1.5 text-[13px] leading-snug text-muted-foreground">
        <CircleCheckGlyph className="mt-0.5 size-3.5 shrink-0 text-success" />
        <span className="min-w-0 break-words">{closeLine(item)}</span>
      </p>
    </li>
  );
}

/** A group label; a toggle while the group can fold. */
function SectionHeading({
  label,
  collapsible,
  expanded,
  onToggle,
}: {
  label: string;
  collapsible: boolean;
  expanded: boolean;
  onToggle: () => void;
}) {
  if (!collapsible) {
    return (
      <h2 className="px-1 text-xs font-medium text-muted-foreground">{label}</h2>
    );
  }
  return (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={onToggle}
      className="-ml-1 flex items-center gap-1 rounded-md px-1.5 py-1 text-left text-xs font-medium text-muted-foreground transition-colors duration-150 hover:bg-state-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
    >
      <Icon
        name={expanded ? "ChevronDown" : "ChevronRight"}
        className="size-3.5"
        aria-hidden
      />
      {label}
    </button>
  );
}

function BackToThread({ threadId, variant = "outline" }: { threadId: string; variant?: "outline" | "default" }) {
  const navigate = useBbNavigate();
  return (
    <Button size="sm" variant={variant} onClick={() => navigate.toThread(threadId)}>
      <Icon name="ChevronLeft" aria-hidden />
      Back to thread
    </Button>
  );
}

/** The thread's own composer, for a follow-up, while the thread can take one. */
function ThreadFollowUp({ threadId }: { threadId: string }) {
  const state = experimental_useThread(threadId);
  const sdk = useSdk();
  if (state.status !== "ready") return null;
  const thread = state.thread;
  if (thread.archivedAt !== null || !thread.providerId) return null;
  return (
    <div className="shrink-0 border-t border-border bg-background px-4 py-3 md:px-8">
      <div className="mx-auto w-full max-w-2xl">
        <FollowUpComposer
          threadIds={[threadId]}
          projectId={thread.projectId}
          environmentId={thread.environmentId}
          providerId={thread.providerId}
          draftKey={`thread-inbox-${threadId}`}
          placeholder="Ask for a follow-up in this thread"
          submitLabel="Send to thread"
          steerable={thread.status === "active"}
          onSubmit={async (request) => {
            // A rejected send keeps the draft for another try.
            await sdk.threads.send({
              threadId,
              input: request.input,
              mode: request.mode,
              ...(request.sendAt !== undefined ? { sendAt: request.sendAt } : {}),
              ...(request.pluginSubmission
                ? { pluginSubmission: request.pluginSubmission }
                : {}),
            });
          }}
        />
      </div>
    </div>
  );
}

function ThreadInbox({ threadId }: { threadId: string }) {
  const {
    items,
    loaded,
    error,
    hasMoreClosed,
    canLoadMoreClosed,
    loadingMore,
    loadMoreClosed,
    rpc,
    applyItem,
  } = useThreadInbox(threadId);
  const now = useNow();
  const { flash, showFlash } = useFlash();
  const [actionErrors, setActionErrors] = useState<{ id: number; text: string }[]>([]);
  const nextErrorId = useRef(0);
  const addActionError = useCallback((text: string) => {
    setActionErrors((current) => [...current, { id: ++nextErrorId.current, text }]);
  }, []);
  const { open, snoozed, closed } = groupThreadItems(items, now);
  const [showSnoozed, setShowSnoozed] = useState(false);
  const [showResolved, setShowResolved] = useState(false);
  // Once Snoozed is visible on its own (no open items), keep it open if one
  // snoozed item wakes so sibling snoozed cards stay mounted with their drafts.
  useEffect(() => {
    if (open.length === 0 && snoozed.length > 0) setShowSnoozed(true);
  }, [open.length, snoozed.length]);
  // Snoozed folds only while open items wait; Resolved only while open or
  // snoozed items do. With nothing else left, each opens by itself.
  const snoozedCollapsible = open.length > 0;
  const resolvedCollapsible = open.length > 0 || snoozed.length > 0;
  const snoozedExpanded = !snoozedCollapsible || showSnoozed;
  const resolvedExpanded = !resolvedCollapsible || showResolved;
  const card = (item: Item) => (
    <ThreadItemCard
      key={item.id}
      item={item}
      now={now}
      rpc={rpc}
      applyItem={applyItem}
      onFlash={showFlash}
      onDetachedError={addActionError}
    />
  );

  let body: ReactNode;
  if (!loaded) {
    body = <p className="py-10 text-center text-sm text-muted-foreground">Loading…</p>;
  } else if (items.length === 0) {
    body = error ? null : (
      <div className="flex flex-col items-center px-2 py-16 text-center">
        <TrayEmblem cleared />
        <h1 className="mt-7 text-lg font-semibold tracking-[-0.02em] text-foreground">
          No inbox items from this thread.
        </h1>
        <div className="mt-5">
          <BackToThread threadId={threadId} />
        </div>
      </div>
    );
  } else {
    const liveNodes: ReactNode[] = [
      ...open.map(card),
      ...(open.length === 0 && snoozed.length === 0
        ? [
            <div
              key="__all-clear"
              className="flex flex-col items-center gap-3 rounded-xl border border-border bg-card px-4 py-6 text-center"
            >
              <span className="grid size-8 place-items-center rounded-full bg-success/12 text-success">
                <CheckGlyph className="size-4" strokeWidth={2.5} />
              </span>
              <p className="text-sm font-medium text-foreground">
                All clear for this thread
              </p>
              <BackToThread threadId={threadId} />
            </div>,
          ]
        : []),
      ...(snoozed.length > 0
        ? [
            <div key="__snoozed-heading" className="-mb-2">
              <SectionHeading
                label={`Snoozed (${snoozed.length})`}
                collapsible={snoozedCollapsible}
                expanded={snoozedExpanded}
                onToggle={() => setShowSnoozed((value) => !value)}
              />
            </div>,
          ]
        : []),
      ...(snoozedExpanded ? snoozed.map(card) : []),
    ];
    body = (
      <>
        {/* One flat keyed array so a waking snooze moves its card into place
            without unmounting an unsent reply. */}
        <div className="flex flex-col gap-5">{liveNodes}</div>
        {closed.length > 0 && (
          <section aria-label="Resolved" className="space-y-3">
            <SectionHeading
              label={`Resolved (${closed.length}${hasMoreClosed ? "+" : ""})`}
              collapsible={resolvedCollapsible}
              expanded={resolvedExpanded}
              onToggle={() => setShowResolved((value) => !value)}
            />
            {resolvedExpanded && (
              <>
                <ul className="divide-y divide-border rounded-xl border border-border bg-card">
                  {closed.map((item) => (
                    <ResolvedRow key={item.id} item={item} now={now} />
                  ))}
                </ul>
                {hasMoreClosed && (
                  <div className="flex justify-center pt-1">
                    {canLoadMoreClosed ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={loadingMore}
                        onClick={loadMoreClosed}
                      >
                        {loadingMore ? "Loading…" : "Load older resolved items"}
                      </Button>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        Showing the 5,000 newest resolved items.
                      </p>
                    )}
                  </div>
                )}
              </>
            )}
          </section>
        )}
      </>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <div className="relative min-h-0 flex-1">
        <div className="h-full overflow-y-auto px-4 py-5 md:px-8 md:py-8">
          <div className="mx-auto w-full max-w-2xl space-y-5">
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            {actionErrors.map((entry) => (
              <div
                key={entry.id}
                role="alert"
                className="flex items-start justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive"
              >
                <span className="min-w-0 break-words">{entry.text}</span>
                <button
                  type="button"
                  aria-label="Dismiss error"
                  onClick={() =>
                    setActionErrors((current) =>
                      current.filter((item) => item.id !== entry.id),
                    )
                  }
                  className="shrink-0 rounded-sm p-0.5 text-destructive/80 hover:text-destructive focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
                >
                  <Icon name="X" className="size-3.5" aria-hidden />
                </button>
              </div>
            ))}
            {body}
          </div>
        </div>
        <Flash text={flash?.text ?? null} count={flash?.count ?? 0} />
      </div>
      <ThreadFollowUp threadId={threadId} />
    </div>
  );
}

function ThreadInboxPage({ subPath }: PluginNavPanelProps) {
  const threadId = selectedIdFrom(subPath);
  const navigate = useBbNavigate();
  if (!threadId) {
    return (
      <div className="mx-auto w-full max-w-2xl space-y-3 px-4 py-16 text-center">
        <p className="text-sm text-muted-foreground">No thread is selected.</p>
        <Button
          size="sm"
          variant="outline"
          onClick={() => navigate.toPluginPanel(PANEL_PATH, { subPath: "" })}
        >
          All inbox
        </Button>
      </div>
    );
  }
  return <ThreadInbox key={threadId} threadId={threadId} />;
}

/** The title bar: the thread (a link back to it), then "Inbox" and its count. */
function ThreadInboxHeaderTitle({ subPath }: PluginNavPanelProps) {
  const threadId = selectedIdFrom(subPath) ?? "";
  const navigate = useBbNavigate();
  const { items } = useInbox();
  const now = useNow();
  const title = useThreadTitle(threadId, items) ?? "Thread";
  const open = countsByThread(items, now, [threadId])[threadId]?.open ?? 0;
  return (
    <div className="flex min-w-0 items-center gap-1.5 text-sm">
      <button
        type="button"
        title="Open thread"
        disabled={!threadId}
        onClick={() => navigate.toThread(threadId)}
        className="min-w-0 truncate rounded-sm font-medium text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
      >
        {title}
      </button>
      <Icon
        name="ChevronRight"
        className="size-3.5 shrink-0 text-muted-foreground/60"
        aria-hidden
      />
      <span className="shrink-0 font-medium text-foreground">Inbox</span>
      {open > 0 && (
        <span
          aria-label={`${open} waiting`}
          className="shrink-0 rounded-full bg-surface-raised px-1.5 py-px text-[11px] font-medium text-muted-foreground tabular-nums"
        >
          {open}
        </span>
      )}
    </div>
  );
}

function ThreadInboxHeaderActions({ subPath }: PluginNavPanelProps) {
  const threadId = selectedIdFrom(subPath);
  const navigate = useBbNavigate();
  return (
    <div className="flex items-center gap-1">
      {threadId && <BackToThread threadId={threadId} />}
      <Button
        size="sm"
        variant="ghost"
        className="text-muted-foreground"
        onClick={() => navigate.toPluginPanel(PANEL_PATH, { subPath: "" })}
      >
        All inbox
      </Button>
    </div>
  );
}

function useThreadInboxPageTitle({ subPath }: PluginNavPanelProps): ExperimentalPageTitle {
  const threadId = selectedIdFrom(subPath) ?? "";
  const { items } = useInbox();
  const title = useThreadTitle(threadId, items);
  return { title: title ? `Inbox · ${title}` : "Thread inbox" };
}

/** Open and snoozed counts for the threads whose header is on screen. */
function useThreadButtonData({
  threadIds,
}: PluginThreadActionDataInput): Record<string, ThreadCounts> {
  const { items } = useInbox();
  const now = useNow();
  return useMemo(
    () => countsByThread(items, now, threadIds),
    [items, now, threadIds],
  );
}

/** bb has no built-in "Inbox" glyph (it falls back to a bolt); this is Lucide's `inbox` tray. */
const TRAY_ICON = "inbox/tray";

function TrayIcon({ className }: { className?: string }) {
  return <TrayGlyph className={className} />;
}

function InboxNavigation() {
  const navigate = useBbNavigate();
  useRealtime(OPEN_INBOX, () => {
    navigate.toPluginPanel(PANEL_PATH, { subPath: "" });
  });
  return null;
}

export default definePluginApp((app) => {
  app.experimental_icons.register({ name: TRAY_ICON, component: TrayIcon });
  app.slots.experimental_appOverlay({
    id: "inbox-navigation",
    component: InboxNavigation,
  });
  app.slots.navPanel({
    id: PANEL_ID,
    title: "Inbox",
    icon: TRAY_ICON,
    path: PANEL_PATH,
    component: InboxPage,
    experimental_sidebar: InboxSidebar,
    experimental_useBadge: useInboxBadge,
  });
  app.slots.navPanel({
    id: THREAD_PANEL_ID,
    title: "Thread inbox",
    icon: TRAY_ICON,
    path: THREAD_PANEL_PATH,
    component: ThreadInboxPage,
    // Opened from the thread header only: no rail entry, no command palette
    // entry, and the thread list stays the sidebar.
    experimental_hideFromNavigation: true,
    experimental_headerTitle: ThreadInboxHeaderTitle,
    headerContent: ThreadInboxHeaderActions,
    experimental_usePageTitle: useThreadInboxPageTitle,
  });
  app.slots.experimental_threadAction<Record<string, ThreadCounts>>({
    id: "thread-inbox",
    title: "Thread inbox",
    icon: TRAY_ICON,
    group: "inbox",
    placement: "header",
    // Reads the shared store: no RPC call of its own.
    useData: useThreadButtonData,
    item: ({ thread, data, navigate }) => {
      const text = threadButtonText(data[thread.id]);
      if (!text) return null;
      return {
        icon: TRAY_ICON,
        ...text,
        run: () =>
          navigate.toPluginPanel(THREAD_PANEL_PATH, { subPath: thread.id }),
      };
    },
  });
});
