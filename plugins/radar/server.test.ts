import { experimental_BbHttpError } from "@get-bb/plugin-sdk";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  DECISIONS_PLUGIN_ID,
  DECISIONS_RENDERER_ID,
  ITEMS_CHANGED,
  PUSH_METHOD,
  PUSH_PLUGIN_ID,
  TOOL_NAME,
  askInputSchema,
  cliItemSchema,
  type DetectorOptions,
  type DetectionInput,
  type DetectionResult,
  type Item,
} from "./contract";
import { createDetector as createOpenAiDetector } from "./detection";
import { redactSecrets } from "./store";
import { INSTRUCTIONS, TOOL_DESCRIPTION, createInboxPlugin, pickMessageSeq, type MessageEventRow } from "./server";

const T0 = 1_800_000_000_000;
const key = { openaiApiKey: "sk-test-key" };

function result(overrides: Partial<DetectionResult> = {}): DetectionResult {
  return {
    outcome: "no-ask",
    scores: { ask: 0.1, novelty: null, resolved: {} },
    passTwoRan: false,
    asks: [],
    resolvedItemIds: [],
    error: null,
    durationMs: 12,
    ...overrides,
  };
}

function card(overrides: Record<string, unknown> = {}) {
  return {
    id: "pint_1",
    threadId: "thr_a",
    status: "pending",
    createdAt: T0,
    expiresAt: T0 + 7 * 86_400_000,
    origin: { kind: "plugin", pluginId: DECISIONS_PLUGIN_ID, rendererId: DECISIONS_RENDERER_ID },
    payload: {
      kind: "plugin",
      title: "Decide",
      data: {
        headline: "Pick a database",
        decisions: [
          {
            question: "Which database?",
            context: "We need one.",
            options: [
              { label: "Pick A", does: "a" },
              { label: "Pick B", does: "b" },
            ],
            suggested: 1,
            links: [{ label: "Doc", href: "https://example.com" }],
          },
        ],
      },
    },
    resolution: null,
    resolvedAt: null,
    statusReason: null,
    turnId: null,
    ...overrides,
  };
}

async function setup(options: {
  settings?: Record<string, unknown>;
  parents?: Record<string, string>;
  fetch?: typeof fetch;
  answerRetryMs?: number;
} = {}) {
  const clock = { now: T0 };
  const detect = vi.fn(async (_input: DetectionInput): Promise<DetectionResult> => result());
  const createDetector = vi.fn((config: DetectorOptions) => ({
    detect,
    checkAnswer: createOpenAiDetector({ ...config, fetch: options.fetch }).checkAnswer,
  }));
  const parents = options.parents ?? {};
  const thread = (id: string) =>
    makeThreadResponse({ id, projectId: "proj_1", title: `Thread ${id}`, parentThreadId: parents[id] ?? null });

  const { bb, harness } = createFakePluginHost({
    pluginId: "radar",
    settings: { pings: true, ...options.settings },
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => thread(threadId),
        send: async () => ({}),
        list: async () => [],
        interactions: {
          respond: async () => card({ status: "resolved" }),
          get: async () => card(),
          cancel: async () => ({}),
          list: async () => [],
        },
      },
      projects: { get: async () => ({ id: "proj_1", name: "Project" }) },
      plugins: { callRpc: async () => ({ ok: true, channels: ["web"] }) },
    } as never,
  });
  await createInboxPlugin({ createDetector, now: () => clock.now, legacyDataDir: null, answerRetryMs: options.answerRetryMs ?? 0 })(bb);

  const calls = (path: string) => harness.inspection.sdk.callsTo(path) as Record<string, unknown>[][];
  const pings = () => calls("plugins.callRpc").map(([args]) => args!);
  const sends = () => calls("threads.send").map(([args]) => args!);
  const sentText = (index = -1) => {
    const send = sends().at(index) as { input: { text: string }[] };
    return send.input[0]!.text;
  };
  const list = async () =>
    ((await harness.behavior.callRpc("items_list", {})) as { items: Item[] }).items;
  const idle = (id: string, text: string | null) =>
    harness.behavior.emitThreadEvent("thread.idle", { thread: thread(id), lastAssistantText: text });

  return { bb, harness, clock, detect, createDetector, thread, calls, pings, sends, sentText, list, idle };
}

describe("inbox_ask guidance", () => {
  it("keeps reminders and owner-command follow-ups out of the inbox", () => {
    for (const text of [TOOL_DESCRIPTION, INSTRUCTIONS]) {
      expect(text).toContain("only remind the user");
      expect(text).toContain("follow-up steps that belong to an owner command");
      expect(text).toContain("same command or in chat");
    }
  });

  it("asks for a question, context, and options that stand alone", () => {
    for (const text of [TOOL_DESCRIPTION, INSTRUCTIONS]) {
      expect(text).toContain("has not read the thread");
      expect(text).toContain('"option 1"');
      expect(text).toContain("full text");
    }
    const schema = z.toJSONSchema(askInputSchema) as { properties: Record<string, { description?: string }> };
    expect(schema.properties.question.description).toContain("has not read this thread");
    expect(schema.properties.options.description).toContain("full text");
  });
});

