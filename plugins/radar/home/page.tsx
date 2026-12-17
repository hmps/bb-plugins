// bb-plugin-radar — the Home page.
//
// One "Home" destination in the navigation rail. It took the place of the
// global Inbox page. The page has two columns that collapse to one on a
// narrow pane:
//   - left: a greeting, a short summary, a checklist of open items (and the
//     ones closed today, struck through), the threads that are moving, and
//     whether detection reads final replies;
//   - right: one actionable card per open item, then the snoozed items.
// A new-thread composer floats at the bottom of the page. A "Chat" tab in
// bb's side panel shows a card's thread beside the page. Each card opens its
// thread inbox (app.tsx) for the actions a card has no room for.
//
// Keyboard: j/k or the arrow keys move the active card, e dismisses it, r
// opens the reply box, p opens its chat in the side panel, o opens the full
// thread, and Escape closes a box or clears the active card.
//
// The page talks to server.ts through the home_* RPC methods, and imports
// the contract's types only.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import {
  ThreadChat,
  type definePluginApp,
  experimental_NewThreadComposer as NewThreadComposer,
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  experimental_showErrorToast,
  experimental_useAppPanel,
  experimental_useSidebarThreads,
  useBbContext,
  useBbNavigate,
  useSdk,
  useSettings,
  type ExperimentalBadge,
  type NewThreadRequest,
  type PluginNavPanelProps,
  type PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import type { HomeItem, Overview } from "./contract";
import {
  DATE_LOCALE,
  KIND_LABELS,
  actionsFor,
  breadcrumb,
  canReply,
  dayLine,
  describe,
  age,
  askedTitle,
  elapsed,
  greetingFor,
  isMoving,
  kindOf,
  neighbourOf,
  replyInput,
  snoozeChoices,
  summarize,
  type AnswerInput,
  type CardAction,
  type KnownKind,
} from "./lib";
import {
  markReadLocally,
  removeOpenItem,
  removeSnoozedItem,
  requestRefresh,
  useHome,
  useNow,
  type HomeRpc,
} from "./use-home";
import {
  ApproveGlyph,
  ArrowUpRightGlyph,
  BanGlyph,
  BellGlyph,
  CheckGlyph,
  ChevronDownGlyph,
  ChevronRightGlyph,
  CircleCheckGlyph,
  HandGlyph,
  PanelRightGlyph,
  ReplyGlyph,
  SplitGlyph,
  XGlyph,
} from "./glyphs";
import { TrayGlyph } from "../components/ui/glyphs";
import { wakeLabel } from "../lib/inbox";
import { cn } from "../lib/utils";

const PANEL_ID = "home";
export const HOME_PANEL_PATH = "home";
/** The per-thread inbox page in app.tsx: one thread's items, with every action. */
const THREAD_INBOX_PATH = "thread";
/** Open items the checklist shows before "Show all". */
const CHECKLIST_LIMIT = 7;
/** Moving threads shown before "+N more". */
const MOVING_LIMIT = 6;
/** How long a confirmation line stays on the page. */
const FLASH_MS = 4_000;
/** The side-panel tab that shows a thread's chat. */
const CHAT_TAB_ID = "chat";
const CHAT_TAB = {
  id: CHAT_TAB_ID,
  context: { kind: "nav-panel", panelId: PANEL_ID },
  availability: "action",
} as const;
/** The contract's limits (app.tsx imports the contract's types only). */
const REPLY_MAX = 4_000;
const REJECT_REASON_MAX = 500;
/**
 * One page column. From @5xl up it is its own scroll area, with the composer
 * clearance at the bottom. The small side padding (cancelled by the negative
 * margin) keeps focus rings and hover borders inside the scroll clip.
 */
const COLUMN =
  "min-w-0 @5xl:-mx-3 @5xl:h-full @5xl:min-h-0 @5xl:overflow-y-auto @5xl:overscroll-contain @5xl:px-3 @5xl:pb-64 @5xl:pt-24 [scrollbar-width:thin]";

// ---------------------------------------------------------------------------
// Keyboard scope
//
// Shortcuts listen on the document, so a key pressed outside any page (on
// the body, say) still works. When two Home pages share a split, the one the
// user touched last takes the key. The handler calls preventDefault, so the
// other page sees the key as handled and skips it.

let activePane: HTMLElement | null = null;

function markActivePane(event: { currentTarget: HTMLElement }) {
  activePane = event.currentTarget;
}

function ownsKey(pane: HTMLElement, target: EventTarget | null): boolean {
  if (target instanceof Node && pane.contains(target)) return true;
  // A key inside another Home or Inbox page belongs to that page.
  if (target instanceof Element && target.closest("[data-home-pane], [data-inbox-pane]")) {
    return false;
  }
  return !activePane?.isConnected || activePane === pane;
}

