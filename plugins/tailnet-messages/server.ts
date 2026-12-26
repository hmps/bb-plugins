// bb-plugin-tailnet-messages: one HTTP route that takes a message from any sender
// on the tailnet and sends it to the thread that is set for that sender.
//
// There is no key. The tailnet is the boundary, so `refusal` below is the only
// access control. Read it before you change a route.
import {
  cliCommand,
  defineCli,
  defineRpcContract,
  PluginCliError,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { z } from "zod";

const MAX_BODY_BYTES = 20 * 1024 * 1024;
/** How many delivered ids to remember. A sender retries within days. */
const SENT_IDS = 1000;

const senderName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "use 1 to 64 lowercase letters, digits, and hyphens");

const messageRequest = z.object({
  sender: senderName,
  message: z.string().trim().min(1).max(50_000),
  files: z
    .array(
      z.object({
        name: z.string().min(1).max(200),
        type: z.string().regex(/^[\w.+-]+\/[\w.+-]+$/, "use a media type, such as image/png"),
        base64: z.base64().min(1),
      }),
    )
    .max(10)
    .default([]),
  context: z
    .record(z.string().min(1).max(100), z.union([z.string().max(2000), z.number(), z.boolean()]))
    .default({}),
  /** The same id from the same sender is delivered once. */
  id: z.string().min(1).max(100).optional(),
});
type MessageRequest = z.infer<typeof messageRequest>;

const threadRow = z.object({ id: z.string(), title: z.string() });
/** `sender` is null for the default thread. `title` is null when the thread is gone. */
const routeRow = z.object({
  sender: z.string().nullable(),
  threadId: z.string(),
  title: z.string().nullable(),
});
export type RouteRow = z.infer<typeof routeRow>;
export type ThreadRow = z.infer<typeof threadRow>;

export const rpcContract = defineRpcContract({
  listRoutes: { input: z.null(), output: z.array(routeRow) },
  setRoute: {
    input: z.object({ sender: senderName.nullable(), threadId: z.string().min(1) }),
    output: routeRow,
  },
  removeRoute: { input: z.object({ sender: senderName.nullable() }), output: z.null() },
  findThreads: { input: z.object({ query: z.string() }), output: z.array(threadRow) },
});

/**
 * Why a request may not deliver, or null. bb listens on loopback, so a request
 * comes from Tailscale Serve, from the getbb.app tunnel, or from this machine.
 */
export function refusal(headers: Headers): string | null {
  // A browser always sends Origin with a cross-origin POST. A sender does not.
  if (headers.has("origin")) return "Requests from a web page are not allowed.";
  // bb sets these on tunnel requests and removes them from all others.
  for (const name of headers.keys()) {
    if (name.startsWith("x-bb-gate-")) return "Use the tailnet address.";
  }
  // Serve sets the login for a person's device and overwrites a forged value.
  if (headers.has("tailscale-funnel-request") || !headers.get("tailscale-user-login")) {
    return "Use the tailnet address.";
  }
  return null;
}