describe("answers in the thread", () => {
  const threadId = "thr_a";

  async function setupAnswers(settings: Record<string, unknown> = {}, answerRetryMs = 0) {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const t = await setup({ settings: { openaiApiKey: "test-key", ...settings }, fetch, answerRetryMs });
    const add = async (question: string) => {
      await t.harness.behavior.callAgentTool(TOOL_NAME, {
        kind: "decide", question, options: ["Blue", "Green"], recommendation: "Blue",
      }, { threadId });
      return (await t.list()).find((item) => item.question === question)!;
    };
    const rows: { type: string; seq: number; createdAt: number; data: unknown }[] = [];
    t.harness.sdk.stub("threads.events.list", async ({ afterSeq, beforeSeq, limit, types }: {
      afterSeq?: string; beforeSeq?: string; limit?: string; types?: string[];
    }) => {
      if (Number(limit) > 100) throw new Error("Thread event limit cannot exceed 100");
      return rows.filter(({ seq, type }) => types?.includes(type) &&
        seq > Number(afterSeq ?? 0) && seq < Number(beforeSeq ?? Infinity))
        .reverse().slice(0, Number(limit)) as never;
    });
    const emit = (sequence: number) =>
      t.harness.behavior.emitThreadEvent("experimental_thread.events", { thread: t.thread(threadId), sequence });
    const reply = (text: string) => {
      rows.push({
        type: "item/completed", seq: rows.length + 1, createdAt: t.clock.now,
        data: { item: { type: "agentMessage", text } },
      });
    };
    const append = (text: string, data: Record<string, unknown> = {}) => {
      const seq = rows.length + 1;
      rows.push({
        type: "client/turn/requested", seq, createdAt: t.clock.now,
        data: { initiator: "user", senderThreadId: null, input: [{ type: "text", text }], ...data },
      });
      return seq;
    };
    return { ...t, fetch, add, emit, append, reply };
  }

  it("closes only the matching item before the turn ends and logs the close", async () => {
    const t = await setupAnswers({ answerThreshold: 0.9 });
    const oldSeq = t.append("Blue");
    t.clock.now++;
    const matching = await t.add("Which color should I use?");
    const other = await t.add("Which color should I use for the sidebar?");
    await t.harness.behavior.emitThreadEvent("interaction.pending", {
      thread: t.thread(threadId), interaction: card() as never,
    });
    const cardItem = (await t.list()).find((item) => item.source === "card");
    await t.emit(oldSeq);
    expect(t.fetch).not.toHaveBeenCalled();

    t.fetch.mockResolvedValueOnce(Response.json({
      answers: [
        { type: "predicate", name: `answered_${matching.id}`, probability: 0.9 },
        { type: "predicate", name: `answered_${other.id}`, probability: 0.89 },
        { type: "predicate", name: `answered_${cardItem!.id}`, probability: 0.1 },
      ],
    }));
    const seq = t.append("Use green for the header.");
    await Promise.all([t.emit(seq), t.emit(seq)]);
    expect(t.fetch).toHaveBeenCalledTimes(1);
    const [url, request] = t.fetch.mock.calls[0]!;
    expect(url).toMatch(/\/decisions$/);
    const body = JSON.parse(String(request?.body));
    expect(body.questions).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: `answered_${matching.id}`, type: "predicate" }),
      expect.objectContaining({ name: `answered_${other.id}`, type: "predicate" }),
    ]));
    // The card item is checked too.
    expect(body.questions).toHaveLength(3);
    expect(JSON.parse(body.input)).toEqual({
      previousReply: null,
      message: "Use green for the header.",
      openItems: expect.arrayContaining([expect.objectContaining({
        id: matching.id, kind: "decide", question: matching.question, options: ["Blue", "Green"], recommendation: "Blue",
      })]),
    });
    expect((await t.list()).map((item) => item.source).sort()).toEqual(["card", "tool"]);
    expect(await t.harness.behavior.callRpc("items_get", { id: matching.id })).toMatchObject({
      status: "closed", closeReason: "answered-in-thread", answer: "Use green for the header.",
    });
    const log = await t.harness.behavior.runCli(["detections", "--json"]);
    expect(JSON.parse(log.stdout)).toMatchObject([{ outcome: "answered-in-thread", resolvedIds: [matching.id] }]);
    expect(t.detect).not.toHaveBeenCalled();
  });

  it("closes a card item that the user answers in the thread and cancels its card", async () => {
    const t = await setupAnswers();
    await t.harness.behavior.emitThreadEvent("interaction.pending", {
      thread: t.thread(threadId), interaction: card() as never,
    });
    const [item] = await t.list();
    expect(item).toMatchObject({ source: "card" });
    t.reply("Which database do you want: A or B?");
    t.fetch.mockResolvedValueOnce(Response.json({
      answers: [{ type: "predicate", name: `answered_${item!.id}`, probability: 0.75 }],
    }));
    await t.emit(t.append("Ja"));

    const body = JSON.parse(String(t.fetch.mock.calls[0]![1]?.body));
    expect(JSON.parse(body.input)).toMatchObject({ previousReply: "Which database do you want: A or B?", message: "Ja" });
    expect(t.calls("threads.interactions.cancel")).toEqual([[expect.objectContaining({ threadId, interactionId: "pint_1" })]]);
    expect(await t.harness.behavior.callRpc("items_get", { id: item!.id })).toMatchObject({
      status: "closed", closeReason: "answered-in-thread", answer: "Ja",
    });
    expect(t.sends()).toHaveLength(0);
    const log = await t.harness.behavior.runCli(["log", "--action", "auto-resolved", "--json"]);
    expect(JSON.parse(log.stdout)).toMatchObject([{ itemId: item!.id, action: "auto-resolved", source: "card" }]);
  });

  it("logs a miss with the item scores", async () => {
    const t = await setupAnswers();
    const item = await t.add("Which color should I use?");
    t.fetch.mockResolvedValueOnce(Response.json({
      answers: [{ type: "predicate", name: `answered_${item.id}`, probability: 0.2 }],
    }));
    await t.emit(t.append("What is the time?"));
    const log = await t.harness.behavior.runCli(["detections", "--json"]);
    expect(JSON.parse(log.stdout)).toMatchObject([{
      outcome: "answer-miss", threadId, resolvedIds: [], scores: { answered: { [item.id]: 0.2 } },
    }]);
    expect((await t.harness.behavior.runCli(["detections"])).stdout).toContain(`answer ${item.id}=0.20`);
  });

  it("logs a failed check and tries once more", async () => {
    const t = await setupAnswers();
    const item = await t.add("Which color should I use?");
    t.fetch.mockRejectedValueOnce(new Error("connect ETIMEDOUT"));
    t.fetch.mockRejectedValueOnce(new Error("connect ETIMEDOUT"));
    await t.emit(t.append("Use green"));
    await vi.waitFor(() => expect(t.fetch).toHaveBeenCalledTimes(2));
    await vi.waitFor(async () => {
      const rows = JSON.parse((await t.harness.behavior.runCli(["detections", "--json"])).stdout);
      expect(rows).toMatchObject([
        { outcome: "answer-error", scores: { items: [item.id], retry: false } },
        { outcome: "answer-error", scores: { items: [item.id], retry: true } },
      ]);
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(t.fetch).toHaveBeenCalledTimes(2);
    expect(await t.list()).toEqual([item]);
  });

  it("closes the item when the retry finds the answer", async () => {
    const t = await setupAnswers();
    const item = await t.add("Which color should I use?");
    t.fetch.mockRejectedValueOnce(new Error("connect ETIMEDOUT"));
    t.fetch.mockResolvedValueOnce(Response.json({
      answers: [{ type: "predicate", name: `answered_${item.id}`, probability: 0.9 }],
    }));
    await t.emit(t.append("Use green"));
    await vi.waitFor(async () => expect(await t.list()).toEqual([]));
    expect(await t.harness.behavior.callRpc("items_get", { id: item.id })).toMatchObject({
      closeReason: "answered-in-thread", answer: "Use green",
    });
  });

  it("reopens an item that was answered in the thread", async () => {
    const t = await setupAnswers();
    await t.harness.behavior.emitThreadEvent("interaction.pending", {
      thread: t.thread(threadId), interaction: card() as never,
    });
    const [item] = await t.list();
    t.fetch.mockResolvedValueOnce(Response.json({
      answers: [{ type: "predicate", name: `answered_${item!.id}`, probability: 0.9 }],
    }));
    await t.emit(t.append("Pick B"));
    expect(await t.list()).toEqual([]);

    const reopened = (await t.harness.behavior.callRpc("items_reopen", { id: item!.id })) as Item;
    // The card was cancelled: the item answers as text, and keeps its choices
    // as options, as context, and as a detached copy of the card.
    expect(reopened).toMatchObject({
      status: "open", closeReason: null, answer: null, source: "tool",
      options: ["Pick A", "Pick B"], recommendation: "Pick B",
      card: { interactionId: "pint_1", decisions: [{ question: "Which database?" }] },
    });
    expect(reopened.context).toContain("- Pick A — a");
    expect(reopened.context).toContain("- Pick B — b (suggested)");
    expect(await t.list()).toMatchObject([{ id: item!.id, status: "open" }]);
    const log = await t.harness.behavior.runCli(["log", "--action", "reopened", "--json"]);
    expect(JSON.parse(log.stdout)).toMatchObject([{ itemId: item!.id, action: "reopened" }]);
    await expect(t.harness.behavior.callRpc("items_reopen", { id: item!.id })).rejects.toThrow(/not closed by detection/);

    await t.harness.behavior.callRpc("items_close", { id: item!.id });
    await expect(t.harness.behavior.callRpc("items_reopen", { id: item!.id })).rejects.toThrow(/not closed by detection/);
    const cli = await t.harness.behavior.runCli(["log", "--action", "nope"]);
    expect(cli.exitCode).not.toBe(0);
  });

  it("does not close a reopened item again with a message from before the reopen", async () => {
    const t = await setupAnswers();
    const item = await t.add("Which color should I use?");
    const other = await t.add("Which font should I use?");
    t.clock.now++;
    t.fetch.mockResolvedValueOnce(Response.json({
      answers: [
        { type: "predicate", name: `answered_${item.id}`, probability: 0.9 },
        { type: "predicate", name: `answered_${other.id}`, probability: 0.1 },
      ],
    }));
    await t.emit(t.append("Blue"));
    // The other item closes too, so the thread has no open item for a moment.
    await t.harness.behavior.callRpc("items_close", { id: other.id });
    await t.emit(t.append("thanks"));
    t.clock.now++;
    await t.harness.behavior.callRpc("items_reopen", { id: item.id });
    t.clock.now++;

    t.fetch.mockResolvedValueOnce(Response.json({
      answers: [{ type: "predicate", name: `answered_${item.id}`, probability: 0.9 }],
    }));
    await t.emit(t.append("What is the time?"));
    // Only the new message is checked; "Blue" and "thanks" are older than the reopen.
    expect(t.fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(JSON.parse(String(t.fetch.mock.calls[1]![1]?.body)).input).message).toBe("What is the time?");
  });

  it("does not let a delayed retry close a reopened item", async () => {
    const t = await setupAnswers({}, 50);
    const item = await t.add("Which color should I use?");
    t.clock.now++;
    t.fetch.mockRejectedValueOnce(new Error("connect ETIMEDOUT"));
    await t.emit(t.append("Blue"));
    t.clock.now++;
    t.fetch.mockResolvedValueOnce(Response.json({
      answers: [{ type: "predicate", name: `answered_${item.id}`, probability: 0.9 }],
    }));
    await t.emit(t.append("Use blue"));
    expect(await t.list()).toEqual([]);
    t.clock.now++;
    await t.harness.behavior.callRpc("items_reopen", { id: item.id });

    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(t.fetch).toHaveBeenCalledTimes(2);
    expect(await t.list()).toMatchObject([{ id: item.id, status: "open" }]);
  });

  it("keeps every decision of a reopened card with several decisions in the answer check", async () => {
    const t = await setupAnswers();
    const two = card();
    const decision = two.payload.data.decisions[0]!;
    two.payload.data.decisions = [decision, {
      ...decision, question: "Which region?", context: "x".repeat(30_000), suggested: null as unknown as number,
      options: [{ label: "EU", does: "e" }, { label: "US", does: "u" }],
    }];
    await t.harness.behavior.emitThreadEvent("interaction.pending", { thread: t.thread(threadId), interaction: two as never });
    const [item] = await t.list();
    t.clock.now++;
    t.fetch.mockResolvedValueOnce(Response.json({
      answers: [{ type: "predicate", name: `answered_${item!.id}`, probability: 0.9 }],
    }));
    await t.emit(t.append("Pick A, EU"));
    t.clock.now++;
    const reopened = (await t.harness.behavior.callRpc("items_reopen", { id: item!.id })) as Item;
    // The choices come first in the context; a long decision context is clipped after them.
    expect(reopened.context).toContain("- EU — e");
    expect(reopened.card?.decisions).toHaveLength(2);
    expect(reopened.options).toBeNull();

    // No card sync or cancel touches the detached card.
    const cancels = t.calls("threads.interactions.cancel").length;
    await t.harness.behavior.emitThreadEvent("interaction.pending", { thread: t.thread(threadId), interaction: card({ id: "pint_2", status: "resolved" }) as never });
    expect(t.calls("threads.interactions.cancel")).toHaveLength(cancels);
    expect(await t.list()).toMatchObject([{ id: item!.id, status: "open" }]);

    t.clock.now++;
    t.fetch.mockResolvedValueOnce(Response.json({
      answers: [{ type: "predicate", name: `answered_${item!.id}`, probability: 0.2 }],
    }));
    await t.emit(t.append("Use Pick A"));
    const body = JSON.parse(String(t.fetch.mock.calls.at(-1)![1]?.body));
    expect(JSON.parse(body.input).openItems[0].decisions).toEqual([
      { question: "Which database?", options: ["Pick A", "Pick B"] },
      { question: "Which region?", options: ["EU", "US"] },
    ]);
    // A reopened item answers as text, not through the cancelled card.
    await t.harness.behavior.callRpc("items_answer", { id: item!.id, text: "Pick A, EU" });
    expect(t.calls("threads.interactions.respond")).toHaveLength(0);
    expect(t.sentText()).toContain("Pick A, EU");
  });

  it("sends every decision of a card with several decisions", async () => {
    const t = await setupAnswers();
    const two = card();
    const decision = two.payload.data.decisions[0]!;
    two.payload.data.decisions = [decision, {
      ...decision, question: "Which region?", options: [{ label: "EU", does: "e" }, { label: "US", does: "u" }],
    }];
    await t.harness.behavior.emitThreadEvent("interaction.pending", { thread: t.thread(threadId), interaction: two as never });
    const [item] = await t.list();
    t.fetch.mockResolvedValueOnce(Response.json({
      answers: [{ type: "predicate", name: `answered_${item!.id}`, probability: 0.2 }],
    }));
    await t.emit(t.append("Use Pick A"));
    const body = JSON.parse(String(t.fetch.mock.calls[0]![1]?.body));
    expect(JSON.parse(body.input).openItems[0].decisions).toEqual([
      { question: "Which database?", options: ["Pick A", "Pick B"] },
      { question: "Which region?", options: ["EU", "US"] },
    ]);
    expect(body.questions[0].instructions).toContain("settles every one of them");
    expect(await t.list()).toHaveLength(1);
  });

  it("leaves the item open for unrelated user messages", async () => {
    const t = await setupAnswers();
    const item = await t.add("Which color should I use?");
    t.fetch.mockResolvedValueOnce(Response.json({
      answers: [{ type: "predicate", name: `answered_${item.id}`, probability: 0.1 }],
    }));
    await t.emit(t.append("What is the time?"));
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(await t.list()).toEqual([item]);
  });

  it("creates a detected item when the user posts and the turn ends at once", async () => {
    const t = await setupAnswers();
    await t.emit(t.append("Prepare the tag for printing."));
    const question = "Which color should I use for the tag?";
    t.detect.mockResolvedValueOnce(result({
      outcome: "asks",
      passTwoRan: true,
      asks: [{
        kind: "decide", question, excerpt: question,
        options: ["Blue", "Green"], recommendation: "Blue", context: null, repeatOfItemId: null,
      }],
    }));

    await t.idle(threadId, question);

    expect(await t.list()).toMatchObject([{ source: "detected", question }]);
    expect(t.pings()).toHaveLength(1);
  });

  it("ignores inbox replies and agent messages", async () => {
    const t = await setupAnswers();
    const item = await t.add("Which color should I use?");
    const other = await t.add("Which color should I use for the sidebar?");
    await t.harness.behavior.callRpc("items_answer", { id: item.id, text: "Blue" });
    t.append(t.sentText());
    t.append("Use green", { originPluginId: "inbox" });
    t.append("Use green", { senderThreadId: "thr_other" });
    t.append("Use green", { initiator: "agent" });
    await t.emit(t.append("[bb message from thread:thr_other]\nUse green"));
    expect(t.fetch).not.toHaveBeenCalled();
    expect(await t.list()).toEqual([other]);
  });

  it("makes no OpenAI or event history call without a key", async () => {
    const t = await setupAnswers({ openaiApiKey: "" });
    const item = await t.add("Which color should I use?");
    await t.emit(t.append("Use green"));
    expect(t.fetch).not.toHaveBeenCalled();
    expect(t.calls("threads.events.list")).toHaveLength(0);
    expect(await t.list()).toEqual([item]);
  });
});

