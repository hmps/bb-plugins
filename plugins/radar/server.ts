// bb-plugin-inbox backend.
//
// The inbox holds the items that wait on the user. Three sources feed it:
//   - "card":     pending cards of the builtin decisions plugin, mirrored
//                 one item per card and kept in sync both ways.
//   - "tool":     the `inbox_ask` agent tool and `bb inbox ask`.
//   - "detected": a two-pass model check of each top-level thread's final
//                 reply (only with an OpenAI API key; see detection.ts).
//
// Answers go back to the source thread: a card through
// `threads.interactions.respond`, everything else as a thread message. Each
// new item pings once through the push-notifications plugin's RPC; the SDK
// has no push API of its own.
import {
  PluginCliError,
  cliCommand,
  defineCli,
  experimental_BbHttpError,
  experimental_PluginRpcRefusal,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { join } from "node:path";
import { TIMELINE_LIMIT, type TimelineMessage } from "./home/contract";
import { buildOverview } from "./home/overview";
import { z } from "zod";
import {
  LEGACY_INBOX_ID,
  importLegacySettings,
  importLegacyStore,
  readLegacySettings,
  readStoredSettingKeys,
} from "./legacy-import";
import { OPEN_INBOX } from "./navigation";
import {
  buildCardResponse,
  cardFields,
  describeCardResponse,
  isDecisionCard,
  parseCard,
  type InteractionLike,
} from "./cards";
import {
  DEFAULT_DETECTION_MODEL,
  ITEMS_CHANGED,
  LIMITS,
  LEGACY_PLUGIN_ID,
  PLUGIN_ID,
  PROMPT_EXAMPLES,
  PUSH_METHOD,
  PUSH_PLUGIN_ID,
  TOOL_NAME,
  INBOX_ELIGIBILITY_RULES,
  askInputSchema,
  itemKindSchema,
  rpcContract,
  type AnswerCheckInput,
  type AnswerCheckResult,
  type AnswerImage,
  type AskInput,
  type CardAnswer,
  type CliItem,
  type DetectionResult,
  type DetectionStatus,
  type Detector,
  type DetectorOptions,
  type Item,
  type ItemKind,
  type ItemsChanged,
  type RejectedExample,
} from "./contract";
import { createDetector as defaultCreateDetector } from "./detection";
import { LOG_ACTIONS, clip, createStore, type LogAction, type NewItem, type ThreadSnapshot } from "./store";

export { rpcContract };

const DAY_MS = 24 * 60 * 60 * 1000;
const DISCOVERY_WINDOW_MS = 7 * DAY_MS;
const DISCOVERY_MAX_THREADS = 200;
const DISCOVERY_PAGE = 100;
const NO_KEY_REASON = "no OpenAI API key set";
const NUDGE_DATE_KEY = "nudge-date";
const ANSWER_EVENT_PAGE = 100;
/** The wait before a failed answer check runs again (once). */
const ANSWER_RETRY_MS = 60_000;
/** The end of the agent message an answer check reads with the user message. */
const PREVIOUS_REPLY_MAX = 3_000;
/** Closed items home_overview reads to find the few closed in the last day. */
const HOME_CLOSED_SCAN = 100;
const HOME_OK = { ok: true as const };
/** The longest agent message the focus view timeline shows. */
const TIMELINE_TEXT_MAX = 2_000;
/** Events per read when finding an ask's message; the server allows 100. */
const MESSAGE_EVENT_PAGE = 100;
/** Pages read back at most when finding an ask's message. */
const MESSAGE_EVENT_PAGES = 5;

const KIND_LABEL: Record<ItemKind, string> = {
  decide: "Decide",
  approve: "Approve",
  do: "To do",
};

export const TOOL_DESCRIPTION =
  "Put a question, approval, or task that needs the user's action in their inbox. " + INBOX_ELIGIBILITY_RULES +
  " Write for someone who has not read the thread. Name the real things. Avoid references like \"option 1\", \"the fix above\", or \"it\". Give each option as its full text. Pass a stable key for the action and target. Reuse the key across threads and rewordings in the same project. Read the result: an open match gives its existing item id and source thread, and an answered match gives the saved answer. Use that result and do not ask the user again.";

export const INSTRUCTIONS = `Every ask to the user goes through a decision card (\`request_decisions\`) or \`${TOOL_NAME}\`. The user works from an inbox, not from each thread.
- Use \`${TOOL_NAME}\` for approvals (kind "approve"), things the user must do themselves (kind "do"), and decisions that do not fit a card (kind "decide").
- ${INBOX_ELIGIBILITY_RULES}
- Write the question and \`context\` for someone who has not read the thread. Resolve every reference ("option 1", "the fix above", "it") to what it means. The context says what is asked, what each option does, and what happens on yes.
- Give each option as its full text, not a number or a reference. Give a \`recommendation\` when you have one.
- Pass a stable \`key\` based on the action and target, such as deploy-user:server-1. Reuse it for that question across threads and rewordings in the project.
- Read the result. If it contains a saved answer, use it. If the item is open, continue with other work or end your turn. The inbox sends the answer to the source thread named in the result.
- Do not repeat the question in chat or in a new item.`;

const pushOutputSchema = z.object({ ok: z.boolean() }).passthrough();

/** Radar's setting keys and types, for the settings import. */
const SETTING_TYPES = {
  openaiApiKey: "string",
  detectionModel: "string",
  askThreshold: "number",
  resolveThreshold: "number",
  answerThreshold: "number",
  pings: "boolean",
  feedbackThreadId: "string",
  nudgeHour: "number",
  name: "string",
} as const;
const SECRET_SETTING_KEYS = ["openaiApiKey"] as const;

export interface InboxDeps {
  createDetector?: (options: DetectorOptions) => Detector;
  now?: () => number;
  /** bb's data directory, where the Inbox and Home data to import live. Default: the server's. */
  legacyDataDir?: string | null;
  /** The wait before a failed answer check runs again, once. Default ANSWER_RETRY_MS. */
  answerRetryMs?: number;
}

type ThreadLike = {
  id: string;
  projectId: string | null;
  title: string | null;
  titleFallback?: string | null;
  parentThreadId: string | null;
  archivedAt?: number | null;
};

/** Item → the stable CLI JSON shape (cliItemSchema). */
export function toCliItem(item: Item): CliItem {
  return {
    id: item.id,
    threadId: item.threadId,
    projectId: item.projectId,
    kind: item.kind,
    question: item.question,
    recommendation: item.recommendation,
    source: item.source,
    status: item.status === "snoozed" ? "snoozed" : "open",
    ref: item.ref,
    createdAt: new Date(item.createdAt).toISOString(),
    lastAskedAt: new Date(item.lastAskedAt).toISOString(),
    askCount: item.askCount,
  };
}

/** "45m", "5h", "3d". */
export function formatAge(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** The part of a thread event that {@link pickMessageSeq} reads. */
export interface MessageEventRow {
  seq: number;
  type: string;
  createdAt: number;
  data: unknown;
}

/** A sub-agent's event (with a parent tool call) is not in the timeline. */
function isSubAgent(row: MessageEventRow): boolean {
  return Boolean((row.data as { parentToolCallId?: string } | null)?.parentToolCallId);
}

function isAgentMessage(row: MessageEventRow): boolean {
  if (row.type !== "item/completed" || isSubAgent(row)) return false;
  return (row.data as { item?: { type?: string } } | null)?.item?.type === "agentMessage";
}

function isTurnStart(row: MessageEventRow): boolean {
  return row.type === "turn/started" && !isSubAgent(row);
}

/**
 * Picks the message link sequence for an ask made at `at`, from thread events
 * newest first: the agent's last message in the ask's turn. bb shows that
 * message, with the turn's work (the card or tool call too) folded above it.
 * bb cannot reveal an earlier message of the turn: it is inside the folded
 * work, and a link to it shows "Message not found". Null when the turn has no
 * agent message, or the rows do not reach back to the ask. An agent message's
 * link sequence is the sequence of its `item/completed` event.
 */
export function pickMessageSeq(rows: readonly MessageEventRow[], at: number): number | null {
  let last: number | null = null;
  for (const row of rows) {
    if (row.createdAt >= at) {
      // A turn that starts after the ask is a later turn: its messages do not count.
      if (isTurnStart(row)) last = null;
      else if (isAgentMessage(row)) last ??= row.seq;
      continue;
    }
    if (last !== null) return last;
    if (isAgentMessage(row)) return row.seq;
    if (isTurnStart(row)) return null;
  }
  // The rows end before the ask's turn starts. With no row older than the ask,
  // `last` may be in a later turn whose start is not in the rows.
  return rows.some((row) => row.createdAt < at) ? last : null;
}

function localDate(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  // A bare "fetch failed" hides the real reason in `cause`.
  const cause = error.cause instanceof Error ? `: ${error.cause.message}` : "";
  return error.message + cause;
}

function refuse(code: "not_found" | "conflict" | "invalid", message: string): never {
  throw new experimental_PluginRpcRefusal({ code, message });
}

/** The resolution detail of a settled plugin interaction, when it has one. */
function resolutionDetail(interaction: unknown): string | null {
  const resolution = (interaction as InteractionLike).resolution;
  const detail = resolution?.description?.detail;
  return typeof detail === "string" && detail.trim() !== "" ? detail.trim() : null;
}

export function answerMessage(item: Item, answer: string): string {
  const ref = item.ref ? ` (ref: ${item.ref})` : "";
  const head = `[Inbox] Answer to ${item.id}${ref}: ${item.question}`;
  return answer ? `${head}\n\n${answer}` : head;
}

/** The second message of a card answer that had pasted images. */
export function cardImagesMessage(item: Item): string {
  return `[Inbox] Images for the answer to ${item.id}: ${item.question}`;
}

/** How a reply's images show in the stored answer, after its text. */
export function withImagesNote(answer: string, images: readonly AnswerImage[]): string {
  if (images.length === 0) return answer;
  const note = `(${images.length === 1 ? "1 image" : `${images.length} images`}: ${images.map((image) => image.name).join(", ")})`;
  return answer ? `${answer}\n\n${note}` : note;
}

export function doneMessage(item: Item, note: string | undefined): string {
  return note ? `[Inbox] Done: ${item.question}\n\n${note}` : `[Inbox] Done: ${item.question}`;
}

/** To the source thread of a rejected card or tool item. */
export function rejectMessage(item: Item, reason: string): string {
  return `[Inbox] The user rejected ${item.id} as not an inbox item: ${item.question}\n\nReason: ${reason}\n\nDo not wait for an answer and do not ask again. Continue with your best judgement, and do not send items like this to the inbox.`;
}

/** To the feedback thread, so the inbox rules can improve. */
export function feedbackMessage(item: Item, example: RejectedExample): string {
  const lines = [
    `[Inbox] The user rejected an inbox item. Stored as labeled example ${example.id}; detection and agent guidance now use it.`,
    "",
    `Source: ${item.source} (${item.kind}) in @thread:${item.threadId}`,
    `Question: ${example.question}`,
    `Reason: ${example.reason}`,
  ];
  if (example.excerpt) lines.push(`Excerpt: ${example.excerpt}`);
  lines.push(
    "",
    "If one example is not enough, change the inbox rules (plugins/inbox in hmps/bb-plugins).",
    `List the examples with \`bb inbox examples list\`. Remove a wrong one with \`bb inbox examples delete ${example.id}\`.`,
  );
  return lines.join("\n");
}

/** One line per example, for agent guidance. Empty when there are none. */
export function examplesGuidance(examples: readonly RejectedExample[]): string {
  if (examples.length === 0) return "";
  const lines = examples.map(
    (example) => `- ${example.kind} (${example.source}): "${clip(example.question, 160)}". Reason: ${clip(example.reason, 240)}`,
  );
  return `The user rejected these inbox items. Do not send items like them:\n${lines.join("\n")}`;
}

/** To the source thread, from the Steer box on Home. The item closes as answered. */
export function steerMessage(item: Item, text: string): string {
  const ref = item.ref ? ` (ref: ${item.ref})` : "";
  return `[Inbox] Steer on ${item.id}${ref}: ${item.question}\n\n${text}`;
}

export function handMessage(item: Item, note: string | undefined): string {
  const lines = [
    `[Inbox] The user handed ${item.id} to you from @thread:${item.threadId}. Handle it for them.`,
    "",
    `Kind: ${item.kind}`,
    `Question: ${item.question}`,
  ];
  if (item.ref) lines.push(`Ref: ${item.ref}`);
  if (item.options && item.options.length > 0) {
    lines.push("Options:", ...item.options.map((option) => `- ${option}`));
  }
  if (item.recommendation) lines.push(`Recommendation: ${item.recommendation}`);
  // A reopened card item keeps a detached copy of its card: not pending.
  if (item.source === "card" && item.card) {
    lines.push(
      `Card: ${item.card.interactionId} is still pending in that thread. Answer it with \`bb thread interactions respond ${item.card.interactionId} ${item.threadId} --value '{"answers":[...]}'\`.`,
    );
  }
  if (note) lines.push("", `Note from the user: ${note}`);
  if (item.context) lines.push("", "Context:", item.context);
  return lines.join("\n");
}

export function createInboxPlugin(deps: InboxDeps = {}) {
  const createDetector = deps.createDetector ?? defaultCreateDetector;
  const now = deps.now ?? Date.now;
  const answerRetryMs = deps.answerRetryMs ?? ANSWER_RETRY_MS;

  return async function plugin(bb: BbPluginApi) {
    const settings = bb.settings.define({
      openaiApiKey: {
        type: "string",
        label: "OpenAI API key",
        description:
          "Checks agents' final replies and user messages that may answer open items. Detection is off without it.",
        secret: true,
      },
      detectionModel: {
        type: "string",
        label: "Detection model",
        description: "OpenAI model for ask detection and answer checks.",
        default: DEFAULT_DETECTION_MODEL,
      },
      askThreshold: {
        type: "number",
        label: "Ask threshold",
        description:
          "Pass 2 (extract the ask) runs only when pass 1 scores the reply at or above this (0-1).",
        experimental_schema: z.number().min(0).max(1),
        default: 0.6,
      },
      resolveThreshold: {
        type: "number",
        label: "Resolve threshold",
        description: "An open item closes as resolved when its score is at or above this (0-1).",
        experimental_schema: z.number().min(0).max(1),
        default: 0.8,
      },
      answerThreshold: {
        type: "number",
        label: "Answer threshold",
        description: "An item closes as answered in thread when its score is at or above this (0-1).",
        experimental_schema: z.number().min(0).max(1),
        default: 0.7,
      },
      pings: {
        type: "boolean",
        label: "Pings",
        description: "Push one notification per new item, and one daily nudge while items are open.",
        default: true,
      },
      feedbackThreadId: {
        type: "string",
        label: "Feedback thread",
        description:
          "Thread id (thr_…) that gets each rejected item and its reason, to improve the inbox rules. Empty: no message.",
        default: "",
      },
      nudgeHour: {
        type: "number",
        label: "Nudge hour",
        description: "Hour of the daily nudge (0-23, server local time).",
        experimental_schema: z.number().int().min(0).max(23),
        default: 9,
      },
      name: {
        type: "string",
        label: "Your name",
        description: "Shown under the Home greeting. Leave empty to show the date.",
        default: "",
      },
    });

    const database = bb.storage.database();
    const store = createStore(database, now, () => publish());

    // Import the Inbox and Home data once, before any read is registered.
    // A failure leaves the old data as it is and tries again on the next load.
    const legacyDataDir =
      deps.legacyDataDir === undefined ? bb.server.experimental_dataDir : deps.legacyDataDir;
    if (legacyDataDir) {
      try {
        const result = importLegacyStore(
          database,
          join(legacyDataDir, "plugins", LEGACY_INBOX_ID, "data.db"),
          now(),
        );
        if (result.status === "imported") {
          bb.log.info(`imported the Inbox store: ${JSON.stringify(result.copied)} of ${JSON.stringify(result.legacy)}`);
        }
      } catch (error) {
        bb.log.error(`Inbox store import failed; the next load tries again: ${errorMessage(error)}`);
      }
      try {
        const result = await importLegacySettings(
          {
            keys: SETTING_TYPES,
            stored: () => readStoredSettingKeys(legacyDataDir, PLUGIN_ID, SECRET_SETTING_KEYS),
            set: (values) => settings.experimental_set(values as never),
            kv: bb.storage.kv,
          },
          () => readLegacySettings(legacyDataDir, SECRET_SETTING_KEYS),
          now(),
        );
        if (result.status === "imported") {
          bb.log.info(`imported settings ${result.settings.join(", ") || "(none)"} and kv ${result.kv.join(", ") || "(none)"}`);
        }
      } catch (error) {
        bb.log.error(`settings import failed; the next load tries again: ${errorMessage(error)}`);
      }
    }
    const lifetime = new AbortController();
    bb.onDispose(() => lifetime.abort());

    // -----------------------------------------------------------------------
    // Detection state. The detector is built lazily and rebuilt after a
    // settings change. The key is never logged or returned.

    let detectorCache: { detector: Detector | null; status: DetectionStatus } | null = null;
    settings.onChange(() => {
      detectorCache = null;
    });

    async function detection(): Promise<{ detector: Detector | null; status: DetectionStatus }> {
      const values = await settings.get();
      const apiKey = typeof values.openaiApiKey === "string" ? values.openaiApiKey.trim() : "";
      const model = values.detectionModel.trim() || DEFAULT_DETECTION_MODEL;
      if (apiKey === "") {
        return { detector: null, status: { enabled: false, reason: NO_KEY_REASON, model } };
      }
      if (detectorCache) return detectorCache;
      try {
        const detector = createDetector({
          apiKey,
          model,
          askThreshold: values.askThreshold,
          resolveThreshold: values.resolveThreshold,
          answerThreshold: values.answerThreshold,
        });
        detectorCache = { detector, status: { enabled: true, reason: null, model } };
      } catch (error) {
        bb.log.warn(
          `detection: the detector failed to start: ${errorMessage(error).split(apiKey).join("***")}`,
        );
        detectorCache = {
          detector: null,
          status: { enabled: false, reason: "the detector failed to start", model },
        };
      }
      return detectorCache;
    }

    {
      const initial = await settings.get();
      if (typeof initial.openaiApiKey !== "string" || initial.openaiApiKey.trim() === "") {
        bb.log.info(`inbox loaded; detection is off: ${NO_KEY_REASON}`);
      } else {
        bb.log.info("inbox loaded; detection is on");
      }
    }

    // -----------------------------------------------------------------------
    // Shared helpers

    function publish(): void {
      const { openCount, unreadCount } = store.counts();
      const payload: ItemsChanged = { openCount, unreadCount };
      bb.realtime.publish(ITEMS_CHANGED, payload);
    }

    const projectNames = new Map<string, string | null>();
    async function projectName(projectId: string | null): Promise<string | null> {
      if (projectId === null) return null;
      if (projectNames.has(projectId)) return projectNames.get(projectId) ?? null;
      let name: string | null = null;
      try {
        const project = await bb.sdk.projects.get({ projectId });
        name = project.name ?? null;
      } catch {
        name = null;
      }
      projectNames.set(projectId, name);
      return name;
    }

    async function snapshotOf(thread: ThreadLike): Promise<ThreadSnapshot> {
      return {
        threadId: thread.id,
        projectId: thread.projectId,
        threadTitle: thread.title ?? thread.titleFallback ?? null,
        projectName: await projectName(thread.projectId),
        parentThreadId: thread.parentThreadId,
      };
    }

    /** Reads the thread; on failure returns a snapshot with only the id. */
    async function snapshotFor(threadId: string): Promise<ThreadSnapshot> {
      try {
        return await snapshotOf(await bb.sdk.threads.get({ threadId }));
      } catch {
        return {
          threadId,
          projectId: null,
          threadTitle: null,
          projectName: null,
          parentThreadId: null,
        };
      }
    }

    async function ping(title: string, body: string, threadId?: string): Promise<void> {
      const values = await settings.get();
      if (!values.pings) return;
      try {
        await bb.sdk.plugins.callRpc({
          pluginId: PUSH_PLUGIN_ID,
          method: PUSH_METHOD,
          input: threadId ? { title, body, threadId } : { title, body },
          outputSchema: pushOutputSchema,
        });
      } catch (error) {
        bb.log.warn(`ping failed: ${errorMessage(error)}`);
      }
    }

    /**
     * The newest message and turn events of a thread, newest first, back to a
     * turn start before `oldestAt` or at most MESSAGE_EVENT_PAGES pages. Null
     * on failure.
     */
    async function messageEvents(threadId: string, oldestAt: number): Promise<MessageEventRow[] | null> {
      const rows: MessageEventRow[] = [];
      try {
        for (let page = 0; page < MESSAGE_EVENT_PAGES; page++) {
          const last = rows.at(-1);
          const next = await bb.sdk.threads.events.list({
            threadId,
            types: ["item/completed", "turn/started"],
            order: "desc",
            limit: String(MESSAGE_EVENT_PAGE),
            ...(last ? { beforeSeq: String(last.seq) } : {}),
            signal: lifetime.signal,
          });
          rows.push(...next);
          if (next.length < MESSAGE_EVENT_PAGE) break;
          if (next.some((row) => row.createdAt < oldestAt && isTurnStart(row))) break;
        }
        return rows;
      } catch (error) {
        bb.log.warn(`message lookup: ${threadId}: ${errorMessage(error)}`);
        return null;
      }
    }

    /**
     * Points items at their source message, picked from one read of the
     * thread's events for an ask at `at(item)`. An item with no message in
     * its turn gets -1, so it is not looked up again; it opens at the end of
     * the thread. Publishes when an item gets a message.
     */
    async function attachMessages(items: Item[], at: (item: Item) => number): Promise<void> {
      if (items.length === 0) return;
      const rows = await messageEvents(items[0]!.threadId, Math.min(...items.map(at)));
      if (rows === null) return;
      let changed = false;
      for (const item of items) {
        const current = store.get(item.id);
        if (current === null || current.status === "closed") continue;
        const seq = pickMessageSeq(rows, at(item));
        store.setMessageSeq(item.id, seq ?? -1);
        changed ||= seq !== null;
      }
      if (changed) publish();
    }

    /**
     * Creates an item, publishes, and pings once. `messageAt` is the time of
     * the reply a detected item comes from. A tool or card ask comes during a
     * turn, often before the agent's text, so it gets its message when the
     * thread goes idle.
     */
    async function createItem(input: NewItem, messageAt?: number): Promise<Item> {
      const item = store.insert(input);
      publish();
      await ping(`Inbox · ${KIND_LABEL[item.kind]}`, item.question, item.threadId);
      if (messageAt !== undefined) await attachMessages([item], () => messageAt);
      return store.get(item.id) ?? item;
    }

    async function sendToThread(
      threadId: string,
      text: string,
      images: readonly AnswerImage[] = [],
    ): Promise<void> {
      // No retry: a lost response after delivery would send the text twice.
      // The item stays open on failure, so the user can try again.
      // Images are project attachment paths, sent after the text the way the
      // bb composer and `bb thread send --image` send them.
      await bb.sdk.threads.send({
        threadId,
        mode: "auto",
        input: [
          { type: "text", text, mentions: [] },
          ...images.map((image) => ({ type: "localImage" as const, path: image.path })),
        ],
      });
    }

    function liveItem(id: string): Item {
      const item = store.get(id);
      if (item === null) refuse("not_found", `no inbox item ${id}`);
      if (item.status === "closed") {
        refuse("conflict", `${id} is already closed (${item.closeReason ?? "closed"})`);
      }
      return item;
    }

    function closeItem(id: string, reason: Item["closeReason"] & string, answer: string | null = null): Item {
      const item = store.close(id, reason, answer);
      publish();
      return item;
    }

    // -----------------------------------------------------------------------
    // Asks (tool and CLI)

    async function ask(
      snapshot: ThreadSnapshot,
      input: AskInput,
    ): Promise<{ item: Item; status: "added" | "bumped" | "answered" }> {
      const repeat = store.findRepeat(snapshot, input);
      if (repeat?.status === "closed") return { item: repeat, status: "answered" };
      if (repeat) {
        const item = store.bump(repeat.id, repeat.threadId === snapshot.threadId ? {
          key: input.key,
          context: input.context,
          options: input.options,
          recommendation: input.recommendation,
          ref: input.ref,
          snapshot,
        } : { key: input.key });
        publish();
        return { item, status: "bumped" };
      }
      const item = await createItem({ ...snapshot, ...input, source: "tool" });
      return { item, status: "added" };
    }

    // -----------------------------------------------------------------------
    // Card mirror

    async function mirrorCard(interaction: InteractionLike, thread?: ThreadLike): Promise<void> {
      if (!isDecisionCard(interaction) || interaction.status !== "pending") return;
      if (store.byInteraction(interaction.id)) return;
      const card = parseCard(interaction);
      if (card === null) {
        bb.log.warn(`card ${interaction.id}: the payload does not parse; not mirrored`);
        return;
      }
      const snapshot = thread ? await snapshotOf(thread) : await snapshotFor(interaction.threadId);
      // A second mirror of the same card may have won the race meanwhile.
      if (store.byInteraction(interaction.id)) return;
      try {
        await createItem({ ...snapshot, kind: "decide", ...cardFields(card), source: "card", card });
      } catch (error) {
        if (store.byInteraction(interaction.id)) return;
        throw error;
      }
    }

    /**
     * Reads a card item's interaction. When it is no longer pending, closes
     * the item with "card-settled" and returns it. Otherwise returns null.
     */
    async function refreshCard(item: Item, fromSync = false): Promise<Item | null> {
      if (!item.card) return null;
      let interaction;
      // Background sync leaves an item to an answer in progress: that answer
      // closes it, with its own reason and text.
      const answering = () => fromSync && busyItems.has(item.id);
      try {
        interaction = await bb.sdk.threads.interactions.get({
          threadId: item.threadId,
          interactionId: item.card.interactionId,
        });
      } catch (error) {
        if (answering()) return null;
        if (error instanceof experimental_BbHttpError && error.status === 404) {
          return closeItem(item.id, "card-settled");
        }
        bb.log.warn(`card ${item.card.interactionId}: read failed: ${errorMessage(error)}`);
        return null;
      }
      if (answering()) return null;
      if (interaction.status === "pending" || interaction.status === "resolving") return null;
      return closeItem(item.id, "card-settled", resolutionDetail(interaction));
    }

    async function syncCards(threadId?: string): Promise<void> {
      for (const item of store.liveCards(threadId)) {
        if (lifetime.signal.aborted) return;
        if (busyItems.has(item.id)) continue;
        await refreshCard(item, true);
      }
    }

    /** Finds cards that went pending while the plugin was not loaded. */
    async function discoverCards(signal: AbortSignal): Promise<void> {
      const since = now() - DISCOVERY_WINDOW_MS;
      const threads: ThreadLike[] = [];
      for (let offset = 0; offset < DISCOVERY_MAX_THREADS; offset += DISCOVERY_PAGE) {
        const page = await bb.sdk.threads.list({
          archived: false,
          limit: DISCOVERY_PAGE,
          offset,
          signal,
        });
        threads.push(...page.filter((thread) => thread.updatedAt >= since));
        if (page.length < DISCOVERY_PAGE) break;
      }
      for (const thread of threads.slice(0, DISCOVERY_MAX_THREADS)) {
        if (signal.aborted) return;
        try {
          const interactions = await bb.sdk.threads.interactions.list({
            threadId: thread.id,
            signal,
          });
          for (const interaction of interactions) {
            await mirrorCard(interaction as InteractionLike, thread);
          }
        } catch (error) {
          bb.log.debug(`card discovery: ${thread.id}: ${errorMessage(error)}`);
        }
      }
    }

    // -----------------------------------------------------------------------
    // Detection

    const detectionChains = new Map<string, Promise<void>>();

    /** Runs detection for a thread after any detection already running there. */
    function queueDetection(thread: ThreadLike, reply: string, idleAt: number): Promise<void> {
      const previous = detectionChains.get(thread.id) ?? Promise.resolve();
      const next = previous
        .then(() => runDetection(thread, reply, idleAt))
        .catch((error) => bb.log.warn(`detection: ${thread.id}: ${errorMessage(error)}`));
      detectionChains.set(thread.id, next);
      void next.finally(() => {
        if (detectionChains.get(thread.id) === next) detectionChains.delete(thread.id);
      });
      return next;
    }

    /** Threads the plugin saw archived or deleted (until unarchived). */
    const archivedThreads = new Set<string>();
    const answerChecksStartedAt = now();
    const answerCursors = new Map<string, number>();
    /**
     * When each item was reopened. A message from before that time cannot
     * close the item again. In memory only: after a restart, checks skip
     * messages from before the start anyway.
     */
    const reopenedAt = new Map<string, number>();
    /** An open item that a user message from `messageAt` can answer. */
    const answerable = (item: Item, messageAt: number) =>
      store.get(item.id)?.status === "open" && item.createdAt <= messageAt &&
      (reopenedAt.get(item.id) ?? -Infinity) < messageAt;
    const answerScans = new Map<string, Promise<void>>();

    function scanForAnswers(thread: ThreadLike, sequence: number): Promise<void> {
      const { id } = thread;
      const previous = answerScans.get(id) ?? Promise.resolve();
      const next = previous
        .then(() => readAnswerEvents(thread, sequence))
        .catch((error) => bb.log.warn(`answer check: ${id}: ${errorMessage(error)}`));
      answerScans.set(id, next);
      void next.finally(() => {
        if (answerScans.get(id) === next) answerScans.delete(id);
      });
      return next;
    }

    async function readAnswerEvents(thread: ThreadLike, sequence: number): Promise<void> {
      const { id } = thread;
      if (lifetime.signal.aborted || thread.archivedAt || archivedThreads.has(id)) return;
      const afterSeq = answerCursors.get(id) ?? 0;
      if (sequence <= afterSeq) return;

      const items = store.threadItems(id).filter((item) => item.status === "open");
      if (!items.length) {
        answerCursors.delete(id);
        return;
      }
      const { detector } = await detection();
      if (!detector) {
        answerCursors.set(id, sequence);
        return;
      }
      const oldest = Math.max(answerChecksStartedAt, Math.min(...items.map((item) => item.createdAt)));
      const messages: { text: string; at: number; seq: number }[] = [];
      let beforeSeq = sequence + 1;
      // The notification can cover several new events. Use its sequence as
      // the upper bound, and stop at the first event older than the items.
      while (!lifetime.signal.aborted) {
        const rows = await bb.sdk.threads.events.list({
          threadId: id,
          afterSeq: String(afterSeq),
          beforeSeq: String(beforeSeq),
          types: ["client/turn/requested"],
          order: "desc",
          limit: String(ANSWER_EVENT_PAGE),
          signal: lifetime.signal,
        });
        for (const row of rows) {
          if (row.createdAt < oldest) break;
          if (row.type !== "client/turn/requested") continue;
          const request = row.data;
          if (request.initiator !== "user" || request.senderThreadId || request.retryOfRequestId ||
              request.originPluginId === PLUGIN_ID || request.originPluginId === LEGACY_PLUGIN_ID) continue;
          const text = request.input
            .filter((part) => part.visibility !== "agent-only")
            .filter((part) => part.type === "text")
            .map((part) => part.text).join("\n").trim();
          if (!text || text.startsWith("[Inbox]") || text.startsWith("[bb message from thread:")) continue;
          messages.push({ text, at: row.createdAt, seq: row.seq });
        }
        const last = rows.at(-1);
        if (!last || rows.length < ANSWER_EVENT_PAGE || last.createdAt < oldest) break;
        beforeSeq = last.seq;
      }
      if (archivedThreads.has(id)) return;
      answerCursors.set(id, sequence);

      for (const { text, at, seq } of messages.reverse()) {
        if (lifetime.signal.aborted || archivedThreads.has(id)) break;
        const candidates = items.filter((item) => answerable(item, at));
        if (!candidates.length) continue;
        const previousReply = await previousAgentMessage(id, seq);
        await checkAnswer(detector, id, { message: text, previousReply }, at, candidates);
      }
    }

    /**
     * The end of the agent's last message before event `seq`: the message a
     * short user reply ("yes") most likely answers. Null when none or on failure.
     */
    async function previousAgentMessage(threadId: string, seq: number): Promise<string | null> {
      try {
        const rows = await bb.sdk.threads.events.list({
          threadId,
          beforeSeq: String(seq),
          types: ["item/completed"],
          order: "desc",
          limit: String(MESSAGE_EVENT_PAGE),
          signal: lifetime.signal,
        });
        for (const row of rows) {
          if (!isAgentMessage(row)) continue;
          const text = (row.data as { item?: { text?: unknown } }).item?.text;
          if (typeof text !== "string" || text.trim() === "") continue;
          const trimmed = text.trim();
          return trimmed.length > PREVIOUS_REPLY_MAX ? `…${trimmed.slice(-PREVIOUS_REPLY_MAX)}` : trimmed;
        }
      } catch (error) {
        bb.log.debug(`answer check: ${threadId}: previous reply: ${errorMessage(error)}`);
      }
      return null;
    }

    /**
     * Checks one user message against the thread's open items and closes the
     * matches. Logs every check: a match, a miss, or an error. A failed check
     * runs once more after answerRetryMs.
     */
    async function checkAnswer(
      detector: Detector,
      threadId: string,
      input: AnswerCheckInput,
      messageAt: number,
      items: Item[],
      retry = true,
    ): Promise<void> {
      const at = now();
      const base = { threadId, at, passTwoRan: false, createdIds: [], repeatedIds: [] };
      let result: AnswerCheckResult;
      try {
        result = await detector.checkAnswer(input, items.map(({ id, kind, question, options, recommendation, excerpt, card }) => ({
          id, kind, question, options, recommendation, excerpt,
          ...(card && card.decisions.length > 1
            ? { decisions: card.decisions.map((decision) => ({
                question: decision.question,
                options: decision.options.map((option) => option.label),
              })) }
            : {}),
        })), lifetime.signal);
      } catch (error) {
        if (lifetime.signal.aborted) return;
        const message = errorMessage(error);
        bb.log.warn(`answer check: ${threadId}: ${message}${retry ? "; trying again later" : ""}`);
        store.logDetection({
          ...base,
          outcome: "answer-error",
          scores: { items: items.map((item) => item.id), retry },
          resolvedIds: [],
          durationMs: now() - at,
          error: clip(message, 1000),
        });
        if (retry) scheduleAnswerRetry(detector, threadId, input, messageAt, items);
        return;
      }
      if (lifetime.signal.aborted || archivedThreads.has(threadId)) return;
      const resolvedIds: string[] = [];
      const answered = new Set(result.answeredItemIds);
      for (const item of items) {
        if (!answered.has(item.id)) continue;
        if (await resolveAnswered(item, input.message, messageAt)) resolvedIds.push(item.id);
      }
      store.logDetection({
        ...base,
        outcome: resolvedIds.length ? "answered-in-thread" : "answer-miss",
        scores: { answered: result.scores },
        resolvedIds,
        durationMs: now() - at,
        error: null,
      });
      if (resolvedIds.length) publish();
    }

    function scheduleAnswerRetry(
      detector: Detector,
      threadId: string,
      input: AnswerCheckInput,
      messageAt: number,
      items: Item[],
    ): void {
      const timer = setTimeout(() => {
        lifetime.signal.removeEventListener("abort", cancel);
        if (lifetime.signal.aborted || archivedThreads.has(threadId)) return;
        const open = items.filter((item) => answerable(item, messageAt));
        if (!open.length) return;
        void checkAnswer(detector, threadId, input, messageAt, open, false)
          .catch((error) => bb.log.warn(`answer check: ${threadId}: ${errorMessage(error)}`));
      }, answerRetryMs);
      const cancel = () => clearTimeout(timer);
      lifetime.signal.addEventListener("abort", cancel, { once: true });
    }

    /**
     * Closes an item that a user message in its thread answered. A card is
     * cancelled first, as Done on Home does, so no stale card stays in the
     * thread. Writes an "auto-resolved" row to the action log.
     */
    async function resolveAnswered(item: Item, text: string, messageAt: number): Promise<boolean> {
      if (busyItems.has(item.id) || !answerable(item, messageAt)) return false;
      busyItems.add(item.id);
      try {
        if (item.source === "card" && item.card) {
          try {
            await bb.sdk.threads.interactions.cancel({
              threadId: item.threadId,
              interactionId: item.card.interactionId,
            });
          } catch (error) {
            // The card settled in its thread meanwhile: that closes the item.
            if (!(await refreshCard(item))) {
              bb.log.warn(`answer check: card ${item.card.interactionId} not cancelled: ${errorMessage(error)}`);
            }
            return false;
          }
        }
        if (!answerable(item, messageAt)) return false;
        store.close(item.id, "answered-in-thread", text);
        logSafely(item, "auto-resolved", text);
        return true;
      } finally {
        busyItems.delete(item.id);
      }
    }

    async function runDetection(thread: ThreadLike, reply: string, idleAt: number): Promise<void> {
      const { detector } = await detection();
      if (!detector) return;
      const openItems = store.threadItems(thread.id);
      const started = now();
      const base = { threadId: thread.id, at: started };

      let result: DetectionResult;
      try {
        result = await detector.detect(
          {
            threadId: thread.id,
            reply,
            rejectedExamples: store.promptExamples(PROMPT_EXAMPLES),
            openItems: openItems.map((item) => ({
              id: item.id,
              kind: item.kind,
              question: item.question,
              recommendation: item.recommendation,
              source: item.source,
              askCount: item.askCount,
            })),
          },
          lifetime.signal,
        );
      } catch (error) {
        const message = errorMessage(error);
        bb.log.warn(`detection: ${thread.id}: ${message}`);
        store.logDetection({
          ...base,
          outcome: "error",
          scores: null,
          passTwoRan: false,
          createdIds: [],
          repeatedIds: [],
          resolvedIds: [],
          durationMs: now() - started,
          error: clip(message, 1000),
        });
        return;
      }

      const createdIds: string[] = [];
      const repeatedIds: string[] = [];
      const resolvedIds: string[] = [];
      if (result.outcome === "error") {
        bb.log.warn(`detection: ${thread.id}: ${result.error ?? "error"}`);
      } else {
        const byId = new Map(openItems.map((item) => [item.id, item]));
        let snapshot: ThreadSnapshot | null = null;
        for (const found of result.asks) {
          const target = found.repeatOfItemId ? byId.get(found.repeatOfItemId) : undefined;
          if (target) {
            store.bump(target.id, {
              // Only a detected item takes the new wording. A tool item keeps the
              // agent's question, which inbox_ask matches repeats against.
              question: target.source === "detected" ? found.question : undefined,
              context: found.context ?? undefined,
              options: found.options ?? undefined,
              recommendation: found.recommendation ?? undefined,
              excerpt: found.excerpt,
            });
            repeatedIds.push(target.id);
            continue;
          }
          snapshot ??= await snapshotOf(thread);
          // The thread can be archived while detection runs or waits in the
          // queue. Check with no await between the check and the insert.
          if (archivedThreads.has(thread.id)) break;
          const item = await createItem({
            ...snapshot,
            kind: itemKindSchema.catch("decide").parse(found.kind),
            question: found.question,
            context: found.context,
            options: found.options,
            recommendation: found.recommendation,
            excerpt: found.excerpt,
            source: "detected",
          }, idleAt);
          createdIds.push(item.id);
        }
        for (const id of result.resolvedItemIds) {
          const item = byId.get(id);
          // Card items close only through their card.
          if (!item || item.source === "card" || resolvedIds.includes(id)) continue;
          store.close(id, "resolved");
          resolvedIds.push(id);
        }
        if (repeatedIds.length > 0 || resolvedIds.length > 0) publish();
      }

      store.logDetection({
        ...base,
        outcome: result.outcome,
        scores: result.scores,
        passTwoRan: result.passTwoRan,
        createdIds,
        repeatedIds,
        resolvedIds,
        durationMs: result.durationMs,
        error: result.error ? clip(result.error, 1000) : null,
      });
    }

    // -----------------------------------------------------------------------
    // Actions (shared by RPC and CLI)

    async function answerItemUnlocked(input: {
      id: string;
      answers?: CardAnswer[];
      text?: string;
      acceptRecommendation?: boolean;
      images?: AnswerImage[];
    }): Promise<Item> {
      const item = liveItem(input.id);
      const images = input.images ?? [];

      if (item.source === "card" && item.card) {
        let response;
        try {
          response = buildCardResponse(item.card, input);
        } catch (error) {
          refuse("invalid", errorMessage(error));
        }
        try {
          await bb.sdk.threads.interactions.respond({
            threadId: item.threadId,
            interactionId: item.card.interactionId,
            value: response,
          });
        } catch (error) {
          // The card may have settled in its thread meanwhile. Say so, so the
          // page does not confirm an answer the card did not take.
          const settled = await refreshCard(item);
          // An HTTP error means bb refused the answer. A network error is
          // ambiguous: the answer may have landed, so report no conflict.
          if (settled && error instanceof experimental_BbHttpError) {
            refuse("conflict", `the card of ${item.id} was already settled in its thread`);
          }
          if (settled) return settled;
          throw error;
        }
        if (images.length > 0) {
          // A card response carries no files, so the images follow it. The
          // card is answered already: a failure here must not reopen it.
          try {
            await sendToThread(item.threadId, cardImagesMessage(item), images);
          } catch (error) {
            bb.log.warn(`images for ${item.id} not sent: ${errorMessage(error)}`);
            closeItem(item.id, "answered", `${describeCardResponse(item.card, response)}\n\n(images not sent)`);
            refuse(
              "conflict",
              `The card is answered, but its images were not sent: ${errorMessage(error)}. Paste them in the thread.`,
            );
          }
        }
        return closeItem(
          item.id,
          "answered",
          withImagesNote(describeCardResponse(item.card, response), images),
        );
      }

      let answer: string | null = null;
      const first = input.answers?.[0];
      if (input.text !== undefined) {
        answer = input.text;
      } else if (input.acceptRecommendation) {
        if (!item.recommendation) refuse("invalid", `${item.id} has no recommendation`);
        answer = item.recommendation;
      } else if (first && "text" in first) {
        answer = first.text;
      } else if (first && "option" in first) {
        answer = item.options?.[first.option] ?? null;
        if (answer === null) refuse("invalid", `${item.id} has no option ${first.option}`);
      }
      if (answer === null && images.length > 0) answer = "";
      if (answer === null) refuse("invalid", "give text, an answer, images, or acceptRecommendation");
      await sendToThread(item.threadId, answerMessage(item, answer), images);
      return closeItem(item.id, "answered", withImagesNote(answer, images));
    }

    async function doneItemUnlocked(id: string, note: string | undefined): Promise<Item> {
      const item = liveItem(id);
      if (item.kind !== "do") refuse("invalid", `${id} is not a "do" item`);
      const cleanNote = note?.trim() || undefined;
      await sendToThread(item.threadId, doneMessage(item, cleanNote));
      return closeItem(item.id, "done", cleanNote ?? null);
    }

    /** The item is closed already: a failed log write must not undo that. */
    function logSafely(item: Item, action: LogAction, reason: string | null, exampleId?: string): void {
      try {
        store.logAction(item, action, reason, exampleId);
      } catch (error) {
        bb.log.warn(`log ${action} ${item.id}: ${errorMessage(error)}`);
      }
    }

    async function dismissItemUnlocked(id: string, reason: "dismissed" | "closed" = "dismissed"): Promise<Item> {
      const item = liveItem(id);
      if (item.source === "card" && item.card) {
        try {
          await bb.sdk.threads.interactions.cancel({
            threadId: item.threadId,
            interactionId: item.card.interactionId,
          });
        } catch (error) {
          // Close only when the card no longer waits; else keep the item open.
          const settled = await refreshCard(item);
          if (settled) return settled;
          throw error;
        }
      }
      // No message: a dismiss only removes the item. A cancelled card ends the
      // agent's waiting request_decisions call with the decisions plugin's
      // own "dismissed" result. Done on Home is the same, with its own reason.
      const closed = closeItem(item.id, reason);
      if (reason === "dismissed") logSafely(item, "resolved", null);
      return closed;
    }

    async function rejectItemUnlocked(id: string, reason: string): Promise<Item> {
      const item = liveItem(id);
      const cleanReason = reason.trim();
      if (cleanReason === "") refuse("invalid", "give a reason");
      if (item.source === "card" && item.card) {
        try {
          await bb.sdk.threads.interactions.cancel({
            threadId: item.threadId,
            interactionId: item.card.interactionId,
          });
        } catch (error) {
          // The card settled in its thread first: it was an ask the user
          // took, so it is no example. Show how it settled.
          const settled = await refreshCard(item);
          if (settled) return settled;
          throw error;
        }
      }
      const example = store.addExample(item, cleanReason);
      const closed = closeItem(item.id, "rejected", example.reason);
      logSafely(item, "rejected", example.reason, example.id);
      // The item is closed and the example stored; a failed message must not
      // undo that, but the user must see it.
      const failed: string[] = [];
      // A detected item came from the detector, not from an ask by the agent:
      // the agent waits on nothing, and a message would start a new turn.
      if (item.source !== "detected") {
        try {
          await sendToThread(item.threadId, rejectMessage(item, example.reason));
        } catch (error) {
          bb.log.warn(`reject ${item.id}: source thread not told: ${errorMessage(error)}`);
          failed.push(`the source thread (${errorMessage(error)})`);
        }
      }
      const feedback = (await settings.get()).feedbackThreadId.trim();
      if (feedback) {
        try {
          await sendToThread(feedback, feedbackMessage(item, example));
        } catch (error) {
          bb.log.warn(`reject ${item.id}: feedback thread ${feedback} not told: ${errorMessage(error)}`);
          failed.push(`the feedback thread ${feedback} (${errorMessage(error)})`);
        }
      }
      if (failed.length > 0) {
        refuse(
          "conflict",
          `Rejected ${item.id} and stored the example (${example.id}), but these were not told: ${failed.join("; ")}.`,
        );
      }
      return closed;
    }

    async function handToParentUnlocked(id: string, note: string | undefined): Promise<Item> {
      const item = liveItem(id);
      let parent: string | null = null;
      try {
        parent = (await bb.sdk.threads.get({ threadId: item.threadId })).parentThreadId;
      } catch {
        parent = null;
      }
      parent ??= item.parentThreadId;
      if (!parent) refuse("invalid", `the thread of ${id} has no parent thread`);
      const cleanNote = note?.trim() || undefined;
      await sendToThread(parent, handMessage(item, cleanNote));
      return closeItem(item.id, "handed", cleanNote ?? null);
    }

    // One action at a time per item: two clients that answer at once must
    // not both send a message to the thread.
    const busyItems = new Set<string>();
    async function exclusive<T>(id: string, action: () => Promise<T>): Promise<T> {
      if (busyItems.has(id)) refuse("conflict", `${id} is being handled; try again`);
      busyItems.add(id);
      try {
        return await action();
      } finally {
        busyItems.delete(id);
      }
    }
    const answerItem = (input: Parameters<typeof answerItemUnlocked>[0]) => exclusive(input.id, () => answerItemUnlocked(input));
    const doneItem = (id: string, note: string | undefined) => exclusive(id, () => doneItemUnlocked(id, note));
    const dismissItem = (id: string) => exclusive(id, () => dismissItemUnlocked(id));
    /** Done on Home: close without a message; a card is cancelled like a dismiss. */
    const closeOnHome = (id: string) => exclusive(id, () => dismissItemUnlocked(id, "closed"));
    const rejectItem = (id: string, reason: string) => exclusive(id, () => rejectItemUnlocked(id, reason));
    const handToParent = (id: string, note: string | undefined) => exclusive(id, () => handToParentUnlocked(id, note));
    const steerItem = (id: string, text: string) =>
      exclusive(id, async () => {
        const item = liveItem(id);
        const clean = text.trim();
        await sendToThread(item.threadId, steerMessage(item, clean));
        // The steer is the user's answer: close the item like an answer.
        // A pending card is cancelled first, as Done does, so none goes stale.
        if (item.source === "card" && item.card) {
          try {
            await bb.sdk.threads.interactions.cancel({
              threadId: item.threadId,
              interactionId: item.card.interactionId,
            });
          } catch (error) {
            const settled = await refreshCard(item);
            if (settled) return settled;
            throw error;
          }
        }
        return closeItem(item.id, "answered", clean);
      });

    /** The newest agent messages of a thread, oldest first, for the focus view. */
    async function timeline(threadId: string): Promise<TimelineMessage[]> {
      let rows: MessageEventRow[];
      try {
        rows = await bb.sdk.threads.events.list({
          threadId,
          types: ["item/completed"],
          order: "desc",
          limit: String(MESSAGE_EVENT_PAGE),
          signal: lifetime.signal,
        });
      } catch (error) {
        bb.log.warn(`timeline: ${threadId}: ${errorMessage(error)}`);
        return [];
      }
      const messages: TimelineMessage[] = [];
      for (const row of rows) {
        if (!isAgentMessage(row)) continue;
        const text = (row.data as { item?: { text?: unknown } }).item?.text;
        if (typeof text !== "string" || text.trim() === "") continue;
        messages.push({ seq: row.seq, at: row.createdAt, text: clip(text.trim(), TIMELINE_TEXT_MAX) });
        if (messages.length === TIMELINE_LIMIT) break;
      }
      return messages.reverse();
    }

    /** Close reasons that detection sets, which the user can undo with Reopen. */
    const REOPENABLE = new Set<string>(["answered-in-thread", "resolved"]);
    const reopenItem = (id: string) =>
      exclusive(id, async () => {
        const item = store.get(id);
        if (item === null) refuse("not_found", `no inbox item ${id}`);
        if (item.status !== "closed" || !REOPENABLE.has(item.closeReason ?? "")) {
          refuse("conflict", `${id} was not closed by detection (${item.closeReason ?? item.status})`);
        }
        const reopened = store.reopen(id);
        reopenedAt.set(id, now());
        logSafely(item, "reopened", null);
        publish();
        return reopened;
      });

    /** Already resolved for each item: no message. Skips items closed meanwhile. */
    async function dismissMany(ids: readonly string[]): Promise<{ resolved: number; failed: string[] }> {
      let resolved = 0;
      const failed: string[] = [];
      for (const id of new Set(ids)) {
        const item = store.get(id);
        if (item === null || item.status === "closed") continue;
        try {
          const closed = await dismissItem(id);
          if (closed.closeReason === "dismissed") resolved++;
        } catch (error) {
          bb.log.warn(`resolve ${id}: ${errorMessage(error)}`);
          failed.push(id);
        }
      }
      return { resolved, failed };
    }

    function closeById(id: string, reason: string | undefined): Item {
      liveItem(id);
      if (reason) bb.log.info(`closed ${id}: ${clip(reason, 200)}`);
      return closeItem(id, "closed");
    }

    // -----------------------------------------------------------------------
    // Events

    bb.events.on("interaction.pending", async ({ thread, interaction }) => {
      await mirrorCard(interaction as InteractionLike, thread);
    });

    bb.events.on("experimental_thread.events", async ({ thread, sequence }) => {
      await Promise.all([
        store.liveCards(thread.id).length > 0 ? syncCards(thread.id) : undefined,
        thread.deletedAt === null ? scanForAnswers(thread, sequence) : undefined,
      ]);
    });

    bb.events.on("thread.idle", async ({ thread, lastAssistantText }) => {
      const idleAt = now();
      if (store.liveCards(thread.id).length > 0) await syncCards(thread.id);
      await attachMessages(
        store.threadItems(thread.id).filter((item) => item.messageSeq === null),
        (item) => item.createdAt,
      );
      const reply = lastAssistantText?.trim() ?? "";
      // A child thread's final reply goes to an agent, not to the user.
      if (reply === "" || thread.parentThreadId !== null) return;
      await queueDetection(thread, reply, idleAt);
    });

    const closeThreadItems = ({ thread }: { thread: { id: string } }) => {
      archivedThreads.add(thread.id);
      answerCursors.delete(thread.id);
      if (store.closeThread(thread.id, "archived").length > 0) publish();
    };
    bb.events.on("thread.archived", closeThreadItems);
    bb.events.on("thread.deleted", closeThreadItems);
    bb.events.on("thread.unarchived", ({ thread }: { thread: { id: string } }) => {
      archivedThreads.delete(thread.id);
    });

    // -----------------------------------------------------------------------
    // Background work

    bb.background.service("startup", {
      async start(signal) {
        try {
          store.wakeSnoozed();
          await syncCards();
          await discoverCards(signal);
        } catch (error) {
          bb.log.warn(`startup reconcile failed: ${errorMessage(error)}`);
        }
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    });

    bb.background.schedule("sweep", "*/5 * * * *", async () => {
      store.wakeSnoozed();
      await syncCards();
    });

    bb.background.schedule("nudge", "0 * * * *", async () => {
      const values = await settings.get();
      if (!values.pings) return;
      const date = new Date(now());
      if (date.getHours() !== values.nudgeHour) return;
      const today = localDate(date);
      if ((await bb.storage.kv.get<string>(NUDGE_DATE_KEY)) === today) return;
      const { openCount } = store.counts();
      if (openCount === 0) return;
      const oldest = store.oldestOpenAt();
      await ping(
        `Inbox: ${openCount} open`,
        oldest === null ? "" : `oldest ${formatAge(now() - oldest)}`,
      );
      await bb.storage.kv.set(NUDGE_DATE_KEY, today);
    });

    // -----------------------------------------------------------------------
    // Agent tool

    bb.agents.registerTool({
      name: TOOL_NAME,
      description: TOOL_DESCRIPTION,
      presentation: {
        label: { pending: "Checking the inbox", completed: "Checked the inbox" },
        icon: { glyph: "Inbox" },
      },
      parameters: askInputSchema,
      async execute(input, { threadId }) {
        const { item, status } = await ask(await snapshotFor(threadId), input);
        if (status === "answered") {
          return `The user already answered ${item.id} in thread ${item.threadId}. Use the saved answer below.\n\n${answerMessage(item, item.answer ?? "")}${unseenGuidance(threadId)}`;
        }
        const receipt = status === "bumped"
          ? `Already in the user's inbox as ${item.id} (asked ${item.askCount} times). Bumped the item.`
          : `Added to the user's inbox as ${item.id}.`;
        return `${receipt} The answer will go to thread ${item.threadId}. Do not ask again.${unseenGuidance(threadId)}`;
      },
    });

    // A live session keeps the instructions it started with, and the
    // instructions provider also runs on each turn without a new session, so
    // it cannot mark examples as seen. The tool result carries the newest
    // examples once per thread and example set.
    const seenExample = new Map<string, string>();
    function unseenGuidance(threadId: string): string {
      const examples = store.promptExamples(PROMPT_EXAMPLES);
      const newest = examples[0]?.id;
      if (!newest || seenExample.get(threadId) === newest) return "";
      seenExample.set(threadId, newest);
      return `\n\n${examplesGuidance(examples)}`;
    }

    bb.agents.contributeInstructions(() => {
      const examples = store.promptExamples(PROMPT_EXAMPLES);
      const guidance = examplesGuidance(examples);
      return guidance ? `${INSTRUCTIONS}\n\n${guidance}` : INSTRUCTIONS;
    });

    // -----------------------------------------------------------------------
    // RPC

    bb.rpc.register(rpcContract, {
      async items_list({ includeClosed, threadId, closedLimit }) {
        const include = includeClosed ?? false;
        const detectionStatus = (await detection()).status;
        if (threadId) {
          const page = store.listThreadPage(threadId, {
            includeClosed: include,
            ...(closedLimit !== undefined ? { closedLimit } : {}),
          });
          return {
            items: page.items,
            hasMoreClosed: page.hasMoreClosed,
            detection: detectionStatus,
          };
        }
        return {
          items: store.list({
            includeClosed: include,
            ...(closedLimit !== undefined ? { closedLimit } : {}),
          }),
          detection: detectionStatus,
        };
      },
      items_get({ id }) {
        const item = store.get(id);
        if (item === null) refuse("not_found", `no inbox item ${id}`);
        return item;
      },
      items_mark_read({ id }) {
        if (store.get(id) === null) refuse("not_found", `no inbox item ${id}`);
        const item = store.markRead(id);
        publish();
        return item;
      },
      items_answer: (input) => answerItem(input),
      items_done: ({ id, note }) => doneItem(id, note),
      items_snooze({ id, until }) {
        liveItem(id);
        if (until <= now()) refuse("invalid", "until must be in the future");
        const item = store.snooze(id, until);
        publish();
        return item;
      },
      items_unsnooze({ id }) {
        liveItem(id);
        const item = store.unsnooze(id);
        publish();
        return item;
      },
      items_dismiss: ({ id }) => dismissItem(id),
      items_reject: ({ id, reason }) => rejectItem(id, reason),
      examples_list: () => ({ examples: store.listExamples() }),
      examples_delete: ({ id }) => ({ deleted: store.deleteExample(id) }),
      items_hand_to_parent: ({ id, note }) => handToParent(id, note),
      items_close: ({ id, reason }) => closeById(id, reason),
      items_reopen: ({ id }) => reopenItem(id),
      async status() {
        return { detection: (await detection()).status, ...store.counts() };
      },

      // The Home page (home/page.tsx). Each write runs the same helper as
      // its items_* twin and returns { ok: true }.
      async home_overview() {
        const items = store.list({ includeClosed: true, closedLimit: HOME_CLOSED_SCAN });
        return buildOverview(items, now(), (await detection()).status);
      },
      async home_answer(input) {
        const given = [input.answers, input.text, input.acceptRecommendation].filter(
          (value) => value !== undefined,
        );
        if (given.length !== 1) {
          refuse("invalid", "give exactly one of answers, text, or acceptRecommendation");
        }
        await answerItem(input);
        return HOME_OK;
      },
      async home_done({ id }) {
        await doneItem(id, undefined);
        return HOME_OK;
      },
      home_snooze({ id, until }) {
        liveItem(id);
        if (until <= now()) refuse("invalid", "until must be in the future");
        store.snooze(id, until);
        publish();
        return HOME_OK;
      },
      home_unsnooze({ id }) {
        liveItem(id);
        store.unsnooze(id);
        publish();
        return HOME_OK;
      },
      async home_dismiss({ id }) {
        await dismissItem(id);
        return HOME_OK;
      },
      home_mark_read({ id }) {
        if (store.get(id) === null) refuse("not_found", `no inbox item ${id}`);
        store.markRead(id);
        publish();
        return HOME_OK;
      },
      async home_reject({ id, reason }) {
        await rejectItem(id, reason);
        return HOME_OK;
      },
      async home_steer({ id, text }) {
        await steerItem(id, text);
        return HOME_OK;
      },
      async home_close({ id }) {
        await closeOnHome(id);
        return HOME_OK;
      },
      async home_reopen({ id }) {
        await reopenItem(id);
        return HOME_OK;
      },
      home_dismiss_many: ({ ids }) => dismissMany(ids),
      async home_hand_to_parent({ id }) {
        await handToParent(id, undefined);
        return HOME_OK;
      },
      async home_timeline({ id }) {
        const item = store.get(id);
        if (item === null) refuse("not_found", `no inbox item ${id}`);
        return { messages: await timeline(item.threadId) };
      },
    });

    // -----------------------------------------------------------------------
    // CLI

    const json = { type: "boolean", description: "Print JSON" } as const;

    /** Runs an item action for the CLI; an RPC refusal becomes a CLI error. */
    async function cliAction(action: () => Promise<Item>): Promise<Item> {
      try {
        return await action();
      } catch (error) {
        if (error instanceof experimental_PluginRpcRefusal) {
          throw new PluginCliError(error.message, { code: "refused" });
        }
        throw error;
      }
    }
    function actionResult(item: Item, asJson: boolean | undefined, text: string) {
      return asJson
        ? { exitCode: 0, stdout: `${JSON.stringify({ id: item.id, status: item.status, closeReason: item.closeReason })}\n` }
        : { exitCode: 0, stdout: `${text}\n` };
    }

    bb.cli.register(
      defineCli({
        name: "inbox",
        summary: "Open Home or manage items that wait on the user",
        commands: {
          open: cliCommand({
            summary: "Show the Inbox page in connected bb apps",
            options: { json },
            run({ options }) {
              bb.realtime.publish(OPEN_INBOX, null);
              return {
                exitCode: 0,
                stdout: options.json ? '{"ok":true}\n' : "Inbox open request sent.\n",
              };
            },
          }),
          list: cliCommand({
            summary: "List open inbox items (newest ask first)",
            options: {
              json,
              thread: { type: "string", description: "Only items of this thread id" },
              project: { type: "string", description: "Only items of this project id" },
              all: { type: "boolean", description: "Include snoozed items" },
              limit: {
                type: "integer",
                min: 1,
                max: 1000,
                default: 200,
                description: "At most this many items (1-1000, default 200)",
              },
            },
            run({ options }) {
              const items = store
                .list()
                .filter((item) => options.all || item.status === "open")
                .filter((item) => !options.thread || item.threadId === options.thread)
                .filter((item) => !options.project || item.projectId === options.project);
              const shown = items.slice(0, options.limit);
              if (options.json) {
                return { exitCode: 0, stdout: `${JSON.stringify(shown.map(toCliItem), null, 2)}\n` };
              }
              if (shown.length === 0) return { exitCode: 0, stdout: "The inbox is empty.\n" };
              const at = now();
              const lines = shown.map((item) => {
                const status = item.status === "snoozed" ? " snoozed" : "";
                const repeat = item.askCount > 1 ? ` ×${item.askCount}` : "";
                return `${item.id}  ${item.kind.padEnd(7)} ${formatAge(at - item.createdAt).padStart(4)}${status}${repeat}  ${clip(item.question, 100)}  (${item.threadId})`;
              });
              if (items.length > shown.length) {
                lines.push(`… ${items.length - shown.length} more; raise --limit to see them.`);
              }
              return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
            },
          }),
          ask: cliCommand({
            summary: "Add an inbox item, bump a project match, or return its recent answer",
            options: {
              json,
              kind: {
                type: "enum",
                values: ["decide", "approve", "do"],
                required: true,
                description: "decide, approve, or do",
              },
              question: {
                type: "string",
                required: true,
                description: `One line, at most ${LIMITS.question} characters`,
              },
              key: {
                type: "string",
                description: `Stable project key for the action and target, at most ${LIMITS.key} characters`,
              },
              context: {
                type: "string",
                description: `Markdown context, at most ${LIMITS.context} characters`,
              },
              option: {
                type: "string",
                repeatable: true,
                aliases: ["options"],
                description: `An answer option; repeat for more (at most ${LIMITS.options})`,
              },
              recommendation: {
                type: "string",
                description: `Your recommended answer, at most ${LIMITS.recommendation} characters`,
              },
              ref: { type: "string", description: `Your reference (issue id), at most ${LIMITS.ref} characters` },
              thread: { type: "string", description: "Source thread id (default: the current thread)" },
            },
            async run({ options }, ctx) {
              const threadId = options.thread ?? ctx.threadId;
              if (!threadId) {
                throw new PluginCliError("no thread to attach the item to", {
                  code: "thread_required",
                  hint: "Run it inside a bb thread, or add --thread <thread-id>.",
                });
              }
              const parsed = askInputSchema.safeParse({
                kind: options.kind,
                question: options.question,
                key: options.key,
                context: options.context,
                options: options.option.length > 0 ? options.option : undefined,
                recommendation: options.recommendation,
                ref: options.ref,
              });
              if (!parsed.success) {
                const issue = parsed.error.issues[0]!;
                throw new PluginCliError(
                  `--${String(issue.path[0] ?? "input")}: ${issue.message}`,
                  { code: "invalid_input" },
                );
              }
              let snapshot: ThreadSnapshot;
              try {
                const thread = await bb.sdk.threads.get({ threadId });
                if (thread.archivedAt) {
                  throw new PluginCliError(`thread ${threadId} is archived`, {
                    code: "thread_archived",
                  });
                }
                snapshot = await snapshotOf(thread);
              } catch (error) {
                if (error instanceof experimental_BbHttpError && error.status === 404) {
                  throw new PluginCliError(`thread ${threadId} not found`, {
                    code: "thread_not_found",
                    hint: "Check the id with `bb thread list`.",
                  });
                }
                throw error;
              }
              const { item, status } = await ask(snapshot, parsed.data);
              if (options.json) {
                const result = status === "answered"
                  ? { status, repeated: true, item: { ...toCliItem(item), status: "closed" }, answer: item.answer }
                  : { status, repeated: status === "bumped", item: toCliItem(item) };
                return {
                  exitCode: 0,
                  stdout: `${JSON.stringify(result, null, 2)}\n`,
                };
              }
              if (status === "answered") {
                return { exitCode: 0, stdout: `${answerMessage(item, item.answer ?? "")}\n` };
              }
              const receipt = status === "bumped"
                ? `Bumped ${item.id} (asked ${item.askCount} times).`
                : `Added ${item.id} to the inbox.`;
              return { exitCode: 0, stdout: `${receipt} The answer will go to thread ${item.threadId}.\n` };
            },
          }),
          close: cliCommand({
            summary: "Close an inbox item without a message to its thread",
            positionals: [{ name: "id", description: "Item id (inb_…)", required: true }],
            options: {
              json,
              reason: { type: "string", description: `Why (logged), at most ${LIMITS.note} characters` },
            },
            run({ positionals, options }) {
              const existing = store.get(positionals.id);
              if (existing === null) {
                throw new PluginCliError(`no inbox item ${positionals.id}`, {
                  code: "not_found",
                  hint: "Run `bb inbox list --all` to see the ids.",
                });
              }
              if (existing.status === "closed") {
                throw new PluginCliError(
                  `${existing.id} is already closed (${existing.closeReason ?? "closed"})`,
                  { code: "already_closed" },
                );
              }
              const item = closeById(existing.id, options.reason);
              if (options.json) {
                return {
                  exitCode: 0,
                  stdout: `${JSON.stringify({ id: item.id, status: item.status, closeReason: item.closeReason })}\n`,
                };
              }
              return { exitCode: 0, stdout: `Closed ${item.id}.\n` };
            },
          }),
          reopen: cliCommand({
            summary: "Open an item that detection closed (answered in thread or resolved) again",
            positionals: [{ name: "id", description: "Item id (inb_…)", required: true }],
            options: { json },
            async run({ positionals, options }) {
              const item = await cliAction(() => reopenItem(positionals.id));
              return actionResult(item, options.json, `Reopened ${item.id}.`);
            },
          }),
          dismiss: cliCommand({
            summary: "Dismiss an inbox item; sends no message (a card is cancelled)",
            positionals: [{ name: "id", description: "Item id (inb_…)", required: true }],
            options: { json },
            async run({ positionals, options }) {
              const item = await cliAction(() => dismissItem(positionals.id));
              return actionResult(item, options.json, `Dismissed ${item.id}.`);
            },
          }),
          reject: cliCommand({
            summary: "Reject an inbox item that should not be there, with the reason",
            positionals: [{ name: "id", description: "Item id (inb_…)", required: true }],
            options: {
              json,
              reason: {
                type: "string",
                required: true,
                description: `Why it should not be an inbox item, at most ${LIMITS.rejectReason} characters`,
              },
            },
            async run({ positionals, options }) {
              const reason = options.reason.trim();
              if (reason === "" || reason.length > LIMITS.rejectReason) {
                throw new PluginCliError(`--reason: give 1-${LIMITS.rejectReason} characters`, { code: "invalid_input" });
              }
              const item = await cliAction(() => rejectItem(positionals.id, reason));
              return actionResult(
                item,
                options.json,
                item.closeReason === "rejected"
                  ? `Rejected ${item.id}; stored the reason as an example.`
                  : `${item.id} had already closed (${item.closeReason ?? "closed"}); no example stored.`,
              );
            },
          }),
          log: cliCommand({
            summary: "List the Already resolved, Don't show again, auto-resolved, and reopened actions (newest first)",
            options: {
              json,
              action: { type: "string", description: `Only this action: ${LOG_ACTIONS.join(", ")}` },
              limit: { type: "integer", min: 1, max: 1000, default: 50, description: "At most this many rows (1-1000, default 50)" },
            },
            run({ options }) {
              const action = options.action;
              if (action !== undefined && !(LOG_ACTIONS as readonly string[]).includes(action)) {
                throw new PluginCliError(`--action: use ${LOG_ACTIONS.join(", ")}`, { code: "invalid_input" });
              }
              const limit = options.limit;
              const rows = store.listActions({ action: action as LogAction | undefined, limit });
              if (options.json) return { exitCode: 0, stdout: `${JSON.stringify(rows, null, 2)}\n` };
              if (rows.length === 0) return { exitCode: 0, stdout: "No logged actions.\n" };
              const lines = rows.map((row) => {
                const head = `${new Date(row.at).toISOString()}  ${row.action}  ${row.itemId}  ${row.source}/${row.kind}  ${row.projectName ?? "-"}  ${row.threadId}  age ${Math.round(row.ageMs / 60000)}m`;
                const tail = row.reason === null ? "" : `\n    reason: ${clip(row.reason, 200)}`;
                return `${head}\n    ${clip(row.question, 120)}${tail}`;
              });
              return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
            },
          }),
          "examples list": cliCommand({
            summary: "List the rejected examples that detection and agents read (newest first)",
            options: { json },
            run({ options }) {
              const examples = store.listExamples();
              if (options.json) return { exitCode: 0, stdout: `${JSON.stringify(examples, null, 2)}\n` };
              if (examples.length === 0) return { exitCode: 0, stdout: "No rejected examples.\n" };
              const lines = examples.map(
                (example) =>
                  `${example.id}  ${new Date(example.createdAt).toISOString()}  ${example.source}/${example.kind}  ${clip(example.question, 100)}\n    reason: ${clip(example.reason, 200)}`,
              );
              return {
                exitCode: 0,
                stdout: `${lines.join("\n")}\n(The newest ${PROMPT_EXAMPLES}, one per question, go into prompts.)\n`,
              };
            },
          }),
          "examples delete": cliCommand({
            summary: "Delete a rejected example",
            positionals: [{ name: "id", description: "Example id (rej_…)", required: true }],
            options: { json },
            run({ positionals, options }) {
              const deleted = store.deleteExample(positionals.id);
              if (!deleted) {
                throw new PluginCliError(`no example ${positionals.id}`, {
                  code: "not_found",
                  hint: "Run `bb inbox examples list` to see the ids.",
                });
              }
              if (options.json) return { exitCode: 0, stdout: `${JSON.stringify({ id: positionals.id, deleted })}\n` };
              return { exitCode: 0, stdout: `Deleted ${positionals.id}.\n` };
            },
          }),
          status: cliCommand({
            summary: "Show detection on/off and item counts",
            options: { json },
            async run({ options }) {
              const status = { detection: (await detection()).status, ...store.counts() };
              if (options.json) return { exitCode: 0, stdout: `${JSON.stringify(status, null, 2)}\n` };
              const d = status.detection;
              return {
                exitCode: 0,
                stdout: [
                  `Detection: ${d.enabled ? "on" : `off (${d.reason ?? "unknown"})`}, model ${d.model}`,
                  `Open: ${status.openCount} (${status.unreadCount} unread), snoozed: ${status.snoozedCount}`,
                ].join("\n") + "\n",
              };
            },
          }),
          detections: cliCommand({
            summary: "Show the newest detection log rows (for threshold tuning)",
            options: {
              json,
              limit: {
                type: "integer",
                min: 1,
                max: 500,
                default: 20,
                description: "At most this many rows (1-500, default 20)",
              },
            },
            run({ options }) {
              const rows = store
                .listDetections(options.limit)
                .map((row) => ({ ...row, at: new Date(row.at).toISOString() }));
              if (options.json) return { exitCode: 0, stdout: `${JSON.stringify(rows, null, 2)}\n` };
              if (rows.length === 0) return { exitCode: 0, stdout: "No detections logged.\n" };
              const lines = rows.map((row) => {
                const scores = row.scores as { ask?: number | null; answered?: Record<string, number> } | null;
                const askScore = typeof scores?.ask === "number" ? scores.ask.toFixed(2) : "-";
                const answered = Object.entries(scores?.answered ?? {})
                  .map(([id, score]) => `${id}=${score.toFixed(2)}`)
                  .join(",");
                const ids = [
                  answered ? `answer ${answered}` : "",
                  row.createdIds.length ? `created ${row.createdIds.join(",")}` : "",
                  row.repeatedIds.length ? `repeated ${row.repeatedIds.join(",")}` : "",
                  row.resolvedIds.length ? `resolved ${row.resolvedIds.join(",")}` : "",
                  row.error ? `error ${clip(row.error, 120)}` : "",
                ]
                  .filter(Boolean)
                  .join("; ");
                return `${row.at}  ${row.threadId}  ${row.outcome.padEnd(13)} ask=${askScore}${row.passTwoRan ? " pass2" : ""} ${row.durationMs}ms${ids ? `  ${ids}` : ""}`;
              });
              return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
            },
          }),
        },
      }),
    );
  };
}

export default createInboxPlugin();