/** Arrow keys and Escape act only from inside the page or from the body. */
function isLocalKey(pane: HTMLElement, target: EventTarget | null): boolean {
  return target === document.body || (target instanceof Node && pane.contains(target));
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
// Small parts

/**
 * One quiet hue per kind, as the Inbox page uses: blue decisions, coral
 * approvals, gold to-dos. Host theme tokens only, so both themes work.
 */
const KIND_CHIP: Record<KnownKind, string> = {
  decide: "bg-timeline-accent/10 text-timeline-accent",
  approve: "bg-attention/10 text-attention",
  do: "bg-warning/10 text-warning-text",
};

function KindChip({ kind, className }: { kind: KnownKind; className?: string }) {
  return (
    <span
      className={cn("grid shrink-0 place-items-center rounded-lg", KIND_CHIP[kind], className)}
      title={KIND_LABELS[kind]}
    >
      <KindGlyph kind={kind} className="size-4" />
    </span>
  );
}

/** Unread: a warm dot, the colour of "this needs you". */
function UnreadDot() {
  return <span className="size-2 shrink-0 rounded-full bg-attention" aria-label="Unread" />;
}

function KindGlyph({ kind, className }: { kind: KnownKind; className?: string }) {
  if (kind === "approve") return <ApproveGlyph className={className} />;
  if (kind === "do") return <HandGlyph className={className} />;
  return <SplitGlyph className={className} />;
}

function IconButton({
  label,
  onClick,
  disabled,
  children,
  pressed,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
  pressed?: boolean;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className="grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-state-hover hover:text-foreground hover:duration-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 aria-pressed:bg-state-active aria-pressed:text-foreground"
    >
      {children}
    </button>
  );
}

const PILL =
  "inline-flex max-w-full items-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm transition-colors duration-150 hover:duration-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";

function Pill({
  children,
  onClick,
  disabled,
  suggested,
  title,
}: {
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  suggested?: boolean;
  title?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={cn(
        PILL,
        suggested
          ? "border-timeline-accent/35 bg-timeline-accent/10 text-foreground hover:bg-timeline-accent/15"
          : "border-border bg-transparent text-foreground hover:bg-state-hover",
      )}
    >
      <span className="truncate">{children}</span>
    </button>
  );
}

/**
 * A small icon-only tool in a card footer. A disabled tool keeps its pointer
 * events, so its tooltip still says why.
 */
function ToolButton({
  label,
  title,
  onClick,
  disabled,
  pressed,
  children,
}: {
  label: string;
  title: string;
  onClick: () => void;
  disabled?: boolean;
  pressed?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={title}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className="grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors duration-150 enabled:hover:bg-state-hover enabled:hover:text-foreground enabled:hover:duration-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-default disabled:opacity-40 aria-pressed:bg-timeline-accent/10 aria-pressed:text-timeline-accent"
    >
      {children}
    </button>
  );
}

const BOX_BUTTON =
  "inline-flex h-8 items-center rounded-md px-3 text-sm transition-colors duration-150 hover:duration-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";

/**
 * A short text box inside a card: the free-text reply and the reject reason.
 * Cmd/Ctrl+Enter sends, Escape cancels. The text stays when the send fails.
 */
function InlineBox({
  testId,
  label,
  ariaLabel,
  placeholder,
  helper,
  submitLabel,
  maxLength,
  busy,
  focusRequest,
  onCancel,
  onSubmit,
}: {
  testId: string;
  label: string;
  ariaLabel: string;
  placeholder: string;
  helper: string;
  submitLabel: string;
  maxLength: number;
  busy: boolean;
  focusRequest: number;
  onCancel: () => void;
  onSubmit: (text: string) => void;
}) {
  const [text, setText] = useState("");
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const value = text.trim();
  const canSend = !busy && value !== "";

  // `r` on a card whose box is open already moves the focus back into it.
  useEffect(() => {
    inputRef.current?.focus();
  }, [focusRequest]);

  const send = () => {
    if (canSend) onSubmit(value);
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onCancel();
    } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      send();
    }
  };

  return (
    <div
      data-testid={testId}
      className="overflow-hidden rounded-xl border border-border transition-colors duration-150 focus-within:bg-surface-raised focus-within:ring-1 focus-within:ring-ring focus-within:ring-inset"
    >
      <p className="px-4 pt-3 pb-1.5 text-xs font-medium text-muted-foreground">{label}</p>
      <textarea
        ref={inputRef}
        aria-label={ariaLabel}
        value={text}
        rows={2}
        maxLength={maxLength}
        autoFocus
        placeholder={placeholder}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={onKeyDown}
        className="block field-sizing-content min-h-14 w-full resize-y bg-transparent px-4 py-1 text-sm leading-relaxed text-foreground placeholder:text-muted-foreground/80 focus-visible:outline-none"
      />
      <div className="flex items-center justify-end gap-3 px-4 pt-1 pb-3">
        <span className="mr-auto text-[11px] text-muted-foreground">{helper}</span>
        <button
          type="button"
          disabled={busy}
          onClick={onCancel}
          className={cn(BOX_BUTTON, "text-foreground hover:bg-state-hover")}
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={!canSend}
          onClick={send}
          className={cn(
            BOX_BUTTON,
            canSend
              ? "bg-primary text-primary-foreground hover:bg-primary/90"
              : "border border-border text-foreground",
          )}
        >
          {submitLabel}
        </button>
      </div>
    </div>
  );
}