describe("dismiss and reject", () => {
  const feedback = { feedbackThreadId: "thr_feedback" };
  async function toolItem(t: Awaited<ReturnType<typeof setup>>, question = "Check the dashboard later?") {
    await t.harness.behavior.callAgentTool(TOOL_NAME, { kind: "do", question }, { threadId: "thr_a" });
    return (await t.list()).find((item) => item.question === question)!;
  }

  it("dismisses every source with no message; a card is only cancelled", async () => {
    const t = await setup({ settings: { ...key, ...feedback } });
    const tool = await toolItem(t);
    t.detect.mockResolvedValueOnce(result({
      outcome: "asks",
      passTwoRan: true,
      asks: [{ kind: "approve", question: "Merge PR 3?", options: null, recommendation: null, context: null, excerpt: null, repeatOfItemId: null }],
    }));
    await t.idle("thr_b", "Merge PR 3?");
    await t.harness.behavior.emitThreadEvent("interaction.pending", { thread: t.thread("thr_c"), interaction: card({ threadId: "thr_c" }) as never });
    const items = await t.list();
    expect(items).toHaveLength(3);
    for (const item of items) {
      const closed = (await t.harness.behavior.callRpc("items_dismiss", { id: item.id })) as Item;
      expect(closed.closeReason).toBe("dismissed");
    }
    expect(tool.source).toBe("tool");
    expect(t.sends()).toHaveLength(0);
    expect(t.calls("threads.interactions.cancel")).toHaveLength(1);
  });

  it("rejects with a reason: stores an example, tells the source and the feedback thread", async () => {
    const t = await setup({ settings: feedback });
    const item = await toolItem(t);
    await expect(t.harness.behavior.callRpc("items_reject", { id: item.id, reason: " " })).rejects.toThrow();

    const closed = (await t.harness.behavior.callRpc("items_reject", {
      id: item.id,
      reason: "A tip, not an ask. Token sk-abcdef1234567890",
    })) as Item;
    expect(closed).toMatchObject({ status: "closed", closeReason: "rejected" });

    const { examples } = (await t.harness.behavior.callRpc("examples_list", null)) as {
      examples: { id: string; question: string; reason: string; source: string; kind: string }[];
    };
    expect(examples).toHaveLength(1);
    expect(examples[0]).toMatchObject({ question: "Check the dashboard later?", source: "tool", kind: "do" });
    expect(examples[0]!.reason).toBe("A tip, not an ask. Token [redacted]");

    expect(t.sends().map((send) => send.threadId)).toEqual(["thr_a", "thr_feedback"]);
    expect(t.sentText(0)).toContain(`[Inbox] The user rejected ${item.id} as not an inbox item`);
    expect(t.sentText(0)).toContain("Reason: A tip, not an ask.");
    expect(t.sentText(1)).toContain(`labeled example ${examples[0]!.id}`);
    expect(t.sentText(1)).toContain("@thread:thr_a");
  });

  it("masks a quoted JSON password in the stored excerpt", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool(
      TOOL_NAME,
      { kind: "do", question: "Log in?", context: '{"password": "x", "user": "ops"} token=demo,tail secret="a\\"b" pwd=one,token="two" password=\'demo\\\'' },
      { threadId: "thr_a" },
    );
    const [item] = await t.list();
    await t.harness.behavior.callRpc("items_reject", { id: item!.id, reason: "not an ask" });
    const { examples } = (await t.harness.behavior.callRpc("examples_list", null)) as { examples: { excerpt: string }[] };
    expect(examples[0]!.excerpt).toBe('{"password": [redacted]');
  });

  it("masks all text after a secret key, whatever the value format", () => {
    for (const input of [
      'password="line one\\\nline two"',
      "password=' token=abc\\",
      "password: 'demo''tail' user: ops",
      'password=one\\ two',
      "PASSWORD=one two",
      "https://example.test/?password=one,part=two",
    ]) {
      expect(redactSecrets(input)).toMatch(/^(?:https:\/\/example\.test\/\?)?(?:password|PASSWORD)(?:=|: )\[redacted\]$/);
    }
    expect(redactSecrets('[{"password":"one"},{"token": "two"}]')).toBe('[{"password":[redacted]');
    expect(redactSecrets("Deploy it. token: ")).toBe("Deploy it. token: ");
    expect(redactSecrets("password=\u00a0")).toBe("password=[redacted]");
    expect(redactSecrets('{"password"\r\n: "demo"}')).toBe('{"password"\r\n: [redacted]');
    expect(redactSecrets("pwd" + "😀".repeat(21) + "=demo")).not.toContain("demo");
    expect(redactSecrets("copy_glpat-ABCDEFGHIJKLMNOPQRSTUVWXYZ0.01.08abcdefg x")).toBe("copy_[redacted] x");
    expect(redactSecrets('["Bearer abc.sk-abcdefgh.xyz", "Bearer abc1234 x"]')).toBe('["Bearer [redacted]');
    expect(redactSecrets("a risk-assessment plan")).toBe("a risk-assessment plan");
    expect(redactSecrets("Bearer Bearer example123")).toBe("Bearer [redacted]");
    expect(redactSecrets("glpat-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.01.08abcdefg x")).toBe("[redacted] x");
    for (const input of ["api key: demo", "ACCESS_TOKEN=demo", "client_secret: demo", "DB_PASSWORD_HASH=demo", "Authorization: Basic demo", '{"passwordé":"demo"}', '{"password\\u005fhash":"demo"}', "https://example.test/?password%5Fhash=demo", "`token`: demo", "“token”: demo", "?token%3Ddemo"]) {
      expect(redactSecrets(input)).toMatch(/(?:[:=]|%3D) ?\[redacted\]$/);
    }
    expect(redactSecrets("Bearer\npassword=demo")).not.toContain("demo");
    expect(redactSecrets("Bearer\nabcdefgh1234")).toBe("Bearer\n[redacted]");
    expect(redactSecrets("https://example.test/?password=\u00a0demo")).toBe("https://example.test/?password=[redacted]");
  });

  it("stores no example when the card settled in its thread first", async () => {
    const t = await setup({ settings: feedback });
    await t.harness.behavior.emitThreadEvent("interaction.pending", { thread: t.thread("thr_a"), interaction: card() as never });
    const [item] = await t.list();
    t.harness.sdk.stub("threads.interactions.cancel", async () => {
      throw new Error("already resolved");
    });
    t.harness.sdk.stub("threads.interactions.get", async () => card({ status: "resolved" }));
    const closed = (await t.harness.behavior.callRpc("items_reject", { id: item!.id, reason: "noise" })) as Item;
    expect(closed.closeReason).toBe("card-settled");
    expect(((await t.harness.behavior.callRpc("examples_list", null)) as { examples: unknown[] }).examples).toEqual([]);
    expect(t.sends()).toHaveLength(0);
  });

  it("says in the CLI when a card settled before the reject", async () => {
    const t = await setup();
    await t.harness.behavior.emitThreadEvent("interaction.pending", { thread: t.thread("thr_a"), interaction: card() as never });
    const [item] = await t.list();
    t.harness.sdk.stub("threads.interactions.cancel", async () => {
      throw new Error("already resolved");
    });
    t.harness.sdk.stub("threads.interactions.get", async () => card({ status: "resolved" }));
    const run = await t.harness.behavior.runCli(["reject", item!.id, "--reason", "noise"]);
    expect(run.stdout).toBe(`${item!.id} had already closed (card-settled); no example stored.\n`);
  });

  it("says so when the feedback thread is not told, and keeps the rejection", async () => {
    const t = await setup({ settings: feedback });
    const item = await toolItem(t);
    t.harness.sdk.stub("threads.send", async ({ threadId }: { threadId: string }) => {
      if (threadId === "thr_feedback") throw new Error("thread is archived");
      return {};
    });
    await expect(t.harness.behavior.callRpc("items_reject", { id: item.id, reason: "noise" })).rejects.toThrow(
      /stored the example .*feedback thread thr_feedback/,
    );
    const stored = (await t.harness.behavior.callRpc("items_get", { id: item.id })) as Item;
    expect(stored.closeReason).toBe("rejected");
    expect(((await t.harness.behavior.callRpc("examples_list", null)) as { examples: unknown[] }).examples).toHaveLength(1);
  });

  it("tells only the feedback thread about a rejected detected item", async () => {
    const t = await setup({ settings: { ...key, ...feedback } });
    t.detect.mockResolvedValueOnce(result({
      outcome: "asks",
      passTwoRan: true,
      asks: [{ kind: "do", question: "Smoke test the site", options: null, recommendation: null, context: null, excerpt: "smoke test it", repeatOfItemId: null }],
    }));
    await t.idle("thr_b", "Later, smoke test it.");
    const [item] = await t.list();
    await t.harness.behavior.callRpc("items_reject", { id: item!.id, reason: "a future check" });
    expect(t.sends().map((send) => send.threadId)).toEqual(["thr_feedback"]);
  });

  it("feeds the newest examples, one per question and capped, to detection and agents", async () => {
    const t = await setup({ settings: key });
    for (let index = 0; index < 12; index++) {
      t.clock.now += 1000;
      const item = await toolItem(t, `Question ${index}?`);
      await t.harness.behavior.callRpc("items_reject", { id: item.id, reason: `reason ${index}` });
    }
    t.clock.now += 1000;
    const again = await toolItem(t, "Question 11?");
    await t.harness.behavior.callRpc("items_reject", { id: again.id, reason: "reason 11 again" });

    await t.idle("thr_z", "All done.");
    const examples = t.detect.mock.calls[0]![0].rejectedExamples!;
    expect(examples).toHaveLength(10);
    expect(examples[0]).toMatchObject({ question: "Question 11?", reason: "reason 11 again" });
    expect(examples.filter((example) => example.question === "Question 11?")).toHaveLength(1);
    expect(examples.at(-1)!.question).toBe("Question 2?");

    const instructions = t.harness.inspection.registrations.instructionProvider!({ threadId: "thr_new", projectId: "proj_1" })!;
    expect(instructions).toContain(INSTRUCTIONS);
    expect(instructions).toContain('The user rejected these inbox items. Do not send items like them:\n- do (tool): "Question 11?". Reason: reason 11 again');
    expect(instructions).not.toContain('"Question 1?"');

    // A live session keeps its first instructions, so the tool result carries
    // the examples once per thread, even after the provider ran again.
    const first = await t.harness.behavior.callAgentTool(TOOL_NAME, { kind: "do", question: "New one?" }, { threadId: "thr_new" });
    const second = await t.harness.behavior.callAgentTool(TOOL_NAME, { kind: "do", question: "Other one?" }, { threadId: "thr_new" });
    expect(JSON.stringify(first)).toContain("The user rejected these inbox items");
    expect(JSON.stringify(second)).not.toContain("The user rejected these inbox items");
  });

  it("dismisses, rejects, lists, and deletes examples from the CLI", async () => {
    const t = await setup();
    const first = await toolItem(t, "First?");
    const second = await toolItem(t, "Second?");
    expect((await t.harness.behavior.runCli(["dismiss", first.id])).stdout).toBe(`Dismissed ${first.id}.\n`);
    expect((await t.harness.behavior.runCli(["reject", second.id])).exitCode).not.toBe(0);
    const rejected = await t.harness.behavior.runCli(["reject", second.id, "--reason", "smoke test, please ignore", "--json"]);
    expect(JSON.parse(rejected.stdout)).toEqual({ id: second.id, status: "closed", closeReason: "rejected" });
    expect((await t.harness.behavior.runCli(["reject", second.id, "--reason", "again"])).exitCode).not.toBe(0);

    const [example] = JSON.parse((await t.harness.behavior.runCli(["examples", "list", "--json"])).stdout) as { id: string; reason: string }[];
    expect(example!.reason).toBe("smoke test, please ignore");
    expect((await t.harness.behavior.runCli(["examples", "delete", example!.id])).exitCode).toBe(0);
    expect((await t.harness.behavior.runCli(["examples", "list"])).stdout).toBe("No rejected examples.\n");
    expect((await t.harness.behavior.runCli(["examples", "delete", example!.id])).exitCode).not.toBe(0);
  });
});

