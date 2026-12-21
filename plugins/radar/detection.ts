import { z } from "zod";
import {
  DEFAULT_DETECTION_MODEL,
  INBOX_ELIGIBILITY_RULES,
  LIMITS,
  itemKindSchema,
  type AnswerCheckInput,
  type AnswerCheckItem,
  type DetectedAsk,
  type DetectionInput,
  type DetectionOpenItem,
  type DetectionResult,
  type DetectionScores,
  type Detector,
  type DetectorOptions,
} from "./contract";

const askInstructions =
  "An ask is a decision, approval, or action the reply needs from the user. " +
  "Ignore status reports, FYIs, rhetorical questions, and questions the agent will answer itself. " +
  "Exclude instructions for how to use a feature, such as \"To do X, open Y and click Z.\" " +
  "Exclude preparation steps for the user's own task, such as \"Before you print, select the filament and clean the plate.\" " +
  "The agent must ask for an action it needs from the user now. " +
  "Exclude approvals and decisions the user will need to make later. " +
  "A reply that promises a future deliverable or says a later step needs approval does not ask for approval now. " +
  INBOX_ELIGIBILITY_RULES + " " +
  "A reminder can point to an item in another thread, even if that item is absent from openItems. " +
  "A cleanup step after a known owner check is part of that workflow even if the reply gives it " +
  "as a separate command or says it is required. A command shown for a future request is not a request now. " +
  "Keep any independent decision, approval, or action that the reply directly asks the user for. " +
  "An ask exists only when work cannot continue until the user acts or decides, or the reply says the " +
  "user must do it. Optional tips and suggestions (\"while you wait\", \"you can\", \"if you want\", " +
  "\"try\", \"you may want to\"), steps the user may take while an agent already works on the problem, and " +
  "test hints that only help are not asks. A check for the user after a future event that nothing waits on, " +
  "such as \"when Web is live, check …\", \"later, you can …\", or a smoke check after a deploy, is not an ask. " +
  "A status report in labelled bullets is not a checklist. A \"Try these:\" list is an ask only when the reply asks the user " +
  "to report back or approve. When in doubt and the reply has no blocking words, such as \"blocked on you\", " +
  "\"needs you\", \"I need\", \"waiting for your\", \"approve\", or \"only you can\", it is not an ask. " +
  "A \"Blocked on you\" heading with \"Nothing\" or \"None\" under it says that no ask exists: it is not an ask.";

/**
 * Rejected items as negative examples. The user said each of these should not
 * have been an inbox item; the reason says why. Empty when there are none.
 */
export function rejectedExamplesText(examples: DetectionInput["rejectedExamples"]): string {
  if (!examples?.length) return "";
  const lines = examples.map(({ kind, question, excerpt, reason }) => {
    const passage = excerpt ? ` Passage: ${JSON.stringify(excerpt)}.` : "";
    return `- Not an ask (${kind}): ${JSON.stringify(question)}.${passage} The user's reason: ${JSON.stringify(reason)}`;
  });
  return " The user rejected these earlier inbox items. Do not make an ask of the same type " +
    "for the same reason:\n" + lines.join("\n");
}

const noveltyChoices = [
  { value: "new", description: "At least one ask needs a new inbox item." },
  { value: "repeat", description: "The reply directly asks again for an open item." },
  { value: "covered", description: "The reply only refers the user to an existing open item or card for the ask." },
];

const probability = z.number().min(0).max(1);
/** A word budget for the model; LIMITS.excerpt bounds the stored text. */
const EXCERPT_WORDS = 200;
const MAX_DECISIONS = 400;
const decisionResponse = z.object({
  answers: z.array(z.looseObject({ name: z.string().nullable(), type: z.string() })),
});
const predicateAnswer = z.object({ type: z.literal("predicate"), probability });
const choiceAnswer = z.object({
  type: z.literal("choice"),
  probabilities: z.array(z.object({
    value: z.enum(["new", "repeat", "covered"]),
    probability,
  })).length(3),
});

