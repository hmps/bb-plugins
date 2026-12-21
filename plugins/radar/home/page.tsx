// bb-plugin-radar — the Home page.
//
// One "Home" destination in the navigation rail. It took the place of the
// global Inbox page. One 720 px column:
//   - a greeting, two summary lines, and a "New chat" button;
//   - project tabs ("All", one per project, "No project"), with a "…" menu
//     for the tabs that do not fit, and a quiet "N snoozed" link;
//   - one card per open item: the agent's summary, the real content (the
//     options, or the passage the ask came from), and an action bar with
//     Done, Steer, and the recommended action as the one primary button.  A Steer is an answer: it closes the item.
// A click on a card title opens the focus view in the same page: a list of
// the items (Needs you / In progress / Closed) and the item's timeline, its
// actions, and a Steer box. A "Chat" tab in bb's side panel shows a card's
// thread beside the page.
//
// After Already resolved, Done, or Don't show again, a bar offers to resolve
// the other open items of the same thread ("Resolve the other N items from
// <thread>?"). It shows from the first resolve; Shift+E or its button marks
// them all already resolved (no thread message); Escape, its ✕, or OFFER_MS
// with no action hides it.
// Items that detection closed (answered in the thread, or resolved by the
// agent's reply) show a Reopen button in the focus view.
//
// Keyboard: j/k or the arrow keys move the active card (or the focused item
// in the focus view), Enter opens the focus view, e marks it already resolved, r opens the
// Steer box, p opens the chat in the side panel, o opens the full thread,
// Shift+E accepts the resolve-the-others offer, and Escape closes the offer,
// a box, leaves the focus view, or clears the active card.
//
// The page talks to server.ts through the home_* RPC methods, and imports
// the contract's types only.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject } from "react";
import {
  ThreadChat,
  type definePluginApp,
  experimental_showErrorToast,
  experimental_useAppPanel,
  experimental_useSidebarThreads,
  useBbContext,
  useBbNavigate,
  useSettings,
  type ExperimentalBadge,
  type PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import type { HomeItem, TimelineMessage } from "./contract";
import {
  ALL_TAB,
  DATE_LOCALE,
  KIND_LABELS,
  age,
  askedTitle,
  breadcrumb,
  choicesFor,
  clock,
  closedLabel,
  closedTodayCount,
  dayLine,
  describe,
  greetingFor,
  inTab,
  isMoving,
  kindOf,
  neighbourOf,
  primaryFor,
  projectTabs,
  snoozeChoices,
  splitClosed,
  summarize,
  type AnswerInput,
  type CardChoices,
  type KnownKind,
  type PrimaryAction,
  type ProjectTab,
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
  AlarmGlyph,
  ApproveGlyph,
  ArchiveGlyph,
  ArrowLeftGlyph,
  ArrowUpGlyph,
  ArrowUpRightGlyph,
  AskGlyph,
  CheckGlyph,
  ChevronDownGlyph,
  ChevronRightGlyph,
  ChevronUpGlyph,
  EllipsisGlyph,
  EyeOffGlyph,
  HandGlyph,
  ListGlyph,
  MessageGlyph,
  PenGlyph,
  RadarGlyph,
  SparkleGlyph,
  SplitGlyph,
  UndoGlyph,
  UserGlyph,
  XGlyph,
} from "./glyphs";
import { wakeLabel } from "../lib/inbox";
import { cn } from "../lib/utils";

const PANEL_ID = "home";
export const HOME_PANEL_PATH = "home";
/** Project tabs shown before the "…" menu. */
const TAB_LIMIT = 4;
/** How long a confirmation line stays on the page. */
const FLASH_MS = 4_000;
/** How long the resolve-the-others offer waits for an action. */
const OFFER_MS = 15_000;
/** The most ids one home_dismiss_many call takes. */
const DISMISS_BATCH = 100;
/** Close reasons that detection sets; the user can reopen these items. */
const REOPENABLE = new Set(["answered-in-thread", "resolved"]);
/** The side-panel tab that shows a thread's chat. */
const CHAT_TAB_ID = "chat";
const CHAT_TAB = {
  id: CHAT_TAB_ID,
  context: { kind: "nav-panel", panelId: PANEL_ID },
  availability: "action",
} as const;
/** The contract's limits (app.tsx imports the contract's types only). */
const STEER_MAX = 4_000;
const REJECT_REASON_MAX = 500;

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

/** Arrow keys, Enter, and Escape act only from inside the page or from the body. */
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

/** A key on a button or link does that control's own work. */
function isControl(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && Boolean(target.closest("button, a, [role='menuitem']"));
}

// ---------------------------------------------------------------------------
// Small parts

/**
 * One quiet hue per kind: blue decisions, coral approvals, gold to-dos. Host
 * theme tokens only, so both themes work.
 */
const KIND_CHIP: Record<KnownKind, string> = {
  decide: "bg-timeline-accent/10 text-timeline-accent",
  approve: "bg-attention/10 text-attention",
  do: "bg-warning/10 text-warning-text",
};

function KindGlyph({ kind, className }: { kind: KnownKind; className?: string }) {
  if (kind === "approve") return <ApproveGlyph className={className} />;
  if (kind === "do") return <HandGlyph className={className} />;
  return <SplitGlyph className={className} />;
}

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

const FOCUS_RING = "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

function IconButton({
  label,
  onClick,
  disabled,
  children,
  pressed,
  className,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
  pressed?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-state-hover hover:text-foreground hover:duration-0 disabled:pointer-events-none disabled:opacity-50 aria-pressed:bg-state-active aria-pressed:text-foreground",
        FOCUS_RING,
        className,
      )}
    >
      {children}
    </button>
  );
}

const BUTTON =
  "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md px-3 text-sm transition-colors duration-150 hover:duration-0 disabled:pointer-events-none disabled:opacity-50 " +
  FOCUS_RING;
const OUTLINE = "border border-border bg-transparent text-foreground hover:bg-state-hover";
const PRIMARY = "bg-foreground font-medium text-background hover:bg-foreground/90";
const QUIET = "text-muted-foreground hover:bg-state-hover hover:text-foreground";

/** How old a request is, small and muted; the full date shows on hover. */
function Age({ since, now, className }: { since: number; now: number; className?: string }) {
  return (
    <time
      dateTime={new Date(since).toISOString()}
      title={askedTitle(since)}
      data-testid="home-age"
      className={cn("shrink-0 text-xs tabular-nums text-muted-foreground", className)}
    >
      {age(since, now)}
    </time>
  );
}

/** A short confirmation line at the top of the page. */
function Flash({ text, count }: { text: string | null; count: number }) {
  return (
    <div role="status" className="pointer-events-none absolute inset-x-0 top-4 z-30 flex justify-center px-4">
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

/** The offer to resolve the other open items of a thread, at the bottom of the page. */
function OfferBar({
  count,
  title,
  busy,
  onAccept,
  onClose,
}: {
  count: number;
  title: string;
  busy: boolean;
  onAccept: () => void;
  onClose: () => void;
}) {
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-6 z-30 flex justify-center px-4">
      <div
        role="status"
        data-testid="home-bulk-offer"
        className="pointer-events-auto flex max-w-full items-center gap-3 rounded-lg border border-border bg-surface-raised py-1.5 pr-1.5 pl-3 text-[13px] text-foreground shadow-lg"
      >
        <span className="min-w-0 truncate">
          Resolve the other {count === 1 ? "item" : `${count} items`} from {title}?
        </span>
        <button
          type="button"
          disabled={busy}
          onClick={onAccept}
          className={cn(BUTTON, PRIMARY, "shrink-0")}
          data-testid="home-bulk-offer-accept"
        >
          Resolve {count === 1 ? "it" : "all"}
          <kbd className="font-sans text-[11px] opacity-70">⇧E</kbd>
        </button>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className={cn(BUTTON, QUIET, "w-8 shrink-0 px-0")}
          data-testid="home-bulk-offer-close"
        >
          <XGlyph className="size-3.5" />
        </button>
      </div>
    </div>
  );
}

/** Closes a popover on a click outside it or on Escape. */
function useDismiss(open: boolean, close: () => void, rootRef: RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
      }
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, close, rootRef]);
}