describe("card mirror", () => {
  it("mirrors a pending card into one item with parsed fields", async () => {
    const t = await setup();
    const event = { thread: t.thread("thr_a"), interaction: card() as never };
    await t.harness.behavior.emitThreadEvent("interaction.pending", event);
    await t.harness.behavior.emitThreadEvent("interaction.pending", event);

    const items = await t.list();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      source: "card",
      kind: "decide",
      question: "Which database?",
      options: ["Pick A", "Pick B"],
      recommendation: "Pick B",
      threadTitle: "Thread thr_a",
      projectName: "Project",
      status: "open",
    });
    expect(items[0]!.context).toContain("We need one.");
    expect(items[0]!.context).toContain("[Doc](https://example.com)");
    expect(items[0]!.card?.interactionId).toBe("pint_1");
    expect(t.pings()).toHaveLength(1);
    expect(t.harness.realtimeSignals.at(-1)).toMatchObject({
      channel: ITEMS_CHANGED,
      payload: { openCount: 1, unreadCount: 1 },
    });
  });

  it("answers the card through threads.interactions.respond", async () => {
    const t = await setup();
    await t.harness.behavior.emitThreadEvent("interaction.pending", {
      thread: t.thread("thr_a"),
      interaction: card() as never,
    });
    const [item] = await t.list();

    const answered = (await t.harness.behavior.callRpc("items_answer", {
      id: item!.id,
      acceptRecommendation: true,
    })) as Item;

    expect(t.calls("threads.interactions.respond")[0]![0]).toEqual({
      threadId: "thr_a",
      interactionId: "pint_1",
      value: { answers: [{ option: 1 }] },
    });
    expect(answered).toMatchObject({
      status: "closed",
      closeReason: "answered",
      answer: "Decision 1 — Which database?: Pick B",
    });
  });

  it("closes with card-settled when the card settled outside the inbox", async () => {
    const t = await setup();
    await t.harness.behavior.emitThreadEvent("interaction.pending", {
      thread: t.thread("thr_a"),
      interaction: card() as never,
    });
    t.harness.sdk.stub("threads.interactions.get", async () =>
      card({
        status: "resolved",
        resolution: {
          kind: "plugin_submitted",
          description: { title: "Decided: Pick a database", detail: "- Decision 1 — Which database?: Pick A" },
        },
      }),
    );
    await t.idle("thr_a", null);

    const [item] = (await t.harness.behavior.callRpc("items_list", { includeClosed: true }) as { items: Item[] }).items;
    expect(item).toMatchObject({
      status: "closed",
      closeReason: "card-settled",
      answer: "- Decision 1 — Which database?: Pick A",
    });
  });

  it("closes with card-settled when respond fails on a settled card", async () => {
    const t = await setup();
    await t.harness.behavior.emitThreadEvent("interaction.pending", {
      thread: t.thread("thr_a"),
      interaction: card() as never,
    });
    const [item] = await t.list();
    t.harness.sdk.stub("threads.interactions.respond", async () => {
      throw new experimental_BbHttpError({ status: 409, code: "not_pending", body: null, message: "not pending" } as never);
    });
    t.harness.sdk.stub("threads.interactions.get", async () => card({ status: "interrupted" }));

    await expect(
      t.harness.behavior.callRpc("items_answer", { id: item!.id, answers: [{ option: 0 }] }),
    ).rejects.toThrow(/already settled/);
    const closed = (await t.harness.behavior.callRpc("items_get", { id: item!.id })) as Item;
    expect(closed).toMatchObject({ status: "closed", closeReason: "card-settled" });
  });

  it("reports no conflict when a network error hides a landed answer", async () => {
    const t = await setup();
    await t.harness.behavior.emitThreadEvent("interaction.pending", {
      thread: t.thread("thr_a"),
      interaction: card() as never,
    });
    const [item] = await t.list();
    t.harness.sdk.stub("threads.interactions.respond", async () => {
      throw new TypeError("fetch failed");
    });
    t.harness.sdk.stub("threads.interactions.get", async () => card({ status: "resolved" }));
    const closed = (await t.harness.behavior.callRpc("items_answer", {
      id: item!.id,
      answers: [{ option: 0 }],
    })) as Item;
    expect(closed).toMatchObject({ status: "closed", closeReason: "card-settled" });
  });

  it("keeps the item open when the cancel fails and the card still waits", async () => {
    const t = await setup();
    await t.harness.behavior.emitThreadEvent("interaction.pending", {
      thread: t.thread("thr_a"),
      interaction: card() as never,
    });
    const [item] = await t.list();
    t.harness.sdk.stub("threads.interactions.cancel", async () => {
      throw new Error("fetch failed");
    });
    await expect(t.harness.behavior.callRpc("items_dismiss", { id: item!.id })).rejects.toThrow();
    expect(await t.list()).toHaveLength(1);
  });
});