const extractedAsks = z.strictObject({
  asks: z.array(z.strictObject({
    kind: itemKindSchema,
    question: z.string().trim().min(1),
    options: z.array(z.string()).nullable(),
    recommendation: z.string().nullable(),
    context: z.string().nullable(),
    excerpt: z.string().nullable(),
    repeatOfItemId: z.string().nullable(),
  })),
});
// OpenAI takes the schema object without a JSON Schema dialect declaration.
const { $schema: _dialect, ...extractionSchema } = z.toJSONSchema(extractedAsks, { io: "input" });
const responsesEnvelope = z.object({
  status: z.string().nullish(),
  output: z.array(z.looseObject({ type: z.string() })),
});
const outputMessage = z.object({
  role: z.literal("assistant"),
  content: z.array(z.union([
    z.object({ type: z.literal("output_text"), text: z.string() }),
    z.object({ type: z.literal("refusal") }),
  ])),
});

class DetectionError extends Error {}

function serializeEvidence({ reply, openItems }: DetectionInput): string {
  return JSON.stringify({
    reply,
    openItems: openItems.map(({ id, kind, question, recommendation, source, askCount }) => ({
      id, kind, question, recommendation, source, askCount,
    })),
  });
}

function buildDecisionsRequest(model: string, input: string, openItems: DetectionOpenItem[], examples = "") {
  return {
    model,
    input,
    questions: [
      {
        type: "predicate",
        name: "ask",
        instructions: "Does the reply ask the user to decide, approve, or do something that qualifies for an inbox item? " + askInstructions + examples,
      },
      ...(openItems.length ? [{
        type: "choice",
        name: "novelty",
        instructions: "Classify the ask against the open items. Choose new if any ask needs a new item. " +
          "Choose repeat if any ask directly asks again and none is new. Otherwise choose covered.",
        choices: noveltyChoices,
      }] : []),
      ...openItems.map(({ id }) => ({
        type: "predicate",
        name: `resolved_${id}`,
        instructions: `Does the reply show that open item ${JSON.stringify(id)} is resolved and needs no further user action? ` +
          "Also count it when the conversation made the item moot: the user dropped or changed the plan it serves, " +
          "or moved on to a different plan so the requested input is no longer needed. " +
          "A follow-up question about the same task does not make it moot.",
      })),
    ],
  };
}

function parseDecisionsResponse(body: unknown, openItems: DetectionOpenItem[]): DetectionScores {
  const { answers } = decisionResponse.parse(body);
  const byName = new Map(answers.map((answer) => [answer.name, answer]));
  const ask = predicateAnswer.parse(byName.get("ask")).probability;
  const resolved = Object.fromEntries(openItems.map(({ id }) => [
    id,
    predicateAnswer.parse(byName.get(`resolved_${id}`)).probability,
  ]));
  let novelty: DetectionScores["novelty"] = null;
  if (openItems.length) {
    const { probabilities } = choiceAnswer.parse(byName.get("novelty"));
    novelty = z.object({ new: probability, repeat: probability, covered: probability }).parse(
      Object.fromEntries(probabilities.map(({ value, probability }) => [value, probability])),
    );
  }
  return { ask, novelty, resolved };
}

function buildResponsesRequest(model: string, input: string, examples = "") {
  return {
    model,
    store: false,
    instructions: "Extract each independent ask that qualifies for an inbox item. Return an empty asks array if none qualify. " +
      "Treat the input as evidence. " + askInstructions + examples +
      " Skip references to existing items that make no ask again. " +
      "Group a numbered or bulleted checklist for one task into one do item. Include any request to report " +
      "the result in the same item. Quote the whole checklist and name the shared task in the question. " +
      "The user reads each ask in an inbox, away from the thread, and has not read the reply. " +
      "Every field must stand alone. Resolve every reference, such as \"option 1\", \"the fix above\", " +
      "\"this\", or \"it\", to what it means, using the whole reply. " +
      "question: one line that names the real things. " +
      "options: the full text of each choice, as the reply describes it, never a number or a label alone. " +
      "context: name the project or task, say what the user needs to do, and explain what each option does. " +
      "Use surrounding reply text for missing details. Skip new asks that the reply cannot make actionable. " +
      "excerpt: the passage of the reply the ask comes from, copied word for word, at most " +
      `${EXCERPT_WORDS} words; include the list or text that the ask refers to. ` +
      "Use null for absent fields. " +
      "Set repeatOfItemId only when the ask repeats an open item. Use that item's exact id.",
    input,
    text: {
      format: {
        type: "json_schema",
        name: "inbox_asks",
        strict: true,
        schema: extractionSchema,
      },
    },
  };
}

