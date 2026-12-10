// bb-plugin-home — the frontend bundle.
//
// One "Home" destination in the navigation rail. The page has two columns
// that collapse to one on a narrow pane:
//   - left: a greeting, a short summary, a checklist of open items (and the
//     ones closed today, struck through), and the threads that are moving;
//   - right: one actionable card per open Inbox item.
// A new-thread composer floats at the bottom of the page.
//
// The page talks to server.ts only (which proxies the Inbox plugin), and
// imports the contract's types only.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  definePluginApp,
  experimental_NewThreadComposer as NewThreadComposer,
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  experimental_showErrorToast,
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
import type { HomeItem } from "./contract";
import {
  DATE_LOCALE,
  KIND_LABELS,
  actionsFor,
  breadcrumb,
  dayLine,
  describe,
  elapsed,
  greetingFor,
  isMoving,
  kindOf,
  snoozeChoices,
  summarize,
  type AnswerInput,
  type CardAction,
  type KnownKind,
} from "./lib/home";
import {
  markReadLocally,
  removeOpenItem,
  requestRefresh,
  useHome,
  useNow,
  type HomeRpc,
} from "./hooks/use-home";
import {
  ApproveGlyph,
  ArrowUpRightGlyph,
  BellGlyph,
  CheckGlyph,
  ChevronDownGlyph,
  ChevronRightGlyph,
  CircleCheckGlyph,
  HandGlyph,
  SplitGlyph,
  UnpluggedGlyph,
  XGlyph,
} from "./components/ui/glyphs";
import { cn } from "./lib/utils";

const PANEL_ID = "home";
const PANEL_PATH = "home";
/** Open items the checklist shows before "Show all". */
const CHECKLIST_LIMIT = 7;
/** Moving threads shown before "+N more". */
const MOVING_LIMIT = 6;
const HIGHLIGHT_MS = 1_800;
/**
 * One page column. From @5xl up it is its own scroll area, with the composer
 * clearance at the bottom. The small side padding (cancelled by the negative
 * margin) keeps focus rings and hover borders inside the scroll clip.
 */
const COLUMN =
  "min-w-0 @5xl:-mx-3 @5xl:h-full @5xl:min-h-0 @5xl:overflow-y-auto @5xl:overscroll-contain @5xl:px-3 @5xl:pb-64 @5xl:pt-24 [scrollbar-width:thin]";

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