describe("races and archived threads", () => {
  it("sends one answer when two clients answer at once", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool(TOOL_NAME, { kind: "decide", question: "Ship?" }, { threadId: "thr_a" });
    const [item] = await t.list();
    let release!: () => void;
    t.harness.sdk.stub("threads.send", () => new Promise((resolve) => (release = () => resolve({}))));
    const first = t.harness.behavior.callRpc("items_answer", { id: item!.id, text: "Yes" });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    await expect(
      t.harness.behavior.callRpc("items_answer", { id: item!.id, text: "No" }),
    ).rejects.toThrow(/being handled/);
    release();
    expect(await first).toMatchObject({ status: "closed", answer: "Yes" });
    expect(t.calls("threads.send")).toHaveLength(1);
  });

  it("refuses bb inbox ask for an archived thread", async () => {
    const t = await setup();
    t.harness.sdk.stub("threads.get", async () => ({ ...t.thread("thr_a"), archivedAt: T0 }));
    const run = t.harness.behavior
      .runCli(["ask", "--kind", "do", "--question", "Late"], {
        threadId: "thr_a",
        signal: new AbortController().signal,
      })
      .then((out) => out.exitCode, () => 1);
    expect(await run).not.toBe(0);
    expect(await t.list()).toHaveLength(0);
  });

  it("adds no detected item when the thread was archived during detection", async () => {
    const t = await setup({ settings: { openaiApiKey: "sk-test" } });
    t.detect.mockImplementationOnce(async () => {
      await t.harness.behavior.emitThreadEvent("thread.archived", { thread: t.thread("thr_a") });
      return result({
        outcome: "asks",
        passTwoRan: true,
        asks: [
          { kind: "approve", question: "Merge?", options: null, recommendation: null, context: null, excerpt: null, repeatOfItemId: null },
        ],
      });
    });
    await t.idle("thr_a", "May I merge?");
    expect(t.detect).toHaveBeenCalledTimes(1);
    expect(await t.list()).toHaveLength(0);
    expect(t.pings()).toHaveLength(0);
  });
});

describe("inbox_ask", () => {
  it("creates an item and pings; a repeat bumps it without a ping", async () => {
    const t = await setup();
    const input = {
      kind: "approve",
      question: "Deploy to prod?",
      recommendation: "Yes",
      ref: "ENG-1",
    };
    const first = await t.harness.behavior.callAgentTool(TOOL_NAME, input, { threadId: "thr_a" });
    expect(String(first)).toMatch(/Added to the user's inbox as inb_[\w-]+/);
    expect(t.pings()).toEqual([
      expect.objectContaining({
        pluginId: PUSH_PLUGIN_ID,
        method: PUSH_METHOD,
        input: { title: "Inbox · Approve", body: "Deploy to prod?", threadId: "thr_a" },
      }),
    ]);

    t.clock.now += 5000;
    const second = await t.harness.behavior.callAgentTool(TOOL_NAME, input, { threadId: "thr_a" });
    expect(String(second)).toContain("asked 2 times");
    const items = await t.list();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ askCount: 2, lastAskedAt: T0 + 5000, source: "tool" });
    expect(t.pings()).toHaveLength(1);
  });

  it("uses the same project key across threads and returns the saved answer", async () => {
    const t = await setup();
    const input = {
      kind: "approve",
      key: "deploy-user:server-1",
      question: "May I create the deploy user on server 1?",
    } as const;
    await t.harness.behavior.callAgentTool(TOOL_NAME, input, { threadId: "thr_a" });
    const [item] = await t.list();
    const cliArgs = [
      "ask", "--kind", "approve", "--key", input.key, "--thread", "thr_b", "--json",
      "--question", "Approve adding the server 1 deployment account?",
    ];
    const bumped = await t.harness.behavior.runCli(cliArgs);
    expect(JSON.parse(bumped.stdout)).toMatchObject({
      status: "bumped", repeated: true, item: { id: item!.id, threadId: "thr_a", askCount: 2 },
    });
    expect(await t.list()).toMatchObject([{ id: item!.id, question: input.question }]);
    expect(t.pings()).toHaveLength(1);

    await t.harness.behavior.callRpc("items_answer", { id: item!.id, text: "Approved for server 1." });
    const fromTool = await t.harness.behavior.callAgentTool(
      TOOL_NAME, { ...input, question: "Can I set up the deployment account on host 1?" }, { threadId: "thr_b" },
    );
    expect(String(fromTool)).toContain(`already answered ${item!.id} in thread thr_a`);
    expect(String(fromTool)).toContain("Approved for server 1.");
    const fromCli = await t.harness.behavior.runCli(cliArgs);
    expect(JSON.parse(fromCli.stdout)).toMatchObject({
      status: "answered", repeated: true, item: { id: item!.id, status: "closed" },
      answer: "Approved for server 1.",
    });
    expect(await t.list()).toEqual([]);
    expect(t.pings()).toHaveLength(1);
    expect(t.sends()).toHaveLength(1);

    await t.harness.behavior.callAgentTool(
      TOOL_NAME, { ...input, key: "deploy-user:server-2" }, { threadId: "thr_b" },
    );
    expect(await t.list()).toMatchObject([{ threadId: "thr_b", askCount: 1 }]);

    t.clock.now += 8 * 86_400_000;
    await t.harness.behavior.callAgentTool(TOOL_NAME, input, { threadId: "thr_b" });
    expect(await t.list()).toHaveLength(2);
  });

  it("sends the answer to the thread and closes the item", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool(
      TOOL_NAME,
      { kind: "decide", question: "Which name?", ref: "ENG-2" },
      { threadId: "thr_a" },
    );
    const [item] = await t.list();
    const closed = (await t.harness.behavior.callRpc("items_answer", { id: item!.id, text: "Call it Atlas" })) as Item;

    expect(t.sends()[0]).toMatchObject({ threadId: "thr_a", mode: "auto" });
    expect(t.sentText()).toBe(`[Inbox] Answer to ${item!.id} (ref: ENG-2): Which name?\n\nCall it Atlas`);
    expect(closed).toMatchObject({ status: "closed", closeReason: "answered", answer: "Call it Atlas" });
  });

  it("sends pasted images after the text as localImage input", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool(TOOL_NAME, { kind: "decide", question: "Which layout?" }, { threadId: "thr_a" });
    const [item] = await t.list();
    const images = [
      { path: ".bb/attachments/a.png", name: "a.png" },
      { path: ".bb/attachments/b.png", name: "b.png" },
    ];
    const closed = (await t.harness.behavior.callRpc("items_answer", { id: item!.id, text: "Like this", images })) as Item;

    expect(t.sends()[0]!.input).toEqual([
      { type: "text", text: `[Inbox] Answer to ${item!.id}: Which layout?\n\nLike this`, mentions: [] },
      { type: "localImage", path: ".bb/attachments/a.png" },
      { type: "localImage", path: ".bb/attachments/b.png" },
    ]);
    expect(closed.answer).toBe("Like this\n\n(2 images: a.png, b.png)");
  });

  it("sends images with no text, and refuses an empty reply", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool(TOOL_NAME, { kind: "decide", question: "Which layout?" }, { threadId: "thr_a" });
    const [item] = await t.list();
    await expect(t.harness.behavior.callRpc("items_answer", { id: item!.id })).rejects.toThrow();
    expect(t.sends()).toHaveLength(0);

    const images = [{ path: ".bb/attachments/a.png", name: "a.png" }];
    const closed = (await t.harness.behavior.callRpc("items_answer", { id: item!.id, images })) as Item;
    expect(t.sends()[0]!.input).toEqual([
      { type: "text", text: `[Inbox] Answer to ${item!.id}: Which layout?`, mentions: [] },
      { type: "localImage", path: ".bb/attachments/a.png" },
    ]);
    expect(closed.answer).toBe("(1 image: a.png)");
  });

  it("answers a card with text and sends its images in a second message", async () => {
    const t = await setup();
    await t.harness.behavior.emitThreadEvent("interaction.pending", { thread: t.thread("thr_a"), interaction: card() as never });
    const [item] = await t.list();
    const images = [{ path: ".bb/attachments/a.png", name: "a.png" }];
    const closed = (await t.harness.behavior.callRpc("items_answer", {
      id: item!.id,
      answers: [{ text: "Neither, see image" }],
      images,
    })) as Item;

    expect(t.calls("threads.interactions.respond")[0]![0]).toMatchObject({
      value: { answers: [{ text: "Neither, see image" }] },
    });
    expect(t.sends()[0]!.input).toEqual([
      { type: "text", text: `[Inbox] Images for the answer to ${item!.id}: Which database?`, mentions: [] },
      { type: "localImage", path: ".bb/attachments/a.png" },
    ]);
    expect(closed).toMatchObject({ status: "closed", closeReason: "answered" });
    expect(closed.answer).toContain("(1 image: a.png)");
  });

  it("lets an answer close its card when a sync read was in flight", async () => {
    const t = await setup();
    await t.harness.behavior.emitThreadEvent("interaction.pending", { thread: t.thread("thr_a"), interaction: card() as never });
    const [item] = await t.list();
    let release!: () => void;
    t.harness.sdk.stub("threads.interactions.get", () =>
      new Promise((resolve) => (release = () => resolve(card({ status: "resolved" })))),
    );
    let sent!: () => void;
    t.harness.sdk.stub("threads.send", () => new Promise((resolve) => (sent = () => resolve({}))));
    const sync = t.idle("thr_a", null);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const answer = t.harness.behavior.callRpc("items_answer", {
      id: item!.id,
      answers: [{ text: "Neither" }],
      images: [{ path: "a.png", name: "a.png" }],
    });
    await vi.waitFor(() => expect(sent).toBeTypeOf("function"));
    release();
    await sync;
    sent();
    expect(await answer).toMatchObject({ closeReason: "answered" });
  });

  it("says so when a card's images fail after its answer", async () => {
    const t = await setup();
    await t.harness.behavior.emitThreadEvent("interaction.pending", { thread: t.thread("thr_a"), interaction: card() as never });
    const [item] = await t.list();
    t.harness.sdk.stub("threads.send", async () => {
      throw new Error("upload missing");
    });
    await expect(
      t.harness.behavior.callRpc("items_answer", {
        id: item!.id,
        answers: [{ text: "Neither" }],
        images: [{ path: "a.png", name: "a.png" }],
      }),
    ).rejects.toThrow(/card is answered, but its images were not sent/);
    expect(await t.list()).toEqual([]);
  });

  it("refuses an image path outside the project attachments", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool(TOOL_NAME, { kind: "decide", question: "Which layout?" }, { threadId: "thr_a" });
    const [item] = await t.list();
    for (const path of ["/etc/passwd", "../secret.png", "a/../../b.png", "C:\\x.png", "file:///x.png", "sub\\x.png"]) {
      await expect(
        t.harness.behavior.callRpc("items_answer", { id: item!.id, images: [{ path, name: "x.png" }] }),
      ).rejects.toThrow();
    }
    expect(t.sends()).toHaveLength(0);
    await t.harness.behavior.callRpc("items_answer", {
      id: item!.id,
      images: [{ path: "shot-1796055577663-n0ixdw.png", name: "shot.png" }],
    });
    expect(t.sends()).toHaveLength(1);
  });

  it("hands an item to the parent thread", async () => {
    const t = await setup({ parents: { thr_child: "thr_parent" } });
    await t.harness.behavior.callAgentTool(TOOL_NAME, { kind: "do", question: "Rotate the key" }, { threadId: "thr_child" });
    const [item] = await t.list();
    const closed = (await t.harness.behavior.callRpc("items_hand_to_parent", { id: item!.id, note: "you do it" })) as Item;
    expect(t.sends()[0]).toMatchObject({ threadId: "thr_parent" });
    expect(t.sentText()).toContain("@thread:thr_child");
    expect(closed.closeReason).toBe("handed");
  });

  it("closes a thread's items when the thread is archived", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool(TOOL_NAME, { kind: "do", question: "Rotate the key" }, { threadId: "thr_a" });
    await t.harness.behavior.emitThreadEvent("thread.archived", { thread: t.thread("thr_a") });
    expect(await t.list()).toHaveLength(0);
  });
});