export function messageText({ sender, message, files, context }: MessageRequest): string {
  const facts = Object.entries(context).map(([name, value]) => `- ${name}: ${value}`);
  return [
    `Message from \`${sender}\` (see the \`tailnet-messages\` skill):`,
    message,
    facts.join("\n"),
    files.length > 0 ? `Attached: ${files.map(({ name }) => name).join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export default async function plugin(bb: BbPluginApi) {
  const { kv } = bb.storage;
  const key = (sender: string | null) => (sender === null ? "default" : `sender:${sender}`);
  const sent = (await kv.get<string[]>("sent")) ?? [];
  const inFlight = new Map<string, Promise<void>>();

  /** The default thread first, then each sender by name. */
  async function listRoutes(): Promise<RouteRow[]> {
    const senders = (await kv.list("sender:")).sort().map((name) => name.slice("sender:".length));
    const rows = await Promise.all(
      [null, ...senders].map(async (sender) => {
        const threadId = await kv.get<string>(key(sender));
        return threadId ? [{ sender, threadId, title: await titleOf(threadId) }] : [];
      }),
    );
    return rows.flat();
  }

  async function titleOf(threadId: string): Promise<string | null> {
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      return thread.title ?? thread.titleFallback ?? threadId;
    } catch {
      return null;
    }
  }

  async function setRoute(sender: string | null, threadId: string): Promise<RouteRow> {
    const thread = await bb.sdk.threads.get({ threadId });
    await kv.set(key(sender), thread.id);
    return { sender, threadId: thread.id, title: thread.title ?? thread.titleFallback ?? thread.id };
  }

  async function deliver(request: MessageRequest, threadId: string): Promise<void> {
    const { projectId } = await bb.sdk.threads.get({ threadId });
    const files = await Promise.all(
      request.files.map(async ({ name, type, base64 }) => {
        const { path } = await bb.sdk.projects.attachments.upload({
          projectId,
          clientFile: Buffer.from(base64, "base64"),
          filename: name,
          mimeType: type,
        });
        return type.startsWith("image/")
          ? { type: "localImage" as const, path }
          : { type: "localFile" as const, path, name, mimeType: type };
      }),
    );
    await bb.sdk.threads.send({
      threadId,
      mode: "auto",
      input: [{ type: "text", text: messageText(request), mentions: [] }, ...files],
    });
  }

  /** A retry that arrives during the first delivery waits for that delivery. */
  function deliverOnce(request: MessageRequest, id: string, threadId: string): Promise<void> {
    const running = inFlight.get(id);
    if (running) return running;
    const delivery = deliver(request, threadId)
      .then(async () => {
        sent.push(id);
        sent.splice(0, sent.length - SENT_IDS);
        await kv.set("sent", sent);
      })
      .finally(() => inFlight.delete(id));
    inFlight.set(id, delivery);
    return delivery;
  }

  // The sender keeps a message until it gets 200, so a failure here loses nothing.
  bb.http.route("POST", "/v1/messages", async (context) => {
    const refused = refusal(context.req.raw.headers);
    if (refused) return context.json({ error: refused }, 403);
    if (Number(context.req.header("content-length") ?? 0) > MAX_BODY_BYTES) {
      return context.json({ error: "The request is too large." }, 413);
    }
    const parsed = messageRequest.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) return context.json({ error: z.prettifyError(parsed.error) }, 400);
    const request = parsed.data;
    const id = request.id && `${request.sender}:${request.id}`;
    const threadId = (await kv.get<string>(key(request.sender))) ?? (await kv.get<string>(key(null)));
    // No await between this check and deliverOnce: the first delivery can finish in it.
    if (id && sent.includes(id)) return context.json({ status: "sent" });
    if (!threadId) {
      return context.json(
        { error: `${request.sender} has no thread, and no default thread is set in bb.` },
        404,
      );
    }
    try {
      await (id ? deliverOnce(request, id, threadId) : deliver(request, threadId));
    } catch (error) {
      bb.log.warn(`message from ${request.sender} was not delivered: ${String(error)}`);
      return context.json({ error: "bb could not send the message to the thread." }, 502);
    }
    return context.json({ status: "sent" });
  });

  bb.rpc.register(rpcContract, {
    listRoutes,
    setRoute: ({ sender, threadId }) => setRoute(sender, threadId),
    removeRoute: async ({ sender }) => {
      await kv.delete(key(sender));
      return null;
    },
    findThreads: async ({ query }) => {
      if (!query.trim()) return [];
      const { active } = await bb.sdk.threads.search({ query: query.trim(), limitPerGroup: 8 });
      return active.results.map(({ thread }) => ({
        id: thread.id,
        title: thread.title ?? thread.titleFallback ?? thread.id,
      }));
    },
  });

  const target = {
    positionals: [{ name: "sender", description: "Sender name, such as workshop-game" }],
    options: { default: { type: "boolean", description: "Use the default thread, not a sender" } },
  } as const;
  /** The sender, or null for `--default`. */
  const parseTarget = (sender: string | undefined, isDefault: boolean | undefined) => {
    if (isDefault === (sender !== undefined)) {
      throw new PluginCliError("give a sender name or --default, not both");
    }
    if (sender === undefined) return null;
    const result = senderName.safeParse(sender);
    if (!result.success) throw new PluginCliError(`${sender}: ${result.error.issues[0]!.message}`);
    return result.data;
  };
  const line = ({ sender, threadId, title }: RouteRow) =>
    `${sender ?? "(default)"}\t${threadId}\t${title ?? "(thread not found)"}`;

  bb.cli.register(
    defineCli({
      name: "tailnet-messages",
      summary: "Set which thread gets the messages of each sender on the tailnet",
      commands: {
        list: cliCommand({
          summary: "List the senders and their threads",
          options: { json: { type: "boolean", description: "Print JSON" } },
          async run({ options }) {
            const rows = await listRoutes();
            return { exitCode: 0, stdout: options.json ? JSON.stringify(rows) : rows.map(line).join("\n") };
          },
        }),
        set: cliCommand({
          summary: "Set the thread of a sender, or the default thread",
          positionals: target.positionals,
          options: {
            ...target.options,
            thread: { type: "string", required: true, description: "Thread id that gets the messages" },
          },
          async run({ positionals, options }) {
            const sender = parseTarget(positionals.sender, options.default ?? false);
            const saved = await setRoute(sender, options.thread).catch(() => {
              throw new PluginCliError(`thread ${options.thread} was not found`);
            });
            return { exitCode: 0, stdout: line(saved) };
          },
        }),
        remove: cliCommand({
          summary: "Remove a sender, or the default thread",
          positionals: target.positionals,
          options: target.options,
          async run({ positionals, options }) {
            const sender = parseTarget(positionals.sender, options.default ?? false);
            if (!(await kv.get(key(sender)))) {
              throw new PluginCliError(`${sender ?? "the default thread"} is not set`);
            }
            await kv.delete(key(sender));
            return { exitCode: 0, stdout: `removed ${sender ?? "the default thread"}` };
          },
        }),
      },
    }),
  );
}