function Checklist({
  open,
  recentlyClosed,
  activeId,
  onSelect,
}: {
  open: readonly HomeItem[];
  recentlyClosed: readonly HomeItem[];
  activeId: string | null;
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
}: {
  threads: readonly PluginSidebarThread[];
  projectNames: ReadonlyMap<string, string>;
  now: number;
  status: "error" | "loading" | "ready";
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
              <li key={thread.id}>
                <button
                  type="button"
                  onClick={() => navigate.toThread(thread.id)}
                  data-testid="home-moving-thread"
                  title={thread.indicatorLabel ?? "Running"}
                  className="group flex w-full min-w-0 items-center gap-3 rounded-lg px-2 py-1.5 text-left transition-colors duration-150 hover:bg-state-hover hover:duration-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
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
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {elapsed(since, now)}
                  </span>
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

function ItemCard({
  item,
  rpc,
  now,
  highlighted,
  registerRef,
}: {
  item: HomeItem;
  rpc: HomeRpc;
  now: number;
  highlighted: boolean;
  registerRef: (id: string, element: HTMLElement | null) => void;
}) {
  const navigate = useBbNavigate();
  const [busy, setBusy] = useState(false);
  const kind = kindOf(item);
  const crumbs = breadcrumb(item);
  const description = describe(item);
  const actions = actionsFor(item);
  const unread = item.readAt === null;

  const run = async (closes: boolean, call: () => Promise<unknown>, failure: string) => {
    setBusy(true);
    try {
      await call();
      removeOpenItem(item.id, closes, Date.now());
      requestRefresh(rpc);
    } catch (error) {
      experimental_showErrorToast({ error, fallbackMessage: failure });
      setBusy(false);
    }
  };

  const answer = (input: AnswerInput) =>
    run(true, () => rpc.call("home_answer", { id: item.id, ...input }), "Could not send the answer");

  const act = (action: CardAction) =>
    action.type === "done"
      ? run(true, () => rpc.call("home_done", { id: item.id }), "Could not mark it done")
      : answer(action.input);

  const openChat = () => {
    if (unread) {
      markReadLocally(item.id, Date.now());
      void rpc.call("home_mark_read", { id: item.id }).catch(() => undefined);
    }
    const seq = item.messageSeq;
    navigate.toThread(item.threadId, seq != null && seq >= 0 ? { messageSeq: seq } : undefined);
  };

  return (
    <article
      ref={(element) => registerRef(item.id, element)}
      data-testid="home-card"
      data-item-id={item.id}
      data-highlighted={highlighted ? "true" : undefined}
      aria-busy={busy}
      aria-label={item.question}
      className={cn(
        "scroll-mt-6 overflow-hidden rounded-xl border bg-card text-card-foreground transition-[border-color,box-shadow] duration-200",
        highlighted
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
        {unread && (
          <UnreadDot />
        )}
        <div className="-my-1 flex shrink-0 items-center">
          <SnoozeMenu
            now={now}
            disabled={busy}
            onPick={(until) =>
              void run(false, () => rpc.call("home_snooze", { id: item.id, until }), "Could not snooze it")
            }
          />
          {kind === "do" && (
            <IconButton
              label="Mark done"
              disabled={busy}
              onClick={() =>
                void run(true, () => rpc.call("home_done", { id: item.id }), "Could not mark it done")
              }
            >
              <CheckGlyph className="size-4" />
            </IconButton>
          )}
          <IconButton
            label="Dismiss"
            disabled={busy}
            onClick={() =>
              void run(true, () => rpc.call("home_dismiss", { id: item.id }), "Could not dismiss it")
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
        <div className="flex flex-wrap gap-2 pt-1">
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
          <Pill onClick={openChat} disabled={busy}>
            Open chat
            <ArrowUpRightGlyph className="ml-0.5 inline size-3.5 text-muted-foreground" />
          </Pill>
        </div>
      </div>
    </article>
  );
}

function EmptyCards({ inboxAvailable, notice }: { inboxAvailable: boolean; notice: string | null }) {
  if (!inboxAvailable) {
    return (
      <div
        className="rounded-xl border border-dashed border-border px-6 py-10 text-center"
        data-testid="home-inbox-unavailable"
      >
        <UnpluggedGlyph className="mx-auto size-6 text-muted-foreground" />
        <p className="mt-3 text-[15px] font-medium text-foreground">Inbox not connected</p>
        <p className="mx-auto mt-1 max-w-sm text-sm leading-relaxed text-muted-foreground">
          {notice ?? "Home reads its cards from the Inbox plugin."}
        </p>
      </div>
    );
  }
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

function HomePage(_props: PluginNavPanelProps) {
  const { overview, error, rpc } = useHome();
  const now = useNow();
  const settings = useSettings();
  const name = typeof settings.values?.name === "string" ? settings.values.name : "";
  const { status: threadStatus, moving, projectNames } = useMovingThreads();

  const [highlightId, setHighlightId] = useState<string | null>(null);
  const cardRefs = useRef(new Map<string, HTMLElement>());
  const registerRef = useCallback((id: string, element: HTMLElement | null) => {
    if (element) cardRefs.current.set(id, element);
    else cardRefs.current.delete(id);
  }, []);

  useEffect(() => {
    if (!highlightId) return;
    const timer = setTimeout(() => setHighlightId(null), HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, [highlightId]);

  const select = (item: HomeItem) => {
    const card = cardRefs.current.get(item.id);
    card?.scrollIntoView?.({ behavior: "smooth", block: "center" });
    setHighlightId(item.id);
    if (item.readAt === null) {
      markReadLocally(item.id, Date.now());
      void rpc.call("home_mark_read", { id: item.id }).catch(() => undefined);
    }
  };

  const inboxAvailable = overview?.inboxAvailable ?? true;
  const open = overview?.open ?? [];
  const summary = summarize({
    inboxAvailable: overview ? overview.inboxAvailable : true,
    open,
    snoozedCount: overview?.snoozedCount ?? 0,
    runningCount: moving.length,
  });

  return (
    <div className="@container relative h-full" data-testid="home-page">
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
                activeId={highlightId}
                onSelect={select}
              />
            )}
            <MovingList
              threads={moving}
              projectNames={projectNames}
              now={now}
              status={threadStatus}
            />
          </div>
          <div
            className={cn(COLUMN, "space-y-6")}
            aria-label="Open items"
            data-testid="home-right-column"
          >
            {!overview ? (
              <CardSkeletons />
            ) : open.length === 0 ? (
              <EmptyCards inboxAvailable={inboxAvailable} notice={overview.notice} />
            ) : (
              open.map((item) => (
                <ItemCard
                  key={item.id}
                  item={item}
                  rpc={rpc}
                  now={now}
                  highlighted={highlightId === item.id}
                  registerRef={registerRef}
                />
              ))
            )}
            {overview && overview.skippedCount > 0 && (
              <p className="text-xs text-muted-foreground">
                {overview.skippedCount} Inbox{" "}
                {overview.skippedCount === 1 ? "item has" : "items have"} a shape Home cannot show.
                Open the Inbox to see {overview.skippedCount === 1 ? "it" : "them"}.
              </p>
            )}
          </div>
        </div>
      </div>
      <ComposerDock />
    </div>
  );
}

/** The rail badge: open items; the warning tone while one is unread. */
export function useHomeBadge(): ExperimentalBadge | null {
  const { overview } = useHome();
  if (!overview || !overview.inboxAvailable || overview.open.length === 0) return null;
  const count = overview.open.length;
  return {
    count,
    tone: overview.unreadCount > 0 ? "warning" : "neutral",
    label: `${count} open ${count === 1 ? "item" : "items"} on Home`,
  };
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: PANEL_ID,
    title: "Home",
    icon: "Home",
    path: PANEL_PATH,
    component: HomePage,
    experimental_useBadge: useHomeBadge,
  });
});