describe("source message", () => {
  const message = (seq: number, createdAt: number, extra: Record<string, unknown> = {}): MessageEventRow => ({
    seq, createdAt, type: "item/completed", data: { item: { type: "agentMessage" }, ...extra },
  });
  const turn = (seq: number, createdAt: number): MessageEventRow => ({ seq, createdAt, type: "turn/started", data: {} });
  const tool = (seq: number, createdAt: number): MessageEventRow => ({
    seq, createdAt, type: "item/completed", data: { item: { type: "toolCall" } },
  });
  /** Rows oldest first in the test, newest first as events.list returns them. */
  const pick = (rows: MessageEventRow[], at: number) => pickMessageSeq([...rows].reverse(), at);

  it("picks the agent's last message in the ask's turn, which bb can reveal", () => {
    expect(pick([message(5, 50), turn(10, 100), message(12, 120), tool(14, 140), message(20, 200)], 130)).toBe(20);
    expect(pick([message(5, 50), turn(10, 100), message(20, 200), message(25, 250), turn(30, 300), message(32, 320)], 130))
      .toBe(25);
  });

  it("picks the message before the ask when the turn ends with the ask", () => {
    expect(pick([message(5, 50), turn(10, 100), message(12, 120), tool(14, 140)], 130)).toBe(12);
    expect(pick([message(5, 50), turn(10, 100)], 130)).toBeNull();
  });

  it("skips a sub-agent's message", () => {
    expect(pick([turn(10, 100), message(12, 120), message(13, 125, { parentToolCallId: "t1" })], 130)).toBe(12);
  });

  it("points a tool ask at its turn's message when the thread goes idle", async () => {
    const t = await setup();
    const rows: MessageEventRow[] = [turn(10, T0 - 100)];
    t.harness.sdk.stub("threads.events.list", async ({ limit }) => {
      // The bb server refuses a limit over 100.
      if (Number(limit) > 100) throw new Error("Thread event limit cannot exceed 100");
      return [...rows].reverse() as never;
    });
    await t.harness.behavior.callAgentTool(TOOL_NAME, { kind: "do", question: "Rotate the key" }, { threadId: "thr_a" });
    expect((await t.list())[0]!.messageSeq).toBeNull();

    rows.push(message(14, T0 + 10));
    await t.idle("thr_a", "Please rotate the key.");
    expect((await t.list())[0]!.messageSeq).toBe(14);
  });

  it("marks an ask whose turn has no agent message, so it is not looked up again", async () => {
    const t = await setup();
    t.harness.sdk.stub("threads.events.list", async () => [turn(10, T0 - 100)] as never);
    await t.harness.behavior.callAgentTool(TOOL_NAME, { kind: "do", question: "Rotate the key" }, { threadId: "thr_a" });
    await t.idle("thr_a", null);
    await t.idle("thr_a", null);
    expect((await t.list())[0]!.messageSeq).toBe(-1);
    expect(t.calls("threads.events.list")).toHaveLength(1);
  });

  it("points a detected item at the reply it came from, not at a later turn", async () => {
    const t = await setup({ settings: { openaiApiKey: "sk-test-key" } });
    // Newest first: a new turn started while detection ran.
    t.harness.sdk.stub("threads.events.list", async () =>
      [message(30, T0 + 50), turn(25, T0 + 20), message(22, T0 - 10), turn(10, T0 - 100)] as never);
    t.detect.mockImplementationOnce(async () => {
      t.clock.now += 100;
      return result({
        outcome: "asks",
        passTwoRan: true,
        asks: [{
          kind: "approve", question: "May I merge?", options: null,
          recommendation: null, context: null, excerpt: null, repeatOfItemId: null,
        }],
      });
    });
    await t.idle("thr_a", "May I merge?");
    expect((await t.list())[0]).toMatchObject({ source: "detected", messageSeq: 22 });
  });

  it("reads older pages until it reaches the ask's turn", async () => {
    const t = await setup();
    // Oldest first: the ask's turn, the agent's message, then 150 tool results.
    const rows: MessageEventRow[] = [turn(1, T0 - 100), message(2, T0 - 50)];
    for (let seq = 3; seq < 153; seq++) rows.push(tool(seq, T0 + seq));
    t.harness.sdk.stub("threads.events.list", async ({ limit, beforeSeq }) =>
      rows.filter((row) => beforeSeq === undefined || row.seq < Number(beforeSeq))
        .reverse().slice(0, Number(limit)) as never);
    await t.harness.behavior.callAgentTool(TOOL_NAME, { kind: "do", question: "Rotate the key" }, { threadId: "thr_a" });
    await t.idle("thr_a", null);
    expect((await t.list())[0]!.messageSeq).toBe(2);
    expect(t.calls("threads.events.list")).toHaveLength(2);
  });

  it("does not guess when the events do not reach back to the ask", () => {
    expect(pickMessageSeq([message(40, 400), message(35, 350)], 130)).toBeNull();
  });

  it("skips a sub-agent's turn start", () => {
    expect(pick([turn(10, 100), message(12, 120), { ...turn(13, 125), data: { parentToolCallId: "t1" } }], 130)).toBe(12);
  });
});