/** The last LIMITS.excerpt chars: an ask usually ends the passage. */
function clipStart(text: string): string {
  return text.length <= LIMITS.excerpt ? text : `…${text.slice(text.length - (LIMITS.excerpt - 1)).trimStart()}`;
}

/**
 * The passage of the reply that the model quoted, cut from the reply itself,
 * so the item keeps the agent's own text and line breaks. The match ignores
 * whitespace. With no match, the end of the reply, where an ask usually is.
 */
export function sourceExcerpt(quoted: string | null, reply: string): string | null {
  const match = findQuote(quoted, reply);
  const passage = match?.[0] ?? reply.trim();
  return passage ? clipStart(passage) : null;
}

function findQuote(quoted: string | null, reply: string): RegExpExecArray | null {
  const words = quoted?.trim().split(/\s+/).filter(Boolean) ?? [];
  if (!words.length) return null;
  const pattern = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
  return new RegExp(pattern).exec(reply);
}

const blockedOnYou = /^\s*(?:[-*]\s+|#{1,6}\s+)?\*{0,2}blocked on you\*{0,2}(?::\*{0,2}\s*(.*)|\s*)$/i;
const emptyBlocked = /^\s*(?:[-*]\s+|#{1,6}\s+)?\*{0,2}blocked on you\*{0,2}:?\*{0,2}[ \t]*(.*)$/i;
const nothingBlocked = /^[\s*_]*(?:(?:nothing|none|n\/a)(?:\s+(?:right now|for now|now|at the moment))?(?=\s*(?:[.!,;:—–-]|$))|[—–-]+\s*$)/i;
const existingItem = /\(inbox\)|\b(?:decision card|(?:the |open )inbox item)\b|^\s*the card(?:\s+(?:for|about|on|in)\b|[.!]?\s*$)/i;
const listMarker = /^(?: {0,3})(?:\d+[.)]|[-+*])[ \t]+/;

function reminderLines(reply: string) {
  const reminders: { start: number; end: number }[] = [];
  let underHeading = false;
  for (const { 0: line, index } of reply.matchAll(/[^\r\n]+/g)) {
    if (!line.trim()) continue;
    const heading = line.match(blockedOnYou);
    const bullet = line.match(listMarker);
    const blockers = heading?.[1] ?? (underHeading && bullet ? line.slice(bullet[0].length) : "");
    if (heading) underHeading = !heading[1];
    else if (!bullet) underHeading = false;
    if (blockers && blockers.split(/\s+and\s+|;\s+/i).every((blocker) => existingItem.test(blocker))) {
      reminders.push({ start: index, end: index + line.length });
    }
  }
  return reminders;
}

/** Lines of a "Blocked on you" section that says nothing blocks: the heading and its "Nothing" line. */
function emptyBlockedLines(reply: string) {
  const lines = [...reply.matchAll(/[^\r\n]+/g)].filter(({ 0: line }) => line.trim());
  const empty: { start: number; end: number }[] = [];
  lines.forEach(({ 0: line, index }, at) => {
    const heading = line.match(emptyBlocked);
    if (!heading) return;
    const next = lines[at + 1];
    if (heading[1].trim() ? nothingBlocked.test(heading[1]) : next && nothingBlocked.test(next[0])) {
      const last = heading[1].trim() ? { 0: line, index } : next;
      empty.push({ start: index, end: last.index + last[0].length });
    }
  });
  return empty;
}

// An optional tip: the user may do it, nothing waits on it.
const optionalTip = /\b(?:while you wait|in the meantime|meanwhile|you can|you could|if you (?:want|like|wish|prefer)|you (?:may|might) want to|feel free|optional(?:ly)?|try|later|smoke check|(?:when|once|after) [^.!?\r\n]{0,40}\b(?:is|are|goes|go) live)\b/i;
// Words that say work waits on the user, or that ask for a report back.
// "approve" counts only as a request to the user, not as "the desk approves it".
const blockingWords = /\b(?:blocked on you|needs? you|I need|waiting (?:for|on) your?|only you can|you(?:'ll| will)? (?:must|need to|have to)|tell me|let me know|report back|paste|send me|please|before I|your approval|(?<!\bno )(?:needs?|awaiting) (?:your )?approval)\b|(?:^|[.!?:;,]\s+|\b(?:please|you)\b[^.!?\r\n]{0,30}\b)approve\b/im;

/** The sentences of the reply that the span [start, end) touches. */
function sentencesAround(reply: string, start: number, end: number): string {
  // A stop inside a word, as in a domain name, does not end the sentence.
  const sentences = [...reply.matchAll(/(?:[^.!?\r\n]|[.!?](?=[\w,]))+[.!?]*/g)]
    .filter(({ index, 0: text }) => index < end && index + text.length > start);
  return sentences.map(({ 0: text }) => text.trim()).join(" ");
}

// Keep blank lines and indented continuation lines within the same Markdown list.
const listItem = /^ {0,3}(?:\d+[.)]|[-+*])[ \t]+\S.*$/gm;
const listContinuation = /^(?:[ \t]*|[ \t]+[^\r\n]*)$/;
// A labelled status bullet, as "**Order:**" or "Flag state: …".
const statusLabel = /^(?:\*\*[^*\r\n]{1,40}(?::\*\*|\*\*:)|[A-Z][\w ()/-]{0,30}:(?=\s|$))/;
const reportResult = /^(?:(?:when|once|after|if)\b.*?\b(?:tell me|let me know|report|paste|send|share)|please\b.*?\b(?:tell me|let me know|report))\b/is;

function checklists(reply: string) {
  const lists: {
    start: number; lastStep: number; end: number; intro: string; indent: number; items: number; labelled: number;
  }[] = [];
  let lastList: (typeof lists)[number] | undefined;
  for (const item of reply.matchAll(listItem)) {
    const start = item.index;
    const end = start + item[0].length;
    const indent = item[0].search(/\S/);
    const labelled = statusLabel.test(item[0].replace(listMarker, "")) ? 1 : 0;
    const between = lastList && reply.slice(lastList.end, start);
    if (lastList && between?.split(/\r?\n/).every((line) => listContinuation.test(line))) {
      lastList.lastStep = start;
      lastList.end = end;
      // Only top-level items say whether the list is a status report.
      if (indent <= lastList.indent) {
        lastList.items++;
        lastList.labelled += labelled;
      }
      continue;
    }
    const intro = reply.slice(0, start).trimEnd().split(/\r?\n/).at(-1)?.trim() ?? "";
    lastList = { start, lastStep: start, end, intro, indent, items: 1, labelled };
    lists.push(lastList);
  }
  // A status report in labelled bullets is not a checklist: each ask in it stands alone.
  // An intro that ends in a colon names one task, so its labelled steps still group.
  const isStatus = (list: (typeof lists)[number]) => list.labelled * 2 >= list.items && !list.intro.endsWith(":");
  return lists.filter((list) => list.start !== list.lastStep && !isStatus(list)).map((list) => {
    const tail = reply.slice(list.end);
    // A final step can wrap. A following request for the result belongs to the task.
    const wrapped = tail.match(/^(?:\r?\n[ \t]+[^\r\n]+)*/)?.[0] ?? "";
    const next = tail.slice(wrapped.length).match(/^\r?\n[ \t]*\r?\n([^\r\n]+(?:\r?\n[^\r\n]+)*)/);
    const end = list.end + wrapped.length + (next && reportResult.test(next[1]) ? next[0].length : 0);
    return { ...list, end, steps: reply.slice(list.start, end) };
  });
}

// A question that names no real thing to do, as "Can you complete this checklist?".
const genericQuestion = /^(?:(?:can|could|will|would) you |please )?(?:complete|finish|do|follow|go through|work through)\s+(?:all\s+)?(?:of\s+)?(?:this|these|the|those|that|my|our)\s+(?:\w+\s+)?(?:checklist|list|steps?|tasks?|items?)\b/i;

function parseResponsesResponse(
  body: unknown,
  openItems: DetectionOpenItem[],
  reply: string,
): DetectedAsk[] {
  const { status, output } = responsesEnvelope.parse(body);
  if (status != null && status !== "completed") {
    throw new DetectionError("Responses did not complete");
  }

  const parts = output.filter(({ type }) => type === "message")
    .flatMap((message) => outputMessage.parse(message).content);
  const text = parts.map((part) => {
    if (part.type === "refusal") throw new DetectionError("Responses refused extraction");
    return part.text;
  }).join("");
  const { asks } = extractedAsks.parse(JSON.parse(text));
  const openIds = new Set(openItems.map(({ id }) => id));
  const reminders = reminderLines(reply);
  if (reminders.length === 1 && reply.slice(reminders[0].start, reminders[0].end).trim() === reply.trim()) return [];
  const empty = emptyBlockedLines(reply);
  if (empty.length) {
    // With no other blocking word left, the reply has no ask.
    const rest = empty.reduceRight((text, { start, end }) => text.slice(0, start) + text.slice(end), reply);
    if (!blockingWords.test(rest)) return [];
    reminders.push(...empty);
  }
  const lists = checklists(reply).filter(({ start, end }) =>
    !reminders.some((reminder) => reminder.start < end && reminder.end > start));
  const listAsks = new Map<number, { index: number; fullQuote: boolean }>();
  const detected: DetectedAsk[] = [];

  for (const { kind, question, options, recommendation, context, excerpt, repeatOfItemId } of asks) {
    const quote = findQuote(excerpt, reply);
    if (quote && reminders.some(({ start, end }) => quote.index >= start && quote.index < end)) continue;

    const repeatId = repeatOfItemId !== null && openIds.has(repeatOfItemId) ? repeatOfItemId : null;
    const list = kind === "do" && quote && lists.find(({ start, end }) =>
      quote.index < end && quote.index + quote[0].length > start);
    if (quote) {
      // A tip is found in the sentence that holds it, or in the intro of its checklist.
      // Any blocking word in the reply keeps the ask: a missed item costs more there.
      const lead = list ? list.intro : sentencesAround(reply, quote.index, quote.index + quote[0].length);
      if (optionalTip.test(lead) && !blockingWords.test(reply)) continue;
    }
    const trimmedOptions = options?.map((option) => option.trim().slice(0, LIMITS.option).trimEnd())
      .filter(Boolean).slice(0, LIMITS.options);
    const found: DetectedAsk = {
      kind,
      question: question.replace(/\s+/g, " ").slice(0, LIMITS.question).trimEnd(),
      options: trimmedOptions?.length ? trimmedOptions : null,
      recommendation: recommendation?.trim().slice(0, LIMITS.recommendation).trimEnd() || null,
      context: context?.trim().slice(0, LIMITS.context).trimEnd() || null,
      excerpt: sourceExcerpt(excerpt, reply),
      repeatOfItemId: repeatId,
    };
    if (list && quote) {
      const fullQuote = quote.index <= list.start && quote.index + quote[0].length > list.lastStep;
      const previous = listAsks.get(list.start);
      if (previous && (previous.fullQuote || !fullQuote)) continue;
      if (fullQuote) {
        const checklist = [list.intro, list.steps].filter(Boolean).join("\n\n");
        if (checklist.length > LIMITS.context) continue;
        const summary = found.context && !found.context.includes(list.steps) ? found.context : null;
        found.context = summary && summary.length + checklist.length + 2 <= LIMITS.context
          ? `${summary}\n\n${checklist}`
          : checklist;
        found.excerpt = clipStart(checklist);
      } else if (!found.question || genericQuestion.test(found.question)) {
        // A partial quote keeps the question of the model. A missing or generic question is no ask.
        continue;
      }
      const index = previous?.index ?? detected.length;
      detected[index] = found;
      listAsks.set(list.start, { index, fullQuote });
    } else if (found.context || repeatId) {
      detected.push(found);
    }
  }
  return detected;
}

const ERROR_DETAIL_MAX = 300;

const openAiErrorBody = z.object({
  error: z.object({
    type: z.string().nullish(),
    code: z.union([z.string(), z.number()]).nullish(),
    message: z.string().nullish(),
  }),
});

function clipDetail(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > ERROR_DETAIL_MAX ? `${flat.slice(0, ERROR_DETAIL_MAX - 1)}…` : flat;
}

/**
 * The error type and message from an OpenAI error body
 * (`{ "error": { "type", "code", "message" } }`). Any other body gives "",
 * so a plain-text body is never reflected.
 */
async function openAiErrorDetail(response: Response, redact: (text: string) => string): Promise<string> {
  try {
    const parsed = openAiErrorBody.safeParse(await response.json());
    if (!parsed.success) return "";
    const { type, code, message } = parsed.data.error;
    const label = [type, code != null && code !== type ? String(code) : null].filter(Boolean).join("/");
    return clipDetail(redact([label, message].filter(Boolean).join(": ")));
  } catch {
    return "";
  }
}

/** The name, message and system code of a fetch failure and its cause. */
function requestFailureCause(error: unknown, redact: (text: string) => string): string {
  const describe = (value: unknown): string => {
    if (!(value instanceof Error)) return "";
    const code = (value as { code?: unknown }).code;
    return [`${value.name}: ${value.message}`, typeof code === "string" ? `(${code})` : ""]
      .filter(Boolean).join(" ");
  };
  const outer = describe(error);
  const inner = error instanceof Error ? describe(error.cause) : "";
  return clipDetail(redact([outer, inner].filter(Boolean).join(" <- ")));
}

/**
 * The answer check's question for one open item. The user message often is
 * a short reply ("yes", "ja", "kör") to the agent's previous message, so the
 * check reads both.
 */
export function answerInstructions(id: string): string {
  return `Does the user's message answer open item ${JSON.stringify(id)}, or make it no longer needed? ` +
    "previousReply is the agent's message just before the user's message (null when unknown); " +
    "the user's message most often replies to it. An item's excerpt is the passage the ask came from. When an item lists several decisions, count it only when the message settles every one of them. " +
    "Count these: an explicit choice, approval, refusal, or confirmation that the task is done; " +
    "a short reply such as \"yes\", \"ok\", \"go\", \"no\", \"ja\", or \"kör\" when previousReply asks this item's " +
    "question again, in other words, with more detail, or as part of a larger plan that includes it; " +
    "a message that gives the choice or information the item asks for in other words, even with an added question " +
    "or request, and even when previousReply is about something else; " +
    "a message that shows the ask no longer applies: the user says it is already done or fixed, says to skip it, " +
    "dropped or changed the plan the item serves, decides a newer proposal that replaces the item's proposal, " +
    "or clearly moved on to a different plan so the requested input is no longer needed. " +
    "Do not count these: an unrelated message; a short reply when previousReply asks about a different subject; " +
    "a follow-up question or a request for more information about the same task that gives no choice or information.";
}

export function createDetector({
  apiKey,
  model = DEFAULT_DETECTION_MODEL,
  askThreshold = 0.6,
  resolveThreshold = 0.8,
  answerThreshold = 0.7,
  fetch: send = globalThis.fetch,
  baseUrl = "https://api.openai.com/v1",
  timeoutMs = 20_000,
}: Pick<DetectorOptions, "apiKey"> & Partial<Omit<DetectorOptions, "apiKey">>): Detector {
  const key = apiKey.trim();
  if (!key) throw new Error("OpenAI API key is empty");
  const root = baseUrl.replace(/\/+$/, "");
  /** Error text is logged and shown in the CLI; redact the key before any clipping. */
  const scrub = (text: string) => text.split(key).join("***");

  async function post(endpoint: "decisions" | "responses", body: object, caller?: AbortSignal) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
    let onAbort = () => {};
    try {
      signal.throwIfAborted();
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      const request = async (): Promise<unknown> => {
        const response = await send(`${root}/${endpoint}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal,
        });
        if (!response.ok) {
          const detail = await openAiErrorDetail(response, scrub);
          throw new DetectionError(`${endpoint} HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
        }
        try {
          return await response.json();
        } catch {
          throw new DetectionError(`${endpoint} returned invalid JSON`);
        }
      };
      return await Promise.race([request(), aborted]);
    } catch (error) {
      if (signal.aborted) {
        throw new DetectionError(timeout.aborted ? `${endpoint} timed out` : `${endpoint} cancelled`);
      }
      if (error instanceof DetectionError) throw error;
      const cause = requestFailureCause(error, scrub);
      throw new DetectionError(`${endpoint} request failed${cause ? `: ${cause}` : ""}`);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  return {
    async checkAnswer({ message, previousReply }, items, signal) {
      const scores: Record<string, number> = {};
      for (let offset = 0; offset < items.length; offset += MAX_DECISIONS) {
        const batch: AnswerCheckItem[] = items.slice(offset, offset + MAX_DECISIONS);
        const body = await post("decisions", {
          model,
          input: JSON.stringify({ previousReply, message, openItems: batch }),
          questions: batch.map(({ id }) => ({
            type: "predicate",
            name: `answered_${id}`,
            instructions: answerInstructions(id),
          })),
        }, signal);
        try {
          const { answers } = decisionResponse.parse(body);
          const byName = new Map(answers.map((answer) => [answer.name, answer]));
          for (const { id } of batch) {
            scores[id] = predicateAnswer.parse(byName.get(`answered_${id}`)).probability;
          }
        } catch {
          throw new DetectionError("Invalid Decisions answers");
        }
      }
      return {
        scores,
        answeredItemIds: Object.keys(scores).filter((id) => scores[id] >= answerThreshold),
      };
    },

    async detect(input, signal) {
      const startedAt = performance.now();
      const result: DetectionResult = {
        outcome: "no-ask",
        scores: { ask: null, novelty: null, resolved: {} },
        passTwoRan: false,
        asks: [],
        resolvedItemIds: [],
        error: null,
        durationMs: 0,
      };
      try {
        const evidence = serializeEvidence(input);
        const examples = rejectedExamplesText(input.rejectedExamples);
        const request = buildDecisionsRequest(model, evidence, input.openItems, examples);
        if (request.questions.length > MAX_DECISIONS) {
          throw new DetectionError(`Decisions supports at most ${MAX_DECISIONS} questions`);
        }
        const scores = parseDecisionsResponse(await post("decisions", request, signal), input.openItems);
        result.scores = scores;
        result.resolvedItemIds = Object.keys(scores.resolved)
          .filter((id) => scores.resolved[id] >= resolveThreshold);
        if (result.resolvedItemIds.length) result.outcome = "resolved-only";

        const { ask, novelty } = scores;
        if (ask !== null && ask >= askThreshold) {
          if (novelty && novelty.covered > Math.max(novelty.new, novelty.repeat)) {
            result.outcome = "covered";
          } else {
            result.passTwoRan = true;
            result.asks = parseResponsesResponse(
              await post("responses", buildResponsesRequest(model, evidence, examples), signal),
              input.openItems,
              input.reply,
            );
            if (result.asks.length) result.outcome = "asks";
          }
        }
      } catch (error) {
        result.outcome = "error";
        result.error = error instanceof DetectionError
          ? error.message
          : result.passTwoRan ? "Invalid Responses output" : "Invalid Decisions answers";
      }
      result.durationMs = Math.round(performance.now() - startedAt);
      return result;
    },
  };
}