const MENU = "absolute z-20 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg";
const MENU_ITEM =
  "flex w-full items-center justify-between gap-3 rounded-md px-2.5 py-1.5 text-left text-sm hover:bg-state-hover focus-visible:bg-state-hover focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50";

/** A button that opens a menu. `children` gets a function that closes it. */
function MenuButton({
  label,
  icon,
  menuLabel,
  disabled,
  align = "left",
  trigger,
  children,
}: {
  label: string;
  icon?: ReactNode;
  menuLabel: string;
  disabled?: boolean;
  align?: "left" | "right";
  /** A custom trigger look; the icon button by default. */
  trigger?: (props: { open: boolean; toggle: () => void }) => ReactNode;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, close, rootRef);
  const toggle = () => setOpen((value) => !value);
  return (
    <div ref={rootRef} className="relative">
      {trigger ? (
        trigger({ open, toggle })
      ) : (
        <IconButton label={label} pressed={open} disabled={disabled} onClick={toggle}>
          {icon}
        </IconButton>
      )}
      {open && (
        <div
          role="menu"
          aria-label={menuLabel}
          className={cn(MENU, "top-9 w-56", align === "right" ? "right-0" : "left-0")}
        >
          {children(close)}
        </div>
      )}
    </div>
  );
}

function SnoozeItems({ now, close, onPick }: { now: number; close: () => void; onPick: (until: number) => void }) {
  return (
    <>
      {snoozeChoices(now).map((choice) => (
        <button
          key={choice.label}
          type="button"
          role="menuitem"
          onClick={() => {
            close();
            onPick(choice.until);
          }}
          className={MENU_ITEM}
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
    </>
  );
}

/**
 * A short text box: the Steer text and the "Don't show again" reason.
 * Cmd/Ctrl+Enter sends, Escape cancels. The text stays when the send fails.
 */
function TextBox({
  testId,
  label,
  ariaLabel,
  placeholder,
  submitLabel,
  maxLength,
  busy,
  focusRequest,
  danger,
  onCancel,
  onSubmit,
}: {
  testId: string;
  label: string;
  ariaLabel: string;
  placeholder: string;
  submitLabel: string;
  maxLength: number;
  busy: boolean;
  focusRequest: number;
  danger?: boolean;
  onCancel: () => void;
  onSubmit: (text: string) => Promise<boolean>;
}) {
  const [text, setText] = useState("");
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const value = text.trim();
  const canSend = !busy && value !== "";

  // `r` on a card whose box is open already moves the focus back into it.
  useEffect(() => {
    inputRef.current?.focus();
  }, [focusRequest]);

  const send = async () => {
    if (canSend && (await onSubmit(value))) setText("");
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape") {
      // Also from the buttons: the page's key handler skips a handled event.
      event.preventDefault();
      onCancel();
    } else if (event.target === inputRef.current && event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void send();
    }
  };

  return (
    <div
      data-testid={testId}
      onKeyDown={onKeyDown}
      className="overflow-hidden rounded-xl border border-border transition-colors duration-150 focus-within:ring-1 focus-within:ring-ring focus-within:ring-inset"
    >
      <p className="px-4 pt-3 pb-1 text-xs text-muted-foreground">{label}</p>
      <textarea
        ref={inputRef}
        aria-label={ariaLabel}
        value={text}
        rows={2}
        maxLength={maxLength}
        autoFocus
        placeholder={placeholder}
        onChange={(event) => setText(event.target.value)}
        className="block field-sizing-content min-h-14 w-full resize-y bg-transparent px-4 py-1 text-sm leading-relaxed text-foreground placeholder:text-muted-foreground/80 focus-visible:outline-none"
      />
      <div className="flex items-center justify-end gap-2 px-4 pt-1 pb-3">
        <span className="mr-auto text-[11px] text-muted-foreground">⌘↵ sends · Esc closes</span>
        <button type="button" disabled={busy} onClick={onCancel} className={cn(BUTTON, QUIET)}>
          Cancel
        </button>
        <button
          type="button"
          disabled={!canSend}
          onClick={() => void send()}
          className={cn(BUTTON, danger ? "bg-destructive text-destructive-foreground hover:bg-destructive/90" : PRIMARY)}
        >
          {submitLabel}
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Card content

/**
 * The options as a radio list. The recommended one is selected at first; the
 * primary button sends the selected one.
 */
function ChoiceList({
  item,
  choices,
  selected,
  disabled,
  onSelect,
}: {
  item: HomeItem;
  choices: CardChoices;
  selected: number | null;
  disabled: boolean;
  onSelect: (index: number) => void;
}) {
  if (choices.options.length === 0) return null;
  return (
    <div role="radiogroup" aria-label={item.question} className="flex flex-col gap-2" data-testid="home-options">
      {choices.options.map((option, index) => {
        const checked = selected === index;
        return (
          <button
            key={index}
            type="button"
            role="radio"
            aria-checked={checked}
            disabled={disabled}
            onClick={() => onSelect(index)}
            className={cn(
              "flex w-full items-start gap-3 rounded-lg border px-3.5 py-[13px] text-left transition-colors duration-150 hover:duration-0 disabled:opacity-60",
              FOCUS_RING,
              checked
                ? "border-timeline-accent bg-timeline-accent/5"
                : "border-border hover:bg-state-hover",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border",
                checked ? "border-timeline-accent bg-timeline-accent" : "border-muted-foreground/60",
              )}
            >
              {checked && <span className="size-1.5 rounded-full bg-background" />}
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-2 text-sm text-foreground">
                <span className="min-w-0 break-words">{option.label}</span>
                {option.recommended && (
                  <span className="rounded bg-success/10 px-1.5 py-px text-[11px] font-medium text-success">
                    Recommended
                  </span>
                )}
              </span>
              {option.does && (
                <span className="mt-1 block text-[13px] leading-relaxed text-muted-foreground">{option.does}</span>
              )}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** The selected option of an item; it starts at the recommended one. */
function useSelection(item: HomeItem, choices: CardChoices) {
  const [selected, setSelected] = useState<number | null>(choices.preselected);
  // A new ask can change the options: start again from the recommendation.
  const signature = `${item.id}:${item.lastAskedAt}`;
  const last = useRef(signature);
  if (last.current !== signature) {
    last.current = signature;
    setSelected(choices.preselected);
  }
  return [selected, setSelected] as const;
}

/** The passage of the agent message the ask came from, with a link to it. */
function SourcePassage({ item, now, onOpen }: { item: HomeItem; now: number; onOpen: () => void }) {
  if (!item.excerpt) return null;
  return (
    <figure className="space-y-2" data-testid="home-excerpt">
      <blockquote className="line-clamp-[10] whitespace-pre-line border-l-2 border-border pl-3.5 text-[13px] leading-relaxed text-muted-foreground">
        {item.excerpt}
      </blockquote>
      <figcaption>
        <button
          type="button"
          onClick={onOpen}
          className={cn(
            "inline-flex items-center gap-1 rounded text-xs text-muted-foreground/80 hover:text-foreground",
            FOCUS_RING,
          )}
        >
          From the agent's message · {age(item.createdAt, now)} ago
          <ArrowUpRightGlyph className="size-3" />
        </button>
      </figcaption>
    </figure>
  );
}

function Summary({ item }: { item: HomeItem }) {
  const text = describe(item);
  if (!text) return null;
  return (
    <div className="flex gap-3">
      <SparkleGlyph className="mt-1 size-3.5 shrink-0 text-muted-foreground" />
      <p className="line-clamp-3 min-w-0 text-sm leading-relaxed text-foreground/90" data-testid="home-summary">
        {text}
      </p>
    </div>
  );
}

function Breadcrumb({ item, className }: { item: HomeItem; className?: string }) {
  const crumbs = breadcrumb(item);
  if (crumbs.length === 0) return null;
  return (
    <p className={cn("flex min-w-0 items-center gap-1 text-xs text-muted-foreground", className)}>
      {crumbs.map((crumb, index) => (
        <span key={index} className="flex min-w-0 items-center gap-1">
          {index > 0 && <ChevronRightGlyph className="size-3 shrink-0" />}
          <span className="truncate">{crumb}</span>
        </span>
      ))}
    </p>
  );
}

// ---------------------------------------------------------------------------
// Actions

/** What a write does to the item on this page. */
type Effect = "close" | "snooze" | "stay";

interface Step {
  effect: Effect;
  call: () => Promise<unknown>;
  failure: string;
  /** A confirmation line to show on success. */
  flash?: string;
  /** On success, offer to resolve the thread's other open items. */
  offer?: boolean;
}

/** The writes a card or the focus view makes. Each resolves to success. */
interface ItemActions {
  answer: (item: HomeItem, input: AnswerInput) => Promise<boolean>;
  primary: (item: HomeItem, action: PrimaryAction) => Promise<boolean>;
  /** Done: "Mark done" on a to-do, else close without a message. */
  done: (item: HomeItem) => Promise<boolean>;
  archive: (item: HomeItem) => Promise<boolean>;
  snooze: (item: HomeItem, until: number) => Promise<boolean>;
  steer: (item: HomeItem, text: string) => Promise<boolean>;
  reject: (item: HomeItem, reason: string) => Promise<boolean>;
  hand: (item: HomeItem) => Promise<boolean>;
  openThread: (item: HomeItem) => void;
  openSideChat: (item: HomeItem) => void;
  /** Open an item that detection closed again. */
  reopen: (item: HomeItem) => Promise<boolean>;
}

function tomorrowMorning(now: number): number {
  return snoozeChoices(now).find((choice) => choice.label === "Tomorrow morning")!.until;
}

/** The rare actions: snooze until tomorrow, open, hand, "Already resolved" (E), and "Don't show again" (no key). */
function MoreItems({
  item,
  now,
  close,
  actions,
  onReject,
}: {
  item: HomeItem;
  now: number;
  close: () => void;
  actions: ItemActions;
  onReject: () => void;
}) {
  const pick = (action: () => void) => () => {
    close();
    action();
  };
  return (
    <>
      {item.status === "open" && (
        <button
          type="button"
          role="menuitem"
          className={MENU_ITEM}
          onClick={pick(() => void actions.snooze(item, tomorrowMorning(now)))}
        >
          Snooze until tomorrow <kbd className="text-xs text-muted-foreground">S</kbd>
        </button>
      )}
      <button type="button" role="menuitem" className={MENU_ITEM} onClick={pick(() => actions.openSideChat(item))}>
        Open chat beside <kbd className="text-xs text-muted-foreground">P</kbd>
      </button>
      <button type="button" role="menuitem" className={MENU_ITEM} onClick={pick(() => actions.openThread(item))}>
        Open thread <kbd className="text-xs text-muted-foreground">O</kbd>
      </button>
      {item.parentThreadId && (
        <button type="button" role="menuitem" className={MENU_ITEM} onClick={pick(() => void actions.hand(item))}>
          Hand to parent thread
        </button>
      )}
      <div role="separator" className="my-1 h-px bg-border" />
      {item.status !== "closed" && (
        <button type="button" role="menuitem" className={MENU_ITEM} onClick={pick(() => void actions.archive(item))}>
          Already resolved <kbd className="text-xs text-muted-foreground">E</kbd>
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        className={cn(MENU_ITEM, "text-destructive")}
        onClick={pick(onReject)}
      >
        Don't show again
      </button>
    </>
  );
}

type BoxMode = "steer" | "reject";

function steerLabel(item: HomeItem): string {
  return `Sends to “${item.threadTitle ?? "the thread"}”. The item closes as answered.`;
}

function RejectBox({
  item,
  busy,
  focus,
  actions,
  onClose,
}: {
  item: HomeItem;
  busy: boolean;
  focus: number;
  actions: ItemActions;
  onClose: () => void;
}) {
  return (
    <TextBox
      testId="home-reject-box"
      label={
        item.source === "detected"
          ? "Why should this not show here? Detection learns from the reason."
          : "Why should this not show here? The agent and detection learn from the reason."
      }
      ariaLabel="Reason"
      placeholder="For example: a status report, not a question for me"
      submitLabel="Don't show again"
      maxLength={REJECT_REASON_MAX}
      busy={busy}
      focusRequest={focus}
      danger
      onCancel={onClose}
      onSubmit={(reason) => actions.reject(item, reason)}
    />
  );
}

// ---------------------------------------------------------------------------
// Home: cards

function ItemCard({
  item,
  now,
  active,
  busy,
  box,
  actions,
  onActivate,
  onFocusView,
  onToggleBox,
  onCloseBox,
  registerRef,
}: {
  item: HomeItem;
  now: number;
  active: boolean;
  busy: boolean;
  box: { mode: BoxMode; focus: number } | null;
  actions: ItemActions;
  onActivate: () => void;
  onFocusView: () => void;
  onToggleBox: (mode: BoxMode) => void;
  onCloseBox: () => void;
  registerRef: (id: string, element: HTMLElement | null) => void;
}) {
  const kind = kindOf(item);
  const choices = useMemo(() => choicesFor(item), [item]);
  const [selected, setSelected] = useSelection(item, choices);
  const primary = primaryFor(choices, selected);
  const unread = item.readAt === null;

  return (
    <article
      ref={(element) => registerRef(item.id, element)}
      data-testid="home-card"
      data-item-id={item.id}
      data-highlighted={active ? "true" : undefined}
      aria-busy={busy}
      aria-current={active ? "true" : undefined}
      aria-label={item.question}
      onPointerDown={onActivate}
      onFocus={onActivate}
      className={cn(
        "scroll-mt-6 overflow-visible rounded-xl border bg-card text-card-foreground transition-[border-color,box-shadow] duration-200",
        active ? "border-timeline-accent/50 ring-2 ring-timeline-accent/25" : "border-border",
        busy && "opacity-70",
      )}
    >
      <header className="flex items-center gap-3.5 border-b border-border px-[18px] py-3.5 @xl:px-6 @xl:py-[18px]">
        <KindChip kind={kind} className="size-8" />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            {unread && <UnreadDot />}
            <h3 className="min-w-0 text-[15px] font-medium leading-snug text-foreground">
              <button
                type="button"
                onClick={onFocusView}
                className={cn("rounded text-left hover:underline hover:underline-offset-4", FOCUS_RING)}
                data-testid="home-card-title"
              >
                {item.question}
              </button>
            </h3>
          </div>
          <Breadcrumb item={item} className="mt-0.5" />
        </div>
        <Age since={item.lastAskedAt} now={now} />
        <IconButton label="Open in focus view" onClick={onFocusView} className="-mr-2 size-7">
          <ChevronRightGlyph className="size-4" />
        </IconButton>
      </header>
      <div className="flex flex-col gap-3.5 px-[18px] pt-4 pb-5 @xl:gap-[18px] @xl:px-6 @xl:pt-5 @xl:pb-6">
        <Summary item={item} />
        <ChoiceList item={item} choices={choices} selected={selected} disabled={busy} onSelect={setSelected} />
        {choices.options.length === 0 && (
          <SourcePassage item={item} now={now} onOpen={() => actions.openThread(item)} />
        )}
        {box?.mode === "steer" && (
          <TextBox
            testId="home-steer-box"
            label={steerLabel(item)}
            ariaLabel="Steer"
            placeholder="Write to the agent…"
            submitLabel="Send"
            maxLength={STEER_MAX}
            busy={busy}
            focusRequest={box.focus}
            onCancel={onCloseBox}
            onSubmit={async (text) => {
              const ok = await actions.steer(item, text);
              if (ok) onCloseBox();
              return ok;
            }}
          />
        )}
        {box?.mode === "reject" && (
          <RejectBox item={item} busy={busy} focus={box.focus} actions={actions} onClose={onCloseBox} />
        )}
      </div>
      <footer
        className="flex flex-col gap-2 border-t border-border px-[18px] py-3.5 @xl:flex-row-reverse @xl:items-center @xl:px-6"
        data-testid="home-card-actions"
      >
        {primary && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void actions.primary(item, primary)}
            className={cn(BUTTON, PRIMARY, "w-full @xl:w-auto")}
            data-testid="home-primary"
          >
            <span className="truncate">{primary.label}</span>
          </button>
        )}
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <MenuButton
            label="Snooze"
            menuLabel="Snooze until"
            icon={<AlarmGlyph className="size-4" />}
            disabled={busy}
          >
            {(close) => (
              <SnoozeItems now={now} close={close} onPick={(until) => void actions.snooze(item, until)} />
            )}
          </MenuButton>
          <MenuButton label="More" menuLabel="More actions" icon={<EllipsisGlyph className="size-4" />} disabled={busy}>
            {(close) => (
              <MoreItems item={item} now={now} close={close} actions={actions} onReject={() => onToggleBox("reject")} />
            )}
          </MenuButton>
          <span className="flex-1" />
          {primary?.type !== "done" && (
            <button type="button" disabled={busy} onClick={() => void actions.done(item)} className={cn(BUTTON, OUTLINE)}>
              <CheckGlyph className="size-3.5" />
              Done
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            aria-pressed={box?.mode === "steer"}
            onClick={() => onToggleBox("steer")}
            className={cn(BUTTON, OUTLINE, "aria-pressed:bg-state-active")}
          >
            <MessageGlyph className="size-3.5" />
            Steer
          </button>
        </div>
      </footer>
    </article>
  );
}

function Tabs({
  tabs,
  current,
  snoozedCount,
  snoozedOpen,
  onPick,
  onToggleSnoozed,
}: {
  tabs: ProjectTab[];
  current: string;
  snoozedCount: number;
  snoozedOpen: boolean;
  onPick: (key: string) => void;
  onToggleSnoozed: () => void;
}) {
  const shown = tabs.slice(0, TAB_LIMIT + 1);
  const rest = tabs.slice(TAB_LIMIT + 1);
  const restCurrent = rest.find((tab) => tab.key === current) ?? null;
  const tabButton = (tab: ProjectTab) => (
    <button
      key={tab.key}
      type="button"
      role="tab"
      aria-selected={tab.key === current}
      onClick={() => onPick(tab.key)}
      className={cn(
        "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-sm transition-colors duration-150 hover:duration-0",
        FOCUS_RING,
        tab.key === current
          ? "border border-border bg-muted/60 font-medium text-foreground"
          : "text-muted-foreground hover:text-foreground",
      )}
    >
      {tab.label}
      <span className="text-xs tabular-nums text-muted-foreground">{tab.count}</span>
    </button>
  );
  return (
    <div className="flex items-center gap-2" data-testid="home-tabs">
      <div role="tablist" aria-label="Projects" className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none]">
        {shown.map(tabButton)}
        {restCurrent && tabButton(restCurrent)}
      </div>
      {rest.length > 0 && (
        <MenuButton label="More projects" menuLabel="More projects" icon={<EllipsisGlyph className="size-4" />}>
          {(close) =>
            rest.map((tab) => (
              <button
                key={tab.key}
                type="button"
                role="menuitem"
                onClick={() => {
                  close();
                  onPick(tab.key);
                }}
                className={MENU_ITEM}
              >
                <span className="truncate">{tab.label}</span>
                <span className="text-xs tabular-nums text-muted-foreground">{tab.count}</span>
              </button>
            ))
          }
        </MenuButton>
      )}
      <span className="flex-1" />
      {snoozedCount > 0 && (
        <button
          type="button"
          aria-expanded={snoozedOpen}
          onClick={onToggleSnoozed}
          className={cn("inline-flex shrink-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-xs", QUIET)}
          data-testid="home-snoozed-link"
        >
          <AlarmGlyph className="size-3.5" />
          {snoozedCount} snoozed
        </button>
      )}
    </div>
  );
}

/** The snoozed items, under the tabs while the "N snoozed" link is open. */
function SnoozedList({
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
  if (items.length === 0) return null;
  return (
    <ul className="divide-y divide-border rounded-xl border border-border" aria-label="Snoozed items" data-testid="home-snoozed">
      {items.map((item) => {
        const busy = busyIds.has(item.id);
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
              className={cn("min-w-0 flex-1 rounded-md text-left", FOCUS_RING)}
            >
              <span className="block truncate text-sm text-foreground">{item.question}</span>
              <span className="block truncate text-xs text-muted-foreground">{breadcrumb(item).join(" › ")}</span>
            </button>
            {item.snoozedUntil !== null && (
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                wakes {wakeLabel(item.snoozedUntil, now)}
              </span>
            )}
            <button type="button" disabled={busy} onClick={() => onWake(item)} className={cn(BUTTON, QUIET, "h-7 text-xs")}>
              Wake now
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function EmptyState({ closedToday, working }: { closedToday: number; working: number }) {
  const parts = [
    `${closedToday} closed today`,
    working > 0 ? `${working} ${working === 1 ? "thread is" : "threads are"} working` : null,
  ].filter(Boolean);
  return (
    <div className="flex flex-col items-center px-6 py-16 text-center" data-testid="home-empty">
      <span className="grid size-14 place-items-center rounded-full bg-muted/60 text-muted-foreground">
        <RadarGlyph className="size-6" />
      </span>
      <p className="mt-4 text-[15px] font-medium text-foreground">Nothing needs you</p>
      <p className="mt-1 text-sm text-muted-foreground">{parts.join(" · ")}.</p>
    </div>
  );
}

function CardSkeletons() {
  return (
    <div className="space-y-5" aria-label="Loading">
      {[0, 1, 2].map((index) => (
        <div key={index} className="h-48 animate-pulse rounded-xl bg-muted/60" />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Focus view

type Segment = "needs" | "progress" | "closed";

const SEGMENTS: { key: Segment; label: string }[] = [
  { key: "needs", label: "Needs you" },
  { key: "progress", label: "In progress" },
  { key: "closed", label: "Closed" },
];

function useTimeline(rpc: HomeRpc, id: string) {
  const [state, setState] = useState<{ id: string; messages: TimelineMessage[] | null }>({ id, messages: null });
  useEffect(() => {
    let live = true;
    setState({ id, messages: null });
    rpc
      .call("home_timeline", { id })
      .then((result) => {
        if (live) setState({ id, messages: result.messages });
      })
      .catch(() => {
        if (live) setState({ id, messages: [] });
      });
    return () => {
      live = false;
    };
  }, [rpc, id]);
  return state.id === id ? state.messages : null;
}

function TimelineRow({ icon, children, last }: { icon: ReactNode; children: ReactNode; last?: boolean }) {
  return (
    <li className="relative flex gap-4 pb-7">
      {!last && <span aria-hidden className="absolute top-8 bottom-0 left-[13px] w-px bg-border" />}
      <span className="grid size-7 shrink-0 place-items-center rounded-full bg-muted/70 text-muted-foreground">
        {icon}
      </span>
      <div className="min-w-0 flex-1 pt-1">{children}</div>
    </li>
  );
}

function AgentMessage({ message }: { message: TimelineMessage }) {
  const [open, setOpen] = useState(false);
  return (
    <TimelineRow icon={<MessageGlyph className="size-3.5" />}>
      <p className="flex items-baseline justify-between gap-3 text-sm">
        <span>
          <span className="font-medium text-foreground">Agent</span> <span className="text-muted-foreground">wrote</span>
        </span>
        <span className="text-xs tabular-nums text-muted-foreground">{clock(message.at)}</span>
      </p>
      <p
        className={cn(
          "mt-2 whitespace-pre-line text-sm leading-relaxed text-foreground/85",
          !open && "line-clamp-3",
        )}
      >
        {message.text}
      </p>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className={cn("mt-1 rounded text-xs text-muted-foreground hover:text-foreground", FOCUS_RING)}
      >
        {open ? "Show less" : "Show the message"}
      </button>
    </TimelineRow>
  );
}

function FocusRow({
  item,
  now,
  selected,
  onSelect,
}: {
  item: HomeItem;
  now: number;
  selected: boolean;
  onSelect: () => void;
}) {
  const summary = describe(item);
  return (
    <li>
      <button
        type="button"
        onClick={onSelect}
        aria-current={selected ? "true" : undefined}
        data-testid="home-focus-row"
        data-item-id={item.id}
        className={cn(
          "flex w-full items-start gap-3 rounded-lg px-3 py-2.5 text-left transition-colors duration-150 hover:duration-0",
          FOCUS_RING,
          selected ? "bg-state-active" : "hover:bg-state-hover",
        )}
      >
        <KindChip kind={kindOf(item)} className="size-7" />
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            {item.status === "open" && item.readAt === null && <UnreadDot />}
            <span className="truncate text-sm text-foreground">{item.question}</span>
          </span>
          {summary && <span className="block truncate text-xs text-muted-foreground">{summary}</span>}
          {item.status === "snoozed" && item.snoozedUntil !== null && (
            <span className="block text-xs text-muted-foreground">wakes {wakeLabel(item.snoozedUntil, now)}</span>
          )}
        </span>
        <Age since={item.closedAt ?? item.lastAskedAt} now={now} className="pt-0.5" />
      </button>
    </li>
  );
}

function StatusChip({ item }: { item: HomeItem }) {
  const [label, tone] =
    item.status === "open"
      ? ["Needs you", "bg-warning"]
      : item.status === "snoozed"
        ? ["Snoozed", "bg-muted-foreground/50"]
        : [closedLabel(item.closeReason), "bg-success"];
  return (
    <span className="inline-flex h-7 items-center gap-2 rounded-full bg-muted/60 px-3 text-xs text-foreground">
      <span aria-hidden className={cn("size-1.5 rounded-full", tone)} />
      {label}
    </span>
  );
}

function FocusDetail({
  item,
  rpc,
  now,
  busy,
  actions,
}: {
  item: HomeItem;
  rpc: HomeRpc;
  now: number;
  busy: boolean;
  actions: ItemActions;
}) {
  const messages = useTimeline(rpc, item.id);
  const choices = useMemo(() => choicesFor(item), [item]);
  const [selected, setSelected] = useSelection(item, choices);
  const primary = primaryFor(choices, selected);
  const [rejecting, setRejecting] = useState(0);
  const [steer, setSteer] = useState("");
  const live = item.status !== "closed";
  const asked = item.excerpt ?? describe(item);
  const kind = kindOf(item);

  const sendSteer = async () => {
    const text = steer.trim();
    if (!text || busy) return;
    if (await actions.steer(item, text)) setSteer("");
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pt-10 pb-8 [scrollbar-width:thin] @3xl:px-12">
        <div className="mx-auto max-w-3xl">
          <div className="flex items-start gap-4">
            <KindChip kind={kind} className="size-10" />
            <h2 className="min-w-0 pt-0.5 text-2xl font-medium leading-tight tracking-tight text-foreground" data-testid="home-focus-title">
              {item.question}
            </h2>
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <StatusChip item={item} />
            <button
              type="button"
              onClick={() => actions.openThread(item)}
              className={cn(
                "inline-flex h-7 min-w-0 items-center gap-1.5 rounded-full border border-border px-3 text-xs text-foreground hover:bg-state-hover",
                FOCUS_RING,
              )}
            >
              <span className="truncate">{breadcrumb(item).join(" › ")}</span>
              <ArrowUpRightGlyph className="size-3 shrink-0" />
            </button>
            <span className="text-xs text-muted-foreground">
              {item.source === "card" ? "Decision card" : item.source === "detected" ? "Detected in a reply" : "Asked by the agent"}
            </span>
          </div>

          <ol className="mt-9" data-testid="home-timeline" aria-label="Timeline">
            {messages === null && <li className="mb-7 h-16 animate-pulse rounded-lg bg-muted/60" />}
            {messages?.map((message) => (
              <AgentMessage key={message.seq} message={message} />
            ))}
            <TimelineRow icon={<AskGlyph className="size-3.5" />} last={!live}>
              <p className="flex items-baseline justify-between gap-3 text-sm">
                <span>
                  <span className="font-medium text-foreground">Agent</span>{" "}
                  <span className="text-muted-foreground">
                    asked you{item.askCount && item.askCount > 1 ? ` ${item.askCount} times` : ""}
                  </span>
                </span>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {clock(item.lastAskedAt)} · {age(item.lastAskedAt, now)} ago
                </span>
              </p>
              <div className="mt-2 whitespace-pre-line rounded-xl bg-muted/50 px-4 py-3 text-sm leading-relaxed text-foreground">
                {asked ?? item.question}
              </div>
              {!live && item.answer && (
                <p className="mt-3 text-sm text-muted-foreground">
                  You answered: <span className="text-foreground">{item.answer}</span>
                </p>
              )}
              {!live && REOPENABLE.has(item.closeReason ?? "") && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void actions.reopen(item)}
                  className={cn(BUTTON, OUTLINE, "mt-3")}
                  data-testid="home-focus-reopen"
                >
                  <UndoGlyph className="size-3.5" />
                  Reopen
                </button>
              )}
            </TimelineRow>
            {live && (
              <TimelineRow icon={<UserGlyph className="size-3.5" />} last>
                <p className="text-sm font-medium text-foreground">Waiting on you</p>
                <div className="mt-3 flex flex-col gap-3">
                  <ChoiceList item={item} choices={choices} selected={selected} disabled={busy} onSelect={setSelected} />
                  {rejecting > 0 && (
                    <RejectBox item={item} busy={busy} focus={rejecting} actions={actions} onClose={() => setRejecting(0)} />
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setRejecting((value) => value + 1)}
                      className={cn(BUTTON, QUIET)}
                    >
                      <EyeOffGlyph className="size-3.5" />
                      Don't show again
                    </button>
                    <MenuButton
                      label="Snooze"
                      menuLabel="Snooze until"
                      trigger={({ open, toggle }) => (
                        <button
                          type="button"
                          disabled={busy}
                          aria-pressed={open}
                          onClick={toggle}
                          className={cn(BUTTON, OUTLINE)}
                        >
                          <AlarmGlyph className="size-3.5" />
                          Snooze
                        </button>
                      )}
                    >
                      {(close) => (
                        <SnoozeItems now={now} close={close} onPick={(until) => void actions.snooze(item, until)} />
                      )}
                    </MenuButton>
                    <span className="flex-1" />
                    {primary && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void actions.primary(item, primary)}
                        className={cn(BUTTON, PRIMARY)}
                        data-testid="home-focus-primary"
                      >
                        <span className="truncate">{primary.label}</span>
                      </button>
                    )}
                  </div>
                </div>
              </TimelineRow>
            )}
          </ol>
        </div>
      </div>
      {live && (
        <div className="shrink-0 px-6 pb-6 @3xl:px-12">
          <div className="mx-auto flex max-w-3xl items-end gap-2 rounded-xl border border-border bg-card px-3 py-2 shadow-sm focus-within:ring-1 focus-within:ring-ring">
            <MessageGlyph className="mb-2 size-4 shrink-0 text-muted-foreground" />
            <textarea
              aria-label="Steer"
              value={steer}
              rows={1}
              maxLength={STEER_MAX}
              placeholder={`Steer “${item.threadTitle ?? "the thread"}”…`}
              onChange={(event) => setSteer(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  void sendSteer();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  event.currentTarget.blur();
                }
              }}
              className="block field-sizing-content max-h-40 min-h-8 flex-1 resize-none bg-transparent py-1.5 text-sm text-foreground placeholder:text-muted-foreground/80 focus-visible:outline-none"
              data-testid="home-focus-steer"
            />
            <button
              type="button"
              aria-label="Send"
              title="Send (⌘↵)"
              disabled={busy || steer.trim() === ""}
              onClick={() => void sendSteer()}
              className={cn("grid size-8 shrink-0 place-items-center rounded-full", PRIMARY, "disabled:opacity-30", FOCUS_RING)}
            >
              <ArrowUpGlyph className="size-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function FocusView({
  item,
  lists,
  segment,
  now,
  rpc,
  busy,
  actions,
  tabLabel,
  onSegment,
  onSelect,
  onMove,
  onBack,
}: {
  item: HomeItem;
  lists: Record<Segment, HomeItem[]>;
  segment: Segment;
  now: number;
  rpc: HomeRpc;
  busy: boolean;
  actions: ItemActions;
  tabLabel: string;
  onSegment: (segment: Segment) => void;
  onSelect: (item: HomeItem) => void;
  onMove: (down: boolean) => void;
  onBack: () => void;
}) {
  /** Narrow panes show the list or the detail; wide panes show both. */
  const [showList, setShowList] = useState(false);
  const live = item.status !== "closed";
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="home-focus">
      <div className="flex h-14 shrink-0 items-center gap-2 border-b border-border px-4">
        <button type="button" onClick={onBack} className={cn(BUTTON, QUIET, "text-foreground")}>
          <ArrowLeftGlyph className="size-4" />
          Home
        </button>
        <IconButton label="Show the list" pressed={showList} onClick={() => setShowList((value) => !value)} className="@3xl:hidden">
          <ListGlyph className="size-4" />
        </IconButton>
        <span className="hidden min-w-0 truncate text-sm text-muted-foreground @xl:block">/ {item.question}</span>
        <span className="flex-1" />
        <span className="hidden text-xs text-muted-foreground @3xl:inline">j / k</span>
        <IconButton label="Previous (k)" onClick={() => onMove(false)}>
          <ChevronUpGlyph className="size-4" />
        </IconButton>
        <IconButton label="Next (j)" onClick={() => onMove(true)}>
          <ChevronDownGlyph className="size-4" />
        </IconButton>
        {live && (
          <>
            <span aria-hidden className="mx-1 h-5 w-px bg-border" />
            <button type="button" disabled={busy} onClick={() => void actions.archive(item)} className={cn(BUTTON, QUIET, "text-foreground")}>
              <ArchiveGlyph className="size-4" />
              <span className="hidden @xl:inline">Already resolved</span>
            </button>
            <button type="button" disabled={busy} onClick={() => void actions.done(item)} className={cn(BUTTON, QUIET, "text-foreground")}>
              <CheckGlyph className="size-4" />
              <span className="hidden @xl:inline">{kindOf(item) === "do" ? "Mark done" : "Done"}</span>
            </button>
          </>
        )}
      </div>
      <div className="flex min-h-0 flex-1">
        <aside
          className={cn(
            "min-h-0 w-full shrink-0 flex-col border-r border-border @3xl:flex @3xl:w-[340px]",
            showList ? "flex" : "hidden",
          )}
          data-testid="home-focus-list"
        >
          <div className="p-4 pb-2">
            <div role="tablist" aria-label="Lists" className="grid grid-cols-3 gap-1 rounded-lg bg-muted/60 p-1">
              {SEGMENTS.map((entry) => (
                <button
                  key={entry.key}
                  type="button"
                  role="tab"
                  aria-selected={segment === entry.key}
                  onClick={() => onSegment(entry.key)}
                  className={cn(
                    "inline-flex h-8 items-center justify-center gap-1.5 rounded-md px-2 text-[13px] whitespace-nowrap",
                    FOCUS_RING,
                    segment === entry.key ? "bg-background font-medium text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {entry.label}
                  <span className="text-xs tabular-nums text-muted-foreground">{lists[entry.key].length}</span>
                </button>
              ))}
            </div>
            <p className="mt-3 px-1 text-xs text-muted-foreground">{tabLabel}</p>
          </div>
          <ul className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-4 [scrollbar-width:thin]">
            {lists[segment].length === 0 && (
              <li className="px-3 py-6 text-center text-sm text-muted-foreground">Nothing here.</li>
            )}
            {lists[segment].map((entry) => (
              <FocusRow
                key={entry.id}
                item={entry}
                now={now}
                selected={entry.id === item.id}
                onSelect={() => {
                  setShowList(false);
                  onSelect(entry);
                }}
              />
            ))}
          </ul>
        </aside>
        <section className={cn("min-h-0 min-w-0 flex-1", showList && "hidden @3xl:block")} aria-label={item.question}>
          <FocusDetail key={item.id} item={item} rpc={rpc} now={now} busy={busy} actions={actions} />
        </section>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The page

function useThreads() {
  const { threads } = experimental_useSidebarThreads();
  return useMemo(() => {
    const running = new Set(threads.filter(isMoving).map((thread) => thread.id));
    return { running };
  }, [threads]);
}

const NAV_KEYS = new Set(["j", "k", "ArrowDown", "ArrowUp"]);
const ITEM_KEYS = new Set(["e", "r", "p", "o", "s"]);

function HomePage(_props: PluginNavPanelProps) {
  const { overview, error, rpc } = useHome();
  const now = useNow();
  const settings = useSettings();
  const navigate = useBbNavigate();
  const { projectId: contextProjectId } = useBbContext();
  const panel = experimental_useAppPanel();
  const name = typeof settings.values?.name === "string" ? settings.values.name : "";
  const { running } = useThreads();

  const [tab, setTab] = useState(ALL_TAB);
  const [snoozedOpen, setSnoozedOpen] = useState(false);
  /** The card that keys act on; it stays until it closes or Escape clears it. */
  const [activeId, setActiveId] = useState<string | null>(null);
  /** The one open text box on the page; `focus` counts focus requests. */
  const [box, setBox] = useState<{ id: string; mode: BoxMode; focus: number } | null>(null);
  /** The focus view's item and list, or null on Home. */
  const [focus, setFocus] = useState<{ id: string; segment: Segment } | null>(null);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [flash, setFlash] = useState<{ text: string; count: number } | null>(null);
  /** The thread whose other open items the bar offers to resolve. */
  const [offer, setOffer] = useState<{ threadId: string; title: string } | null>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const cardRefs = useRef(new Map<string, HTMLElement>());
  const registerRef = useCallback((id: string, element: HTMLElement | null) => {
    if (element) cardRefs.current.set(id, element);
    else cardRefs.current.delete(id);
  }, []);

  const allOpen = overview?.open ?? [];
  const tabs = useMemo(() => projectTabs(allOpen), [allOpen]);
  // A tab whose items all closed falls back to "All".
  const currentTab = tabs.some((entry) => entry.key === tab) ? tab : ALL_TAB;
  // Keep the fallback: a new ask in the old project must not switch the tab back.
  useEffect(() => {
    if (overview && currentTab !== tab) setTab(currentTab);
  }, [overview, currentTab, tab]);
  const tabLabel = currentTab === ALL_TAB ? "All projects" : (tabs.find((entry) => entry.key === currentTab)?.label ?? "");
  const open = useMemo(() => allOpen.filter((item) => inTab(item, currentTab)), [allOpen, currentTab]);
  const snoozed = useMemo(
    () => (overview?.snoozed ?? []).filter((item) => inTab(item, currentTab)),
    [overview?.snoozed, currentTab],
  );
  const lists = useMemo<Record<Segment, HomeItem[]>>(() => {
    const closed = (overview?.closed ?? []).filter((item) => inTab(item, currentTab));
    const { inProgress, done } = splitClosed(closed, running);
    return { needs: [...open, ...snoozed], progress: inProgress, closed: done };
  }, [overview?.closed, open, snoozed, running, currentTab]);

  const listsRef = useRef(lists);
  listsRef.current = lists;
  const focusRef = useRef(focus);
  focusRef.current = focus;
  const openRef = useRef(open);
  openRef.current = open;
  const overviewRef = useRef(overview);
  overviewRef.current = overview;

  // The offer counts the thread's open items live: it hides when none is left.
  const offerIds = useMemo(
    () => (offer ? allOpen.filter((item) => item.threadId === offer.threadId).map((item) => item.id) : []),
    [offer, allOpen],
  );
  const offerBusy = offerIds.some((id) => busyIds.has(id));
  useEffect(() => {
    if (offer && offerIds.length === 0 && !offerBusy) setOffer(null);
  }, [offer, offerIds.length, offerBusy]);
  useEffect(() => {
    if (!offer) return;
    const timer = setTimeout(() => setOffer(null), OFFER_MS);
    return () => clearTimeout(timer);
  }, [offer]);

  const focusItem = useMemo(() => {
    if (!focus) return null;
    const all = [...(overview?.open ?? []), ...(overview?.snoozed ?? []), ...(overview?.closed ?? [])];
    return all.find((item) => item.id === focus.id) ?? null;
  }, [focus, overview]);

  useEffect(() => {
    if (!flash) return;
    const timer = setTimeout(() => setFlash(null), FLASH_MS);
    return () => clearTimeout(timer);
  }, [flash]);

  const showFlash = (text: string) => setFlash((current) => ({ text, count: (current?.count ?? 0) + 1 }));

  const markRead = (item: HomeItem) => {
    if (item.readAt !== null || item.status !== "open") return;
    markReadLocally(item.id, Date.now());
    void rpc.call("home_mark_read", { id: item.id }).catch(() => undefined);
  };

  /** Make a card active: scroll to it, ring it, and mark it read. */
  const select = (item: HomeItem) => {
    cardRefs.current.get(item.id)?.scrollIntoView?.({ behavior: "smooth", block: "center" });
    setActiveId(item.id);
    markRead(item);
  };

  const openFocus = (item: HomeItem, segment: Segment = "needs") => {
    setFocus({ id: item.id, segment });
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

  /** After a resolve: offer the thread's other open items, if any. */
  const offerOthers = (item: HomeItem) => {
    const others = (overviewRef.current?.open ?? []).filter(
      (other) => other.threadId === item.threadId && other.id !== item.id,
    );
    if (others.length === 0) return;
    // A new offer object starts the hide timer again.
    setOffer({ threadId: item.threadId, title: item.threadTitle ?? "this thread" });
  };

  /** Mark every open item of the offered thread already resolved. */
  const acceptOffer = async () => {
    if (!offer || offerIds.length === 0 || offerBusy) return;
    const ids = offerIds;
    setOffer(null);
    for (const id of ids) setBusy(id, true);
    const result = { resolved: 0, failed: [] as string[] };
    try {
      // The RPC takes at most DISMISS_BATCH ids per call.
      for (let at = 0; at < ids.length; at += DISMISS_BATCH) {
        const batch = await rpc.call("home_dismiss_many", { ids: ids.slice(at, at + DISMISS_BATCH) });
        result.resolved += batch.resolved;
        result.failed.push(...batch.failed);
      }
    } catch (error) {
      experimental_showErrorToast({ error, fallbackMessage: "Could not resolve the items" });
      for (const id of ids) setBusy(id, false);
      // An earlier batch can have closed some of them.
      requestRefresh(rpc);
      return;
    }
    for (const id of ids) setBusy(id, false);
    const failed = new Set(result.failed);
    const gone = ids.filter((id) => !failed.has(id));
    const goneSet = new Set(gone);
    setActiveId((current) => (current && goneSet.has(current) ? null : current));
    setBox((current) => (current && goneSet.has(current.id) ? null : current));
    const current = focusRef.current;
    if (current && current.segment === "needs" && goneSet.has(current.id)) {
      const next = listsRef.current.needs.find((item) => !goneSet.has(item.id));
      setFocus(next ? { id: next.id, segment: "needs" } : null);
    }
    const now = Date.now();
    for (const id of gone) removeOpenItem(id, true, now);
    requestRefresh(rpc);
    if (failed.size) {
      experimental_showErrorToast({ error: null, fallbackMessage: `Could not resolve ${failed.size} of the items` });
    }
    showFlash(result.resolved === 1 ? "Resolved 1 item" : `Resolved ${result.resolved} items`);
  };

  const run = async (item: HomeItem, step: Step): Promise<boolean> => {
    // Read the neighbours now: a refresh can drop the item before the call returns.
    const nextActive = neighbourOf(openRef.current.map((candidate) => candidate.id), item.id);
    const nextFocus = neighbourOf(listsRef.current.needs.map((candidate) => candidate.id), item.id);
    setBusy(item.id, true);
    try {
      await step.call();
    } catch (error) {
      experimental_showErrorToast({ error, fallbackMessage: step.failure });
      setBusy(item.id, false);
      return false;
    }
    setBusy(item.id, false);
    if (step.effect !== "stay") {
      // The item leaves the list: the next card (or the one above) takes over.
      setActiveId((current) => (current === item.id ? nextActive : current));
      setBox((current) => (current?.id === item.id ? null : current));
      // In the focus view, move on to the next item that needs you.
      const current = focusRef.current;
      if (current?.id === item.id && current.segment === "needs") {
        setFocus(nextFocus ? { id: nextFocus, segment: "needs" } : null);
      }
      if (item.status === "snoozed") removeSnoozedItem(item.id);
      else removeOpenItem(item.id, step.effect === "close", Date.now());
    }
    requestRefresh(rpc);
    if (step.flash) showFlash(step.flash);
    if (step.offer) offerOthers(item);
    return true;
  };

  const openThread = (item: HomeItem) => {
    markRead(item);
    const seq = item.messageSeq;
    navigate.toThread(item.threadId, seq != null && seq >= 0 ? { messageSeq: seq } : undefined);
  };

  const openInPanel = (threadId: string, title: string) => {
    const accepted = panel.openTab({ tab: CHAT_TAB, params: { threadId }, title });
    if (!accepted) {
      experimental_showErrorToast({ error: null, fallbackMessage: "Could not open the chat in the side panel" });
    }
  };

  const answer = (item: HomeItem, input: AnswerInput) =>
    run(item, {
      effect: "close",
      call: () => rpc.call("home_answer", { id: item.id, ...input }),
      failure: "Could not send the answer",
    });

  const done = (item: HomeItem) =>
    kindOf(item) === "do"
      ? run(item, { effect: "close", call: () => rpc.call("home_done", { id: item.id }), failure: "Could not mark it done", offer: true })
      : run(item, { effect: "close", call: () => rpc.call("home_close", { id: item.id }), failure: "Could not close it", offer: true });

  const actions: ItemActions = {
    answer,
    primary: (item, action) => (action.type === "done" ? done(item) : answer(item, action.input)),
    done,
    archive: (item) =>
      run(item, {
        effect: "close",
        call: () => rpc.call("home_dismiss", { id: item.id }),
        failure: "Could not mark it resolved",
        offer: true,
      }),
    snooze: (item, until) =>
      run(item, {
        effect: "snooze",
        call: () => rpc.call("home_snooze", { id: item.id, until }),
        failure: "Could not snooze it",
      }),
    steer: (item, text) =>
      run(item, {
        effect: "close",
        call: () => rpc.call("home_steer", { id: item.id, text }),
        failure: "Could not send it",
        flash: `Sent to ${item.threadTitle ?? "the thread"}`,
      }),
    reject: (item, reason) =>
      run(item, {
        effect: "close",
        call: () => rpc.call("home_reject", { id: item.id, reason }),
        failure: "Could not hide it",
        flash: "Hidden; detection learns from the reason",
        offer: true,
      }),
    hand: (item) =>
      run(item, {
        effect: "close",
        call: () => rpc.call("home_hand_to_parent", { id: item.id }),
        failure: "Could not hand it to the parent thread",
        flash: "Handed to the parent thread",
      }),
    openThread,
    openSideChat: (item) => {
      markRead(item);
      openInPanel(item.threadId, item.threadTitle ?? item.question);
    },
    reopen: (item) =>
      run(item, {
        effect: "stay",
        call: () => rpc.call("home_reopen", { id: item.id }),
        failure: "Could not reopen it",
        flash: "Reopened",
      }),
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

  const openBox = (id: string, mode: BoxMode) =>
    setBox((current) => ({ id, mode, focus: (current?.focus ?? 0) + 1 }));

  const moveFocus = (down: boolean) => {
    const current = focusRef.current;
    if (!current) return;
    const list = listsRef.current[current.segment];
    if (list.length === 0) return;
    const index = list.findIndex((item) => item.id === current.id);
    const next = list[down ? Math.min(list.length - 1, index + 1) : Math.max(0, index - 1)];
    if (next) openFocus(next, current.segment);
  };

  const pickSegment = (segment: Segment) => {
    const first = listsRef.current[segment][0];
    setFocus((current) => (first ? { id: first.id, segment } : current ? { ...current, segment } : null));
    if (first) markRead(first);
  };

  const newChat = () => {
    const projectId = currentTab !== ALL_TAB && currentTab !== "none" ? currentTab : contextProjectId;
    navigate.toCompose({ ...(projectId ? { projectId } : {}), focusPrompt: true });
  };

  // The document listener reads the latest render through this ref.
  const onKeyRef = useRef<(event: KeyboardEvent) => void>(() => undefined);
  onKeyRef.current = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
    if (event.shiftKey) {
      // Shift+E accepts the resolve-the-others offer.
      if (event.key !== "E" || !offer || event.repeat) return;
      const pane = paneRef.current;
      if (!pane || isEditable(event.target) || !ownsKey(pane, event.target)) return;
      if (pane.querySelector('[role="menu"]')) return;
      event.preventDefault();
      void acceptOffer();
      return;
    }
    const key = event.key;
    if (!NAV_KEYS.has(key) && !ITEM_KEYS.has(key) && key !== "Escape" && key !== "Enter") return;
    const pane = paneRef.current;
    if (!pane || isEditable(event.target) || !ownsKey(pane, event.target)) return;
    // An open menu owns the keys until it closes.
    if (pane.querySelector('[role="menu"]')) return;
    const local = isLocalKey(pane, event.target);

    if (key === "Escape" && offer && local) {
      event.preventDefault();
      setOffer(null);
      return;
    }

    if (focusItem) {
      if (NAV_KEYS.has(key)) {
        if (key.startsWith("Arrow") && !local) return;
        event.preventDefault();
        moveFocus(key === "j" || key === "ArrowDown");
      } else if (key === "Escape") {
        if (!local) return;
        event.preventDefault();
        setFocus(null);
      } else if (ITEM_KEYS.has(key) && !event.repeat) {
        event.preventDefault();
        if (busyIds.has(focusItem.id)) return;
        if (key === "e" && focusItem.status !== "closed") void actions.archive(focusItem);
        else if (key === "s" && focusItem.status === "open") void actions.snooze(focusItem, tomorrowMorning(Date.now()));
        else if (key === "p") actions.openSideChat(focusItem);
        else if (key === "o") openThread(focusItem);
        else if (key === "r") pane.querySelector<HTMLTextAreaElement>('[data-testid="home-focus-steer"]')?.focus();
      }
      return;
    }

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
    if (key === "Enter") {
      if (!active || !local || isControl(event.target)) return;
      event.preventDefault();
      openFocus(active);
      return;
    }
    if (!active || event.repeat) return;
    event.preventDefault();
    if (busyIds.has(active.id)) return;
    if (key === "e") {
      void actions.archive(active);
    } else if (key === "s") {
      void actions.snooze(active, tomorrowMorning(Date.now()));
    } else if (key === "r") {
      cardRefs.current.get(active.id)?.scrollIntoView?.({ behavior: "smooth", block: "center" });
      openBox(active.id, "steer");
    } else if (key === "p") {
      actions.openSideChat(active);
    } else if (key === "o") {
      openThread(active);
    }
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => onKeyRef.current(event);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const summary = summarize({ open: allOpen, runningCount: running.size });

  return (
    <div
      ref={paneRef}
      className="@container relative h-full"
      data-testid="home-page"
      data-home-pane=""
      onPointerDownCapture={markActivePane}
      onFocusCapture={markActivePane}
    >
      {focusItem && focus ? (
        <FocusView
          item={focusItem}
          lists={lists}
          segment={focus.segment}
          now={now}
          rpc={rpc}
          busy={busyIds.has(focusItem.id)}
          actions={actions}
          tabLabel={tabLabel}
          onSegment={pickSegment}
          onSelect={(item) => openFocus(item, focus.segment)}
          onMove={moveFocus}
          onBack={() => setFocus(null)}
        />
      ) : (
        <div className="h-full overflow-y-auto [scrollbar-width:thin]">
          <div className="mx-auto w-full max-w-[720px] px-5 pt-10 pb-24 @xl:px-8 @3xl:pt-16">
            <h1 className="text-3xl font-medium leading-[1.08] tracking-tight text-foreground @xl:text-[44px]">
              <span className="block">{greetingFor(new Date(now).getHours())}</span>
              <span className="block text-muted-foreground">{name.trim() || dayLine(now)}</span>
            </h1>
            <div className="mt-6 flex items-end justify-between gap-4">
              {overview ? (
                <div className="min-w-0" data-testid="home-headline">
                  <p className="text-base text-foreground @xl:text-lg">{summary.title}</p>
                  {summary.detail && <p className="mt-0.5 text-sm text-muted-foreground">{summary.detail}</p>}
                </div>
              ) : (
                <div className="h-12 w-2/3 animate-pulse rounded-lg bg-muted/60" />
              )}
              <button
                type="button"
                onClick={newChat}
                aria-label="New chat"
                className={cn(BUTTON, OUTLINE, "w-8 px-0 @xl:w-auto @xl:px-3")}
                data-testid="home-new-chat"
              >
                <PenGlyph className="size-4" />
                <span className="hidden @xl:inline">New chat</span>
              </button>
            </div>
            {error && (
              <p className="mt-6 text-sm text-destructive" role="alert">
                Could not load Home: {error}
              </p>
            )}
            {overview && (allOpen.length > 0 || overview.snoozed.length > 0) && (
              <div className="mt-8 space-y-4">
                <Tabs
                  tabs={tabs}
                  current={currentTab}
                  snoozedCount={snoozed.length}
                  snoozedOpen={snoozedOpen}
                  onPick={(key) => {
                    setTab(key);
                    setActiveId(null);
                  }}
                  onToggleSnoozed={() => setSnoozedOpen((value) => !value)}
                />
                {snoozedOpen && (
                  <SnoozedList
                    items={snoozed}
                    now={now}
                    busyIds={busyIds}
                    onWake={(item) => void wake(item)}
                    onOpen={(item) => openFocus(item)}
                  />
                )}
              </div>
            )}
            <div className="mt-6 flex flex-col gap-4 @xl:gap-5" aria-label="Open items">
              {!overview ? (
                <CardSkeletons />
              ) : open.length === 0 ? (
                <EmptyState closedToday={closedTodayCount(overview.closed, now)} working={running.size} />
              ) : (
                open.map((item) => (
                  <ItemCard
                    key={item.id}
                    item={item}
                    now={now}
                    active={activeId === item.id}
                    busy={busyIds.has(item.id)}
                    box={box?.id === item.id ? box : null}
                    actions={actions}
                    onActivate={() => setActiveId(item.id)}
                    onFocusView={() => openFocus(item)}
                    onToggleBox={(mode) =>
                      box?.id === item.id && box.mode === mode ? setBox(null) : openBox(item.id, mode)
                    }
                    onCloseBox={() => setBox(null)}
                    registerRef={registerRef}
                  />
                ))
              )}
            </div>
          </div>
        </div>
      )}
      <Flash text={flash?.text ?? null} count={flash?.count ?? 0} />
      {offer && offerIds.length > 0 && (
        <OfferBar
          count={offerIds.length}
          title={offer.title}
          busy={offerBusy}
          onAccept={() => void acceptOffer()}
          onClose={() => setOffer(null)}
        />
      )}
    </div>
  );
}

/** The thread id a "Chat" tab was opened with, or null. Params are untrusted. */
function threadIdOf(params: unknown): string | null {
  if (typeof params !== "object" || params === null || Array.isArray(params)) return null;
  const threadId = (params as { threadId?: unknown }).threadId;
  return typeof threadId === "string" && threadId.length > 0 && threadId.length <= 64 ? threadId : null;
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
        Pick "Open chat beside" on a Home card, or press p, to show its chat here.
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