describe("detection", () => {

  it("logs a turn with no ask and creates nothing", async () => {
    const t = await setup({ settings: key });
    await t.idle("thr_a", "All done.");
    expect(t.detect).toHaveBeenCalledWith(
      { threadId: "thr_a", reply: "All done.", openItems: [], rejectedExamples: [] },
      expect.anything(),
    );
    expect(await t.list()).toHaveLength(0);
    const rows = JSON.parse((await t.harness.behavior.runCli(["detections", "--json"])).stdout);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ threadId: "thr_a", outcome: "no-ask", passTwoRan: false });
  });

  it("keeps a tool item's question on a detected repeat, so inbox_ask still matches it", async () => {
    const t = await setup({ settings: key });
    const input = { kind: "approve", question: "May I merge PR 12?" };
    await t.harness.behavior.callAgentTool(TOOL_NAME, input, { threadId: "thr_a" });
    const [tool] = await t.list();
    t.detect.mockResolvedValueOnce(result({
      outcome: "asks",
      passTwoRan: true,
      asks: [{
        kind: "approve", question: "May I merge PR 12 (the login fix)?", options: null,
        recommendation: null, context: null, excerpt: null, repeatOfItemId: tool!.id,
      }],
    }));
    await t.idle("thr_a", "Again: may I merge PR 12?");
    expect((await t.list())[0]).toMatchObject({ id: tool!.id, question: "May I merge PR 12?", askCount: 2 });

    await t.harness.behavior.callAgentTool(TOOL_NAME, input, { threadId: "thr_a" });
    expect(await t.list()).toEqual([expect.objectContaining({ id: tool!.id, askCount: 3 })]);
    expect(t.pings()).toHaveLength(1);
  });

  it("creates a new ask, bumps a repeat, and resolves an item", async () => {
    const t = await setup({ settings: key });
    const ask = {
      kind: "approve" as const,
      question: "May I merge PR 12?",
      options: null,
      recommendation: "Merge",
      context: null,
      excerpt: "CI is green. May I merge PR 12?",
      repeatOfItemId: null,
    };
    t.detect.mockResolvedValueOnce(result({ outcome: "asks", passTwoRan: true, asks: [ask] }));
    await t.idle("thr_a", "May I merge PR 12?");
    const [created] = await t.list();
    expect(created).toMatchObject({
      source: "detected",
      kind: "approve",
      question: "May I merge PR 12?",
      excerpt: "CI is green. May I merge PR 12?",
      askCount: 1,
    });
    expect(t.pings()).toHaveLength(1);

    t.detect.mockResolvedValueOnce(
      result({
        outcome: "asks",
        passTwoRan: true,
        asks: [{ ...ask, question: "May I merge PR 12 (the login fix)?", repeatOfItemId: created!.id }],
      }),
    );
    await t.idle("thr_a", "Again: may I merge PR 12?");
    expect(t.detect.mock.calls[1]![0].openItems).toEqual([
      expect.objectContaining({ id: created!.id, source: "detected", askCount: 1 }),
    ]);
    const [repeated] = await t.list();
    expect(repeated).toMatchObject({ id: created!.id, askCount: 2, question: "May I merge PR 12 (the login fix)?" });
    expect(t.pings()).toHaveLength(1);

    t.detect.mockResolvedValueOnce(result({ outcome: "resolved-only", resolvedItemIds: [created!.id] }));
    await t.idle("thr_a", "Merged it myself after all.");
    expect(await t.list()).toHaveLength(0);
    const closed = (await t.harness.behavior.callRpc("items_get", { id: created!.id })) as Item;
    expect(closed.closeReason).toBe("resolved");
  });

  it("is off without a key: no detector, status disabled", async () => {
    const t = await setup();
    await t.idle("thr_a", "Should I deploy?");
    expect(t.createDetector).not.toHaveBeenCalled();
    expect(t.detect).not.toHaveBeenCalled();
    const status = (await t.harness.behavior.callRpc("status", null)) as { detection: unknown };
    expect(status.detection).toEqual({ enabled: false, reason: "no OpenAI API key set", model: "gpt-6-luna" });
    const cli = JSON.parse((await t.harness.behavior.runCli(["status", "--json"])).stdout);
    expect(cli.detection.enabled).toBe(false);
  });

  it("skips a child thread and an empty reply", async () => {
    const t = await setup({ settings: key, parents: { thr_child: "thr_parent" } });
    await t.idle("thr_child", "Report for the parent.");
    await t.idle("thr_a", "   ");
    expect(t.detect).not.toHaveBeenCalled();
  });
});

describe("CLI", () => {
  it("sends one Inbox navigation signal without a thread", async () => {
    const t = await setup();
    const before = t.harness.realtimeSignals.length;
    const result = await t.harness.behavior.runCli(["open", "--json"]);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true });
    expect(t.harness.realtimeSignals.slice(before)).toEqual([
      { channel: "open-inbox", payload: null },
    ]);
  });

  it("lists open items as cliItemSchema JSON; --all adds snoozed", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool(TOOL_NAME, { kind: "do", question: "One" }, { threadId: "thr_a" });
    const ask = await t.harness.behavior.runCli(
      ["ask", "--kind", "decide", "--question", "Two", "--option", "A", "--option", "B", "--json"],
      { threadId: "thr_b", signal: new AbortController().signal },
    );
    expect(ask.exitCode).toBe(0);
    const snoozeId = JSON.parse(ask.stdout).item.id as string;
    await t.harness.behavior.callRpc("items_snooze", { id: snoozeId, until: T0 + 3_600_000 });

    const open = JSON.parse((await t.harness.behavior.runCli(["list", "--json"])).stdout) as unknown[];
    expect(open).toHaveLength(1);
    for (const row of open) {
      expect(Object.keys(row as object).sort()).toEqual(Object.keys(cliItemSchema.shape).sort());
      expect(cliItemSchema.strict().parse(row)).toEqual(row);
    }
    expect(open[0]).toMatchObject({ question: "One", status: "open", createdAt: new Date(T0).toISOString() });

    const all = JSON.parse((await t.harness.behavior.runCli(["list", "--all", "--json"])).stdout) as { status: string }[];
    expect(all.map((row) => row.status).sort()).toEqual(["open", "snoozed"]);
  });

  it("refuses ask without a thread and closes by id", async () => {
    const t = await setup();
    const noThread = await t.harness.behavior.runCli(["ask", "--kind", "do", "--question", "X"]);
    expect(noThread.exitCode).not.toBe(0);
    expect(noThread.stderr).toContain("--thread");

    await t.harness.behavior.runCli(["ask", "--kind", "do", "--question", "X", "--thread", "thr_a"]);
    const [item] = await t.list();
    const closed = await t.harness.behavior.runCli(["close", item!.id, "--json"]);
    expect(JSON.parse(closed.stdout)).toEqual({ id: item!.id, status: "closed", closeReason: "closed" });
    expect((await t.harness.behavior.runCli(["close", "inb_missing"])).exitCode).not.toBe(0);
  });
});

describe("items_list thread filter", () => {
  it("returns only the requested thread's items, with closed items when asked", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool(TOOL_NAME, { kind: "decide", question: "Open A?" }, { threadId: "thr_a" });
    await t.harness.behavior.callAgentTool(TOOL_NAME, { kind: "do", question: "Closed A?" }, { threadId: "thr_a" });
    await t.harness.behavior.callAgentTool(TOOL_NAME, { kind: "approve", question: "Open B?" }, { threadId: "thr_b" });

    const allOpen = await t.list();
    const closedA = allOpen.find((item) => item.question === "Closed A?")!;
    await t.harness.behavior.callRpc("items_done", { id: closedA.id });

    const liveA = (await t.harness.behavior.callRpc("items_list", { threadId: "thr_a" })) as { items: Item[] };
    expect(liveA.items.map((item) => item.question)).toEqual(["Open A?"]);

    const withClosedA = (await t.harness.behavior.callRpc("items_list", {
      threadId: "thr_a",
      includeClosed: true,
    })) as { items: Item[]; hasMoreClosed?: boolean };
    expect(withClosedA.items.map((item) => [item.question, item.status])).toEqual([
      ["Open A?", "open"],
      ["Closed A?", "closed"],
    ]);
    expect(withClosedA.hasMoreClosed).toBe(false);

    // Add a second closed item on thr_a and check closedLimit + hasMoreClosed.
    await t.harness.behavior.callAgentTool(TOOL_NAME, { kind: "do", question: "Closed A2?" }, { threadId: "thr_a" });
    const secondClosed = (await t.list()).find((item) => item.question === "Closed A2?")!;
    await t.harness.behavior.callRpc("items_done", { id: secondClosed.id });

    const pagedA = (await t.harness.behavior.callRpc("items_list", {
      threadId: "thr_a",
      includeClosed: true,
      closedLimit: 1,
    })) as { items: Item[]; hasMoreClosed?: boolean };
    expect(pagedA.items.filter((item) => item.status === "closed")).toHaveLength(1);
    expect(pagedA.hasMoreClosed).toBe(true);

    const liveB = (await t.harness.behavior.callRpc("items_list", { threadId: "thr_b" })) as { items: Item[] };
    expect(liveB.items.map((item) => item.question)).toEqual(["Open B?"]);
  });
});