/** A short confirmation line at the top of the page, as the Inbox shows. */
function Flash({ text, count }: { text: string | null; count: number }) {
  return (
    <div
      role="status"
      className="pointer-events-none absolute inset-x-0 top-4 z-20 flex justify-center px-4"
    >
      {text && (
        <p
          key={count}
          data-testid="home-flash"
          className="flex items-center gap-2 rounded-lg border border-border bg-surface-raised px-3 py-2 text-[13px] text-foreground shadow-lg"
        >
          <CheckGlyph className="size-3.5 shrink-0 text-success" strokeWidth={2.5} />
          {text}
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Left column

function Greeting({ now, name }: { now: number; name: string }) {
  const second = name.trim() || dayLine(now);
  return (
    <h1 className="text-4xl font-medium leading-[1.08] tracking-tight text-foreground @lg:text-5xl">
      <span className="block">{greetingFor(new Date(now).getHours())}</span>
      <span className="block text-muted-foreground">{second}</span>
    </h1>
  );
}

function SummaryBlock({
  checked,
  ready,
  hint,
}: {
  checked: string;
  ready: string;
  hint: string | null;
}) {
  return (
    <div className="space-y-3" data-testid="home-summary">
      <p className="text-base leading-relaxed text-foreground/85 @lg:text-lg">
        <span className="block">{checked}</span>
        <span className="block">{ready}</span>
      </p>
      {hint && <p className="text-sm leading-relaxed text-muted-foreground">{hint}</p>}
    </div>
  );
}

/** How old a request is, small and muted; the full date shows on hover. */
function Age({ since, now }: { since: number; now: number }) {
  return (
    <time
      dateTime={new Date(since).toISOString()}
      title={askedTitle(since)}
      data-testid="home-age"
      className="shrink-0 text-xs tabular-nums text-muted-foreground"
    >
      {age(since, now)}
    </time>
  );
}

function Checklist({
  open,
  recentlyClosed,
  activeId,
  now,
  onSelect,
}: {
  open: readonly HomeItem[];
  recentlyClosed: readonly HomeItem[];
  activeId: string | null;
  now: number;
  onSelect: (item: HomeItem) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const visible = showAll ? open : open.slice(0, CHECKLIST_LIMIT);
  if (open.length === 0 && recentlyClosed.length === 0) return null;

  return (
    <div>
      <ul className="space-y-0.5" aria-label="Checklist">
        {recentlyClosed.map((item) => (
          <li
            key={item.id}
            className="flex items-center gap-3 px-2 py-1.5"
            data-testid="home-checklist-closed"
          >
            <span className="grid size-8 shrink-0 place-items-center rounded-full bg-success/10 text-success">
              <CheckGlyph className="size-3.5" strokeWidth={2.5} />
            </span>
            <span className="min-w-0 truncate text-[15px] text-muted-foreground line-through decoration-muted-foreground/60">
              {item.question}
            </span>
          </li>
        ))}
        {visible.map((item) => {
          const kind = kindOf(item);
          const active = activeId === item.id;
          return (
            <li key={item.id}>
              <button
                type="button"
                onClick={() => onSelect(item)}
                data-testid="home-checklist-item"
                aria-current={active ? "true" : undefined}
                className={cn(
                  "group flex w-full min-w-0 items-center gap-3 rounded-lg px-2 py-1.5 text-left transition-colors duration-150 hover:bg-state-hover hover:duration-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                  active && "bg-state-active",
                )}
              >
                <KindChip kind={kind} className="size-8" />
                <span className="min-w-0 flex-1 truncate text-[15px] text-foreground">
                  {item.question}
                </span>
                {item.readAt === null && (
                  <UnreadDot />
                )}
                <Age since={item.createdAt} now={now} />
              </button>
            </li>
          );
        })}
      </ul>
      {open.length > CHECKLIST_LIMIT && (
        <button
          type="button"
          onClick={() => setShowAll((value) => !value)}
          aria-expanded={showAll}
          className="mt-3 inline-flex items-center gap-1.5 rounded-full border border-border px-3 py-1 text-sm text-muted-foreground transition-colors duration-150 hover:bg-state-hover hover:text-foreground hover:duration-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <ChevronDownGlyph
            className={cn("size-3.5 transition-transform", showAll && "rotate-180")}
          />
          {showAll ? "Show less" : `Show all ${open.length}`}
        </button>
      )}
    </div>
  );
}

function MovingList({
  threads,
  projectNames,
  now,
  status,
  onSideChat,
}: {
  threads: readonly PluginSidebarThread[];
  projectNames: ReadonlyMap<string, string>;
  now: number;
  status: "error" | "loading" | "ready";
  onSideChat: (threadId: string, title: string) => void;
}) {
  const navigate = useBbNavigate();
  const [showAll, setShowAll] = useState(false);
  const visible = showAll ? threads : threads.slice(0, MOVING_LIMIT);

  return (
    <section aria-labelledby="home-moving-heading" data-testid="home-moving">
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <h2
          id="home-moving-heading"
          className="flex items-center gap-2 text-sm font-medium text-muted-foreground"
        >
          {threads.length > 0 && (
            <span className="relative flex size-2" aria-hidden="true">
              <span className="absolute inline-flex size-full rounded-full bg-success/50 motion-safe:animate-ping" />
              <span className="relative inline-flex size-2 rounded-full bg-success" />
            </span>
          )}
          Moving
        </h2>
        {threads.length > 0 && (
          <span className="text-xs tabular-nums text-muted-foreground">{threads.length}</span>
        )}
      </div>
      {status === "loading" && threads.length === 0 ? (
        <p className="text-sm text-muted-foreground">Looking for running threads…</p>
      ) : threads.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing is running right now.</p>
      ) : (
        <ul className="-mx-2 space-y-0.5">
          {visible.map((thread) => {
            const project = projectNames.get(thread.projectId) ?? null;
            const since = thread.experimental_statusChangedAt || thread.updatedAt;
            return (
              <li key={thread.id} className="group relative">
                <button
                  type="button"
                  onClick={() => navigate.toThread(thread.id)}
                  data-testid="home-moving-thread"
                  title={thread.indicatorLabel ?? "Running"}
                  className="flex w-full min-w-0 items-center gap-3 rounded-lg px-2 py-1.5 text-left transition-colors duration-150 hover:bg-state-hover hover:duration-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <span className="grid size-5 shrink-0 place-items-center text-muted-foreground">
                    {thread.indicator !== "none" ? (
                      <ThreadStatusGlyph indicator={thread.indicator} size="compact" />
                    ) : (
                      <span className="size-1.5 rounded-full bg-success motion-safe:animate-pulse" />
                    )}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[15px] text-foreground">
                    {thread.displayTitle}
                    {project && (
                      <span className="ml-2 text-sm text-muted-foreground">{project}</span>
                    )}
                  </span>
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground transition-opacity group-focus-within:opacity-0 group-hover:opacity-0">
                    {elapsed(since, now)}
                  </span>
                </button>
                {/* Over the elapsed time; shows on hover or keyboard focus. */}
                <button
                  type="button"
                  title="Open in side panel"
                  aria-label={`Open ${thread.displayTitle} in the side panel`}
                  data-testid="home-moving-side-chat"
                  onClick={() => onSideChat(thread.id, thread.displayTitle)}
                  className="absolute top-1/2 right-1 grid size-7 -translate-y-1/2 place-items-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-state-hover hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring group-hover:opacity-100"
                >
                  <PanelRightGlyph className="size-4" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {threads.length > MOVING_LIMIT && (
        <button
          type="button"
          onClick={() => setShowAll((value) => !value)}
          className="mt-2 text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
        >
          {showAll ? "Show less" : `+${threads.length - MOVING_LIMIT} more`}
        </button>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Right column

function SnoozeMenu({
  now,
  disabled,
  onPick,
}: {
  now: number;
  disabled: boolean;
  onPick: (until: number, label: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative">
      <IconButton
        label="Snooze"
        pressed={open}
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
      >
        <BellGlyph className="size-4" />
      </IconButton>
      {open && (
        <div
          role="menu"
          aria-label="Snooze until"
          className="absolute right-0 top-9 z-20 w-48 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
        >
          {snoozeChoices(now).map((choice) => (
            <button
              key={choice.label}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onPick(choice.until, choice.label);
              }}
              className="flex w-full items-center justify-between gap-3 rounded-md px-2.5 py-1.5 text-left text-sm hover:bg-state-hover focus-visible:bg-state-hover focus-visible:outline-none"
            >
              {choice.label}
              <span className="text-xs text-muted-foreground">
                {new Date(choice.until).toLocaleString(DATE_LOCALE, {
                  weekday: "short",
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

type BoxMode = "reply" | "reject";

/** One write from a card. `closes` puts the item in the closed list. */
interface Step {
  closes: boolean;
  call: () => Promise<unknown>;
  failure: string;
  /** A confirmation line to show on success. */
  flash?: string;
}

interface CardControls {
  run: (item: HomeItem, step: Step) => Promise<void>;
  activate: (id: string) => void;
  toggleBox: (id: string, mode: BoxMode) => void;
  closeBox: () => void;
  openThread: (item: HomeItem) => void;
  openSideChat: (item: HomeItem) => void;
  openThreadInbox: (item: HomeItem) => void;
}

function ItemCard({
  item,
  rpc,
  now,
  active,
  busy,
  box,
  controls,
  registerRef,
}: {
  item: HomeItem;
  rpc: HomeRpc;
  now: number;
  active: boolean;
  busy: boolean;
  box: { mode: BoxMode; focus: number } | null;
  controls: CardControls;
  registerRef: (id: string, element: HTMLElement | null) => void;
}) {
  const kind = kindOf(item);
  const crumbs = breadcrumb(item);
  const description = describe(item);
  const actions = actionsFor(item);
  const unread = item.readAt === null;
  const replies = canReply(item);
  const { run } = controls;

  const answer = (input: AnswerInput, failure = "Could not send the answer") =>
    run(item, { closes: true, call: () => rpc.call("home_answer", { id: item.id, ...input }), failure });

  const act = (action: CardAction) =>
    action.type === "done"
      ? run(item, {
          closes: true,
          call: () => rpc.call("home_done", { id: item.id }),
          failure: "Could not mark it done",
        })
      : answer(action.input);

  const reply = (text: string) => {
    const input = replyInput(item, text);
    if (input) void answer(input, "Could not send the reply");
  };

  const reject = (reason: string) =>
    void run(item, {
      closes: true,
      call: () => rpc.call("home_reject", { id: item.id, reason }),
      failure: "Could not reject it",
      flash: "Rejected; the inbox learns from the reason",
    });

  return (
    <article
      ref={(element) => registerRef(item.id, element)}
      data-testid="home-card"
      data-item-id={item.id}
      data-highlighted={active ? "true" : undefined}
      aria-busy={busy}
      aria-current={active ? "true" : undefined}
      aria-label={item.question}
      onPointerDown={() => controls.activate(item.id)}
      onFocus={() => controls.activate(item.id)}
      className={cn(
        "scroll-mt-6 overflow-hidden rounded-xl border bg-card text-card-foreground transition-[border-color,box-shadow] duration-200",
        active
          ? "border-timeline-accent/50 ring-2 ring-timeline-accent/30"
          : "border-border hover:border-foreground/20",
        busy && "opacity-70",
      )}
    >
      <header className="flex items-center gap-3 border-b border-border bg-muted/40 py-3 pl-6 pr-3">
        <KindChip kind={kind} className="size-7" />
        <h3 className="min-w-0 flex-1 text-[15px] font-medium leading-snug text-foreground">
          {item.question}
        </h3>
        {unread && <UnreadDot />}
        <Age since={item.createdAt} now={now} />
        <div className="-my-1 flex shrink-0 items-center">
          <SnoozeMenu
            now={now}
            disabled={busy}
            onPick={(until) =>
              void run(item, {
                closes: false,
                call: () => rpc.call("home_snooze", { id: item.id, until }),
                failure: "Could not snooze it",
              })
            }
          />
          {kind === "do" && (
            <IconButton
              label="Mark done"
              disabled={busy}
              onClick={() =>
                void run(item, {
                  closes: true,
                  call: () => rpc.call("home_done", { id: item.id }),
                  failure: "Could not mark it done",
                })
              }
            >
              <CheckGlyph className="size-4" />
            </IconButton>
          )}
          <IconButton
            label="Reject (not an inbox item)"
            pressed={box?.mode === "reject"}
            disabled={busy}
            onClick={() => controls.toggleBox(item.id, "reject")}
          >
            <BanGlyph className="size-4" />
          </IconButton>
          <IconButton
            label="Dismiss"
            disabled={busy}
            onClick={() =>
              void run(item, {
                closes: true,
                call: () => rpc.call("home_dismiss", { id: item.id }),
                failure: "Could not dismiss it",
              })
            }
          >
            <XGlyph className="size-4" />
          </IconButton>
        </div>
      </header>
      <div className="space-y-3.5 px-6 py-5">
        {crumbs.length > 0 && (
          <p className="flex min-w-0 items-center gap-1.5 text-sm text-foreground/90">
            {crumbs.map((crumb, index) => (
              <span key={index} className="flex min-w-0 items-center gap-1.5">
                {index > 0 && (
                  <ChevronRightGlyph className="size-3.5 shrink-0 text-muted-foreground" />
                )}
                <span className="truncate">{crumb}</span>
              </span>
            ))}
          </p>
        )}
        {description && (
          <p className="line-clamp-3 text-sm leading-relaxed text-muted-foreground">
            {description}
          </p>
        )}
        {/* Answers on the left get the room; the chat tools sit small on the right. */}
        <div className="flex items-end justify-between gap-4 pt-1.5">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            {actions.map((action, index) => (
              <Pill
                key={`${action.type}-${index}`}
                suggested={action.suggested}
                disabled={busy}
                title={action.suggested ? "Suggested" : undefined}
                onClick={() => void act(action)}
              >
                {action.label}
              </Pill>
            ))}
          </div>
          <div className="flex shrink-0 items-center gap-0.5 self-end" data-testid="home-card-tools">
            <ToolButton
              label="Reply"
              title={replies ? "Reply (r)" : "Reply in side chat for multi-question cards"}
              pressed={box?.mode === "reply"}
              disabled={busy || !replies}
              onClick={() => controls.toggleBox(item.id, "reply")}
            >
              <ReplyGlyph className="size-3.5" />
            </ToolButton>
            <ToolButton
              label="Side chat"
              title="Side chat (p)"
              disabled={busy}
              onClick={() => controls.openSideChat(item)}
            >
              <PanelRightGlyph className="size-3.5" />
            </ToolButton>
            <ToolButton
              label="Thread inbox"
              title="Thread inbox: every item of this thread, with all actions"
              disabled={busy}
              onClick={() => controls.openThreadInbox(item)}
            >
              <TrayGlyph className="size-3.5" />
            </ToolButton>
            <ToolButton
              label="Open chat"
              title="Open chat (o)"
              disabled={busy}
              onClick={() => controls.openThread(item)}
            >
              <ArrowUpRightGlyph className="size-3.5" />
            </ToolButton>
          </div>
        </div>
        {box?.mode === "reply" && replies && (
          <InlineBox
            testId="home-reply-box"
            label="Reply to the agent"
            ariaLabel="Reply"
            placeholder="Write your answer…"
            helper="The agent gets your text as the answer."
            submitLabel="Send"
            maxLength={REPLY_MAX}
            busy={busy}
            focusRequest={box.focus}
            onCancel={controls.closeBox}
            onSubmit={reply}
          />
        )}
        {box?.mode === "reject" && (
          <InlineBox
            testId="home-reject-box"
            label="Why should this not be in the inbox?"
            ariaLabel="Reason to reject"
            placeholder="For example: a status report, not a question for me"
            helper={
              item.source === "detected"
                ? "Detection learns from the reason."
                : "The agent and detection learn from the reason."
            }
            submitLabel="Reject"
            maxLength={REJECT_REASON_MAX}
            busy={busy}
            focusRequest={box.focus}
            onCancel={controls.closeBox}
            onSubmit={reject}
          />
        )}
      </div>
    </article>
  );
}

function EmptyCards() {
  return (
    <div
      className="rounded-xl border border-dashed border-border px-6 py-10 text-center"
      data-testid="home-empty"
    >
      <CircleCheckGlyph className="mx-auto size-6 text-success" />
      <p className="mt-3 text-[15px] font-medium text-foreground">You are all caught up</p>
      <p className="mx-auto mt-1 max-w-sm text-sm leading-relaxed text-muted-foreground">
        New asks from your threads show here as cards.
      </p>
    </div>
  );
}

/**
 * The snoozed items, under the cards: collapsed to one quiet line until the
 * user opens it. Each row says when it wakes, and can wake it now.
 */
function SnoozedGroup({
  items,
  now,
  busyIds,
  onWake,
  onOpen,
}: {
  items: readonly HomeItem[];
  now: number;
  busyIds: ReadonlySet<string>;
  onWake: (item: HomeItem) => void;
  onOpen: (item: HomeItem) => void;
}) {
  const [open, setOpen] = useState(false);
  if (items.length === 0) return null;
  return (
    <section className="pt-2" data-testid="home-snoozed">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="inline-flex items-center gap-1.5 rounded-md px-1 py-0.5 text-sm text-muted-foreground transition-colors duration-150 hover:text-foreground hover:duration-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <ChevronDownGlyph className={cn("size-3.5 transition-transform", !open && "-rotate-90")} />
        <BellGlyph className="size-3.5" />
        Snoozed ({items.length})
      </button>
      {open && (
        <ul className="mt-2 divide-y divide-border rounded-xl border border-border" aria-label="Snoozed items">
          {items.map((item) => {
            const busy = busyIds.has(item.id);
            const crumbs = breadcrumb(item);
            return (
              <li
                key={item.id}
                className={cn("flex items-center gap-3 py-2.5 pl-4 pr-2", busy && "opacity-70")}
                data-testid="home-snoozed-item"
                aria-busy={busy}
              >
                <KindChip kind={kindOf(item)} className="size-7" />
                <button
                  type="button"
                  onClick={() => onOpen(item)}
                  title="Thread inbox"
                  className="min-w-0 flex-1 rounded-md text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <span className="block truncate text-sm text-foreground">{item.question}</span>
                  {crumbs.length > 0 && (
                    <span className="block truncate text-xs text-muted-foreground">
                      {crumbs.join(" › ")}
                    </span>
                  )}
                </button>
                {item.snoozedUntil !== null && (
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    wakes {wakeLabel(item.snoozedUntil, now)}
                  </span>
                )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onWake(item)}
                  className="h-7 shrink-0 rounded-md px-2.5 text-xs text-foreground transition-colors duration-150 hover:bg-state-hover hover:duration-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                >
                  Wake now
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** Whether final replies are read for asks, as one quiet status line. */
function DetectionLine({ detection }: { detection: Overview["detection"] }) {
  return (
    <p className="flex items-start gap-2 text-xs text-muted-foreground" data-testid="home-detection">
      <span
        aria-hidden
        className={cn(
          "mt-[5px] size-1.5 shrink-0 rounded-full",
          detection.enabled ? "bg-success" : "bg-muted-foreground/40",
        )}
      />
      <span>
        {detection.enabled
          ? `Final replies are scanned for asks (${detection.model}).`
          : `Final replies are not scanned for asks: ${detection.reason ?? "not configured"}.`}
      </span>
    </p>
  );
}

function CardSkeletons() {
  return (
    <div className="space-y-6" aria-label="Loading">
      {[0, 1, 2].map((index) => (
        <div key={index} className="h-40 animate-pulse rounded-xl bg-muted/60" />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Composer

function ComposerDock() {
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const { projectId } = useBbContext();

  const submit = useCallback(
    async (request: NewThreadRequest) => {
      try {
        const thread = await sdk.threads.spawn(request);
        navigate.toThread(thread.id);
      } catch (error) {
        experimental_showErrorToast({ error, fallbackMessage: "Could not start the chat" });
        // Rethrow so the composer keeps the draft.
        throw error;
      }
    },
    [sdk, navigate],
  );

  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 bg-linear-to-t from-background from-60% to-transparent px-6 pb-6 pt-16 @3xl:px-12">
      <div className="pointer-events-auto mx-auto w-full max-w-3xl" data-testid="home-composer">
        <NewThreadComposer
          placeholder="Start a new chat…"
          draftKey="home:new-thread"
          {...(projectId ? { defaultProjectId: projectId } : {})}
          onSubmit={submit}
        />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The page

function useMovingThreads() {
  const { status, threads, projects } = experimental_useSidebarThreads();
  const moving = useMemo(
    () =>
      threads
        .filter(isMoving)
        .slice()
        .sort(
          (a, b) =>
            (b.experimental_statusChangedAt || b.updatedAt) -
            (a.experimental_statusChangedAt || a.updatedAt),
        ),
    [threads],
  );
  const projectNames = useMemo(
    () =>
      new Map(
        projects.filter((project) => !project.isPersonal).map((project) => [project.id, project.name]),
      ),
    [projects],
  );
  return { status, moving, projectNames };
}

const NAV_KEYS = new Set(["j", "k", "ArrowDown", "ArrowUp"]);
const ITEM_KEYS = new Set(["e", "r", "p", "o"]);

function HomePage(_props: PluginNavPanelProps) {
  const { overview, error, rpc } = useHome();
  const now = useNow();
  const settings = useSettings();
  const navigate = useBbNavigate();
  const panel = experimental_useAppPanel();
  const name = typeof settings.values?.name === "string" ? settings.values.name : "";
  const { status: threadStatus, moving, projectNames } = useMovingThreads();

  const open = overview?.open ?? [];
  const openRef = useRef(open);
  openRef.current = open;

  /** The card that keys act on; it stays until it closes or Escape clears it. */
  const [activeId, setActiveId] = useState<string | null>(null);
  /** The one open text box on the page; `focus` counts focus requests. */
  const [box, setBox] = useState<{ id: string; mode: BoxMode; focus: number } | null>(null);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [flash, setFlash] = useState<{ text: string; count: number } | null>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const cardRefs = useRef(new Map<string, HTMLElement>());
  const registerRef = useCallback((id: string, element: HTMLElement | null) => {
    if (element) cardRefs.current.set(id, element);
    else cardRefs.current.delete(id);
  }, []);

  useEffect(() => {
    if (!flash) return;
    const timer = setTimeout(() => setFlash(null), FLASH_MS);
    return () => clearTimeout(timer);
  }, [flash]);

  const markRead = (item: HomeItem) => {
    if (item.readAt !== null) return;
    markReadLocally(item.id, Date.now());
    void rpc.call("home_mark_read", { id: item.id }).catch(() => undefined);
  };

  /** Make a card active: scroll to it, ring it, and mark it read. */
  const select = (item: HomeItem) => {
    cardRefs.current.get(item.id)?.scrollIntoView?.({ behavior: "smooth", block: "center" });
    setActiveId(item.id);
    markRead(item);
  };

  const setBusy = (id: string, on: boolean) =>
    setBusyIds((current) => {
      const next = new Set(current);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const run = async (item: HomeItem, step: Step) => {
    setBusy(item.id, true);
    try {
      await step.call();
    } catch (error) {
      experimental_showErrorToast({ error, fallbackMessage: step.failure });
      setBusy(item.id, false);
      return;
    }
    // The item leaves the list: the next card (or the one above) takes over.
    const ids = openRef.current.map((candidate) => candidate.id);
    setActiveId((current) => (current === item.id ? neighbourOf(ids, item.id) : current));
    setBox((current) => (current?.id === item.id ? null : current));
    setBusy(item.id, false);
    removeOpenItem(item.id, step.closes, Date.now());
    requestRefresh(rpc);
    if (step.flash) {
      const text = step.flash;
      setFlash((current) => ({ text, count: (current?.count ?? 0) + 1 }));
    }
  };

  const openBox = (id: string, mode: BoxMode) =>
    setBox((current) => ({ id, mode, focus: (current?.focus ?? 0) + 1 }));

  const openThread = (item: HomeItem) => {
    markRead(item);
    const seq = item.messageSeq;
    navigate.toThread(item.threadId, seq != null && seq >= 0 ? { messageSeq: seq } : undefined);
  };

  const openThreadInbox = (item: HomeItem) => {
    markRead(item);
    navigate.toPluginPanel(THREAD_INBOX_PATH, { subPath: item.threadId });
  };

  const wake = async (item: HomeItem) => {
    setBusy(item.id, true);
    try {
      await rpc.call("home_unsnooze", { id: item.id });
    } catch (error) {
      experimental_showErrorToast({ error, fallbackMessage: "Could not wake it" });
      setBusy(item.id, false);
      return;
    }
    setBusy(item.id, false);
    removeSnoozedItem(item.id);
    requestRefresh(rpc);
  };

  const openInPanel = (threadId: string, title: string) => {
    const accepted = panel.openTab({ tab: CHAT_TAB, params: { threadId }, title });
    if (!accepted) {
      experimental_showErrorToast({
        error: null,
        fallbackMessage: "Could not open the chat in the side panel",
      });
    }
  };

  const controls: CardControls = {
    run,
    activate: setActiveId,
    toggleBox: (id, mode) =>
      box?.id === id && box.mode === mode ? setBox(null) : openBox(id, mode),
    closeBox: () => setBox(null),
    openThread,
    openSideChat: (item) => {
      markRead(item);
      openInPanel(item.threadId, item.threadTitle ?? item.question);
    },
    openThreadInbox,
  };

  // The document listener reads the latest render through this ref.
  const onKeyRef = useRef<(event: KeyboardEvent) => void>(() => undefined);
  onKeyRef.current = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.shiftKey || event.isComposing) return;
    const key = event.key;
    if (!NAV_KEYS.has(key) && !ITEM_KEYS.has(key) && key !== "Escape") return;
    const pane = paneRef.current;
    if (!pane || isEditable(event.target) || !ownsKey(pane, event.target)) return;
    // An open menu (Snooze) owns the keys until it closes.
    if (pane.querySelector('[role="menu"]')) return;
    const local = isLocalKey(pane, event.target);
    const items = openRef.current;
    const active = items.find((item) => item.id === activeId) ?? null;

    if (NAV_KEYS.has(key)) {
      if (items.length === 0) return;
      if (key.startsWith("Arrow") && !local) return;
      // A second page in a split sees the event as handled and skips it.
      event.preventDefault();
      const index = active ? items.indexOf(active) : -1;
      const down = key === "j" || key === "ArrowDown";
      const next = items[down ? Math.min(items.length - 1, index + 1) : Math.max(0, index - 1)];
      if (next) select(next);
      return;
    }
    if (key === "Escape") {
      if (!local) return;
      if (box) {
        event.preventDefault();
        setBox(null);
      } else if (activeId) {
        event.preventDefault();
        setActiveId(null);
      }
      return;
    }
    if (!active || event.repeat) return;
    event.preventDefault();
    if (busyIds.has(active.id)) return;
    if (key === "e") {
      void run(active, {
        closes: true,
        call: () => rpc.call("home_dismiss", { id: active.id }),
        failure: "Could not dismiss it",
      });
    } else if (key === "r") {
      if (!canReply(active)) return;
      cardRefs.current.get(active.id)?.scrollIntoView?.({ behavior: "smooth", block: "center" });
      openBox(active.id, "reply");
    } else if (key === "p") {
      controls.openSideChat(active);
    } else if (key === "o") {
      openThread(active);
    }
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => onKeyRef.current(event);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const summary = summarize({
    open,
    snoozedCount: overview?.snoozedCount ?? 0,
    runningCount: moving.length,
  });

  return (
    <div
      ref={paneRef}
      className="@container relative h-full"
      data-testid="home-page"
      data-home-pane=""
      onPointerDownCapture={markActivePane}
      onFocusCapture={markActivePane}
    >
      {/* Narrow: one page scroll. Wide (@5xl): each column scrolls on its own. */}
      <div className="h-full overflow-y-auto [scrollbar-width:thin] @5xl:overflow-hidden">
        <div className="mx-auto grid w-full max-w-[90rem] grid-cols-1 gap-14 px-8 pb-64 pt-12 @3xl:px-12 @3xl:pt-16 @5xl:h-full @5xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] @5xl:grid-rows-[minmax(0,1fr)] @5xl:gap-16 @5xl:px-16 @5xl:py-0 @6xl:gap-24 @7xl:gap-28 @7xl:px-24">
          <div className={cn(COLUMN, "space-y-11")} data-testid="home-left-column">
            <Greeting now={now} name={name} />
            {overview ? (
              <SummaryBlock {...summary} />
            ) : (
              <div className="h-14 w-3/4 animate-pulse rounded-lg bg-muted/60" />
            )}
            {error && (
              <p className="text-sm text-destructive" role="alert">
                Could not load Home: {error}
              </p>
            )}
            {overview && (
              <Checklist
                open={open}
                recentlyClosed={overview.recentlyClosed}
                activeId={activeId}
                now={now}
                onSelect={select}
              />
            )}
            <MovingList
              threads={moving}
              projectNames={projectNames}
              now={now}
              status={threadStatus}
              onSideChat={openInPanel}
            />
            {overview && <DetectionLine detection={overview.detection} />}
          </div>
          <div
            className={cn(COLUMN, "space-y-6")}
            aria-label="Open items"
            data-testid="home-right-column"
          >
            {!overview ? (
              <CardSkeletons />
            ) : open.length === 0 ? (
              <EmptyCards />
            ) : (
              open.map((item) => (
                <ItemCard
                  key={item.id}
                  item={item}
                  rpc={rpc}
                  now={now}
                  active={activeId === item.id}
                  busy={busyIds.has(item.id)}
                  box={box?.id === item.id ? box : null}
                  controls={controls}
                  registerRef={registerRef}
                />
              ))
            )}
            {overview && (
              <SnoozedGroup
                items={overview.snoozed}
                now={now}
                busyIds={busyIds}
                onWake={(item) => void wake(item)}
                onOpen={openThreadInbox}
              />
            )}
          </div>
        </div>
      </div>
      <ComposerDock />
      <Flash text={flash?.text ?? null} count={flash?.count ?? 0} />
    </div>
  );
}

/** The thread id a "Chat" tab was opened with, or null. Params are untrusted. */
function threadIdOf(params: unknown): string | null {
  if (typeof params !== "object" || params === null || Array.isArray(params)) return null;
  const threadId = (params as { threadId?: unknown }).threadId;
  return typeof threadId === "string" && threadId.length > 0 && threadId.length <= 64
    ? threadId
    : null;
}

/** The side-panel "Chat" tab: one thread's live chat, opened from a card. */
function ChatTab({ params }: { params: unknown }) {
  const threadId = threadIdOf(params);
  if (!threadId) {
    return (
      <div
        className="grid h-full place-items-center p-6 text-center text-sm text-muted-foreground"
        data-testid="home-chat-tab-empty"
      >
        Pick "Side chat" on a Home card, or press p, to show its chat here.
      </div>
    );
  }
  return <ThreadChat key={threadId} threadId={threadId} variant="compact" layout="contained" />;
}

/** The rail badge: open items; the warning tone while one is unread. */
export function useHomeBadge(): ExperimentalBadge | null {
  const { overview } = useHome();
  if (!overview || overview.open.length === 0) return null;
  const count = overview.open.length;
  return {
    count,
    tone: overview.unreadCount > 0 ? "warning" : "neutral",
    label: `${count} open ${count === 1 ? "item" : "items"} on Home`,
  };
}

type PluginAppBuilder = Parameters<Parameters<typeof definePluginApp>[0]>[0];

/** Register the Home page and its "Chat" side-panel tab. app.tsx calls this. */
export function registerHome(app: PluginAppBuilder): void {
  app.slots.navPanel({
    id: PANEL_ID,
    title: "Home",
    icon: "Home",
    path: HOME_PANEL_PATH,
    component: HomePage,
    experimental_useBadge: useHomeBadge,
  });
  // An action tab: it opens from a card with the thread in its params. No
  // useVisible: a hidden tab makes openTab decline, so the panel's "+" menu
  // lists "Chat" too and shows the empty state there.
  app.slots.experimental_tab({
    context: { kind: "nav-panel", panelId: PANEL_ID },
    availability: "action",
    id: CHAT_TAB_ID,
    title: "Chat",
    icon: "MessageSquare",
    layout: "flush",
    component: ChatTab,
  });
}