describe("Home RPC (home_*)", () => {
  type Overview = {
    open: { id: string; readAt: number | null }[];
    snoozed: { id: string }[];
    closed: { id: string }[];
    snoozedCount: number;
    detection: { enabled: boolean };
  };
  async function ask(t: Awaited<ReturnType<typeof setup>>, question: string, kind = "do") {
    await t.harness.behavior.callAgentTool(TOOL_NAME, { kind, question }, { threadId: "thr_a" });
    return (await t.list()).find((item) => item.question === question)!;
  }
  const overview = async (t: Awaited<ReturnType<typeof setup>>) =>
    (await t.harness.behavior.callRpc("home_overview", null)) as Overview;
  const refusal = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (error: unknown) => (error as Error).message,
    );

  it("shows open, snoozed, and recently closed items from the store", async () => {
    const t = await setup();
    const first = await ask(t, "First?");
    const second = await ask(t, "Second?");
    const third = await ask(t, "Third?");
    t.clock.now += 1_000;
    expect(await t.harness.behavior.callRpc("home_snooze", { id: second.id, until: T0 + 3_600_000 })).toEqual({ ok: true });
    expect(await t.harness.behavior.callRpc("home_done", { id: third.id })).toEqual({ ok: true });
    expect(await t.harness.behavior.callRpc("home_mark_read", { id: first.id })).toEqual({ ok: true });

    const view = await overview(t);
    expect(view.open.map((item) => item.id)).toEqual([first.id]);
    expect(view.open[0]!.readAt).toBe(T0 + 1_000);
    expect(view.snoozed.map((item) => item.id)).toEqual([second.id]);
    expect(view.closed.map((item) => item.id)).toEqual([third.id]);
    expect(view.detection.enabled).toBe(false);

    // Waking puts it back; a Home write sends the same "items-changed" signal.
    const signals = t.harness.realtimeSignals.length;
    expect(await t.harness.behavior.callRpc("home_unsnooze", { id: second.id })).toEqual({ ok: true });
    expect((await overview(t)).open.map((item) => item.id).sort()).toEqual([first.id, second.id].sort());
    expect(t.harness.realtimeSignals.length).toBeGreaterThan(signals);
    expect(t.harness.realtimeSignals.at(-1)).toMatchObject({ channel: ITEMS_CHANGED });
  });

  it("answers, dismisses, and rejects as the items_* twins do", async () => {
    const t = await setup();
    const decide = await ask(t, "Pick one?", "decide");
    const gone = await ask(t, "Gone?");
    const noise = await ask(t, "Noise?");
    await t.harness.behavior.callRpc("home_answer", { id: decide.id, text: "Option B" });
    await t.harness.behavior.callRpc("home_dismiss", { id: gone.id });
    await t.harness.behavior.callRpc("home_reject", { id: noise.id, reason: "a status line" });

    const all = (await t.harness.behavior.callRpc("items_list", { includeClosed: true })) as { items: Item[] };
    const byId = new Map(all.items.map((item) => [item.id, item]));
    expect(byId.get(decide.id)).toMatchObject({ status: "closed", closeReason: "answered", answer: "Option B" });
    expect(byId.get(gone.id)).toMatchObject({ status: "closed", closeReason: "dismissed" });
    expect(byId.get(noise.id)).toMatchObject({ status: "closed", closeReason: "rejected" });
    expect(t.sentText(0)).toContain("Option B");
  });

  it("resolves several items at once with no message and one log row each", async () => {
    const t = await setup();
    const one = await ask(t, "One?");
    const two = await ask(t, "Two?");
    const done = await ask(t, "Done already?");
    const keep = await ask(t, "Keep?");
    await t.harness.behavior.callRpc("home_done", { id: done.id });
    const sent = t.sends().length;

    expect(await t.harness.behavior.callRpc("home_dismiss_many", { ids: [one.id, two.id, done.id, "inb_missing"] }))
      .toEqual({ resolved: 2, failed: [] });
    expect(t.sends()).toHaveLength(sent);
    const view = await overview(t);
    expect(view.open.map((item) => item.id)).toEqual([keep.id]);
    const rows = JSON.parse((await t.harness.behavior.runCli(["log", "--action", "resolved", "--json"])).stdout) as Array<{ itemId: string }>;
    expect(rows.map((row) => row.itemId).sort()).toEqual([one.id, two.id].sort());
  });

  it("logs resolved and rejected items, sends no thread message for a resolve, and lists both", async () => {
    const t = await setup();
    const gone = await ask(t, "Gone?");
    const noise = await ask(t, "Noise?");
    const before = t.sends.length;
    await t.harness.behavior.callRpc("home_dismiss", { id: gone.id });
    expect(t.sends.length).toBe(before);
    await t.harness.behavior.callRpc("home_reject", { id: noise.id, reason: "a status line" });

    const rows = JSON.parse((await t.harness.behavior.runCli(["log", "--json"])).stdout) as Array<Record<string, unknown>>;
    expect(rows.map((row) => [row.action, row.itemId, row.reason])).toEqual([
      ["rejected", noise.id, "a status line"],
      ["resolved", gone.id, null],
    ]);
    expect(rows[1]).toMatchObject({ question: "Gone?", source: "tool", threadId: gone.threadId });
    const only = JSON.parse((await t.harness.behavior.runCli(["log", "--action", "resolved", "--json"])).stdout);
    expect(only).toHaveLength(1);
    expect((await t.harness.behavior.runCli(["log", "--action", "x"])).exitCode).not.toBe(0);
    expect((await t.harness.behavior.runCli(["log"])).stdout).toContain("resolved");
  });

  it("steers the thread and closes the item as answered", async () => {
    const t = await setup();
    const item = await ask(t, "Pick a host?", "decide");
    expect(await t.harness.behavior.callRpc("home_steer", { id: item.id, text: "  Use the cheaper one.  " })).toEqual({ ok: true });
    expect(t.sentText()).toBe(`[Inbox] Steer on ${item.id}: Pick a host?\n\nUse the cheaper one.`);
    expect((await overview(t)).open.map((open) => open.id)).toEqual([]);
    const all = (await t.harness.behavior.callRpc("items_list", { includeClosed: true })) as { items: Item[] };
    expect(all.items.find((i) => i.id === item.id)).toMatchObject({
      status: "closed",
      closeReason: "answered",
      answer: "Use the cheaper one.",
    });
  });

  it("refuses an empty steer and keeps the item open when delivery fails", async () => {
    const t = await setup();
    const item = await ask(t, "Pick a host?", "decide");
    expect(await refusal(t.harness.behavior.callRpc("home_steer", { id: item.id, text: "   " }))).not.toBeNull();
    expect((await overview(t)).open.map((open) => open.id)).toEqual([item.id]);
    t.harness.sdk.stub("threads.send", async () => {
      throw new Error("thread is archived");
    });
    await expect(t.harness.behavior.callRpc("home_steer", { id: item.id, text: "Go" })).rejects.toThrow();
    expect((await overview(t)).open.map((open) => open.id)).toEqual([item.id]);
  });

  it("cancels the pending card when a steer closes its item", async () => {
    const t = await setup();
    await t.harness.behavior.emitThreadEvent("interaction.pending", {
      thread: t.thread("thr_a"),
      interaction: card() as never,
    });
    const [item] = await t.list();
    const cancel = vi.fn(async () => ({}));
    t.harness.sdk.stub("threads.interactions.cancel", cancel);
    await t.harness.behavior.callRpc("home_steer", { id: item!.id, text: "Do B" });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(await t.list()).toHaveLength(0);
  });

  it("closes without a message, and hands an item to the parent thread", async () => {
    const t = await setup({ parents: { thr_a: "thr_parent" } });
    const quiet = await ask(t, "Handled elsewhere?", "approve");
    const handed = await ask(t, "Parent decides?", "decide");
    const sent = t.sends().length;
    expect(await t.harness.behavior.callRpc("home_close", { id: quiet.id })).toEqual({ ok: true });
    expect(t.sends()).toHaveLength(sent);
    expect(await t.harness.behavior.callRpc("home_hand_to_parent", { id: handed.id })).toEqual({ ok: true });
    expect((t.sends().at(-1) as { threadId: string }).threadId).toBe("thr_parent");

    const all = (await t.harness.behavior.callRpc("items_list", { includeClosed: true })) as { items: Item[] };
    const byId = new Map(all.items.map((one) => [one.id, one]));
    expect(byId.get(quiet.id)).toMatchObject({ status: "closed", closeReason: "closed" });
    expect(byId.get(handed.id)).toMatchObject({ status: "closed", closeReason: "handed" });
    expect(await refusal(t.harness.behavior.callRpc("home_close", { id: quiet.id }))).toMatch(/already closed/);
  });

  it("cancels a decision card on Done, so its thread does not wait", async () => {
    const t = await setup();
    await t.harness.behavior.emitThreadEvent("interaction.pending", { thread: t.thread("thr_c"), interaction: card({ threadId: "thr_c" }) as never });
    const [item] = await t.list();
    expect(await t.harness.behavior.callRpc("home_close", { id: item!.id })).toEqual({ ok: true });
    expect(t.calls("threads.interactions.cancel")).toHaveLength(1);
    expect(t.sends()).toHaveLength(0);
    const all = (await t.harness.behavior.callRpc("items_list", { includeClosed: true })) as { items: Item[] };
    expect(all.items[0]).toMatchObject({ status: "closed", closeReason: "closed" });
  });

  it("reads the thread's newest agent messages for the timeline, oldest first", async () => {
    const t = await setup();
    const item = await ask(t, "Timeline?");
    const agent = (seq: number, text: string, extra: Record<string, unknown> = {}) => ({
      seq, createdAt: T0 + seq, type: "item/completed", data: { item: { type: "agentMessage", text }, ...extra },
    });
    const rows = [
      agent(1, "First"),
      { seq: 2, createdAt: T0 + 2, type: "item/completed", data: { item: { type: "toolCall" } } },
      agent(3, "A sub-agent", { parentToolCallId: "t1" }),
      agent(4, "   "),
      ...Array.from({ length: 9 }, (_, n) => agent(10 + n, `Message ${n}`)),
    ];
    t.harness.sdk.stub("threads.events.list", async () => [...rows].reverse() as never);
    const { messages } = (await t.harness.behavior.callRpc("home_timeline", { id: item.id })) as {
      messages: { seq: number; text: string }[];
    };
    expect(messages.map((message) => message.seq)).toEqual([11, 12, 13, 14, 15, 16, 17, 18]);
    expect(messages[0]!.text).toBe("Message 1");

    t.harness.sdk.stub("threads.events.list", async () => {
      throw new Error("down");
    });
    expect(await t.harness.behavior.callRpc("home_timeline", { id: item.id })).toEqual({ messages: [] });
    expect(await refusal(t.harness.behavior.callRpc("home_timeline", { id: "inb_missing" }))).toMatch(/no inbox item/);
  });

  it("refuses an answer with no choice or two, and a snooze into the past", async () => {
    const t = await setup();
    const item = await ask(t, "Pick?", "decide");
    expect(await refusal(t.harness.behavior.callRpc("home_answer", { id: item.id }))).toMatch(/exactly one/);
    expect(
      await refusal(t.harness.behavior.callRpc("home_answer", { id: item.id, text: "A", acceptRecommendation: true })),
    ).toMatch(/exactly one/);
    expect(await refusal(t.harness.behavior.callRpc("home_snooze", { id: item.id, until: T0 - 1 }))).toMatch(/future/);
    expect((await overview(t)).open.map((open) => open.id)).toEqual([item.id]);
  });
});
