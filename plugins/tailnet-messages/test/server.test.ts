import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import plugin from "../server.ts";

const TAILNET = { "content-type": "application/json", "tailscale-user-login": "me@example.com" };

async function setup() {
  const send = vi.fn(async (_: { threadId: string; input: unknown }) => ({ delivery: "sent" }));
  const host = createFakePluginHost({
    pluginId: "tailnet-messages",
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          if (!threadId.startsWith("thr_")) throw new Error("not found");
          return makeThreadResponse({ id: threadId, projectId: "proj_1", title: `Title ${threadId}` });
        },
        send,
      },
      projects: {
        attachments: { upload: async ({ filename }: { filename: string }) => ({ path: `up/${filename}` }) },
      },
    } as never,
  });
  await plugin(host.bb);
  const { behavior } = host.harness;
  await behavior.runCli(["set", "sample", "--thread", "thr_a"]);
  const post = (body: unknown, headers: Record<string, string> = TAILNET) =>
    behavior.fetchHttp("POST", "/v1/messages", { body: JSON.stringify(body), headers });
  const threads = () => send.mock.calls.map(([{ threadId }]) => threadId);
  return { ...host, behavior, send, post, threads };
}
const message = (extra = {}) => ({ sender: "sample", message: "Make it blue", ...extra });

describe("access", () => {
  it.each([
    ["a web page", { ...TAILNET, origin: "https://evil.example" }],
    ["a bb page", { ...TAILNET, origin: "https://bb.example.ts.net" }],
    ["the getbb.app tunnel", { ...TAILNET, "x-bb-gate-auth": "owner" }],
    ["Tailscale Funnel", { ...TAILNET, "tailscale-funnel-request": "?1" }],
    ["a caller with no tailnet user", { "content-type": "application/json" }],
  ])("refuses %s", async (_, headers) => {
    const { post, send } = await setup();
    expect((await post(message(), headers)).status).toBe(403);
    expect(send).not.toHaveBeenCalled();
  });

  it("uses bb's own check too, which refuses a body that is not JSON", async () => {
    const { harness } = await setup();
    expect(harness.registrations.httpRoutes).toEqual([
      expect.objectContaining({ method: "POST", path: "/v1/messages", auth: "local" }),
    ]);
  });
});

describe("delivery", () => {
  it("sends the message, the context, and the files as one message", async () => {
    const { post, send } = await setup();
    const response = await post(
      message({
        files: [
          { name: "screen.jpg", type: "image/jpeg", base64: "aGVq" },
          { name: "run.log", type: "text/plain", base64: "aGVq" },
        ],
        context: { screen: "Game", build: 7 },
      }),
    );
    expect(response.status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
    const { threadId, input } = send.mock.calls[0]![0] as { threadId: string; input: { text?: string }[] };
    expect(threadId).toBe("thr_a");
    expect(input.slice(1)).toEqual([
      { type: "localImage", path: "up/screen.jpg" },
      { type: "localFile", path: "up/run.log", name: "run.log", mimeType: "text/plain" },
    ]);
    expect(input[0]!.text).toMatchInlineSnapshot(`
      "Message from \`sample\` (see the \`tailnet-messages\` skill):

      Make it blue

      - screen: Game
      - build: 7

      Attached: screen.jpg, run.log"
    `);
  });

  it("sends an unknown sender to the default thread, or answers 404", async () => {
    const { behavior, post, threads } = await setup();
    const unknown = message({ sender: "script" });
    const refused = await post(unknown);
    expect(refused.status).toBe(404);
    expect(await refused.json()).toEqual({
      error: "script has no thread, and no default thread is set in bb.",
    });
    await behavior.runCli(["set", "--default", "--thread", "thr_d"]);
    expect((await post(unknown)).status).toBe(200);
    await post(message());
    expect(threads()).toEqual(["thr_d", "thr_a"]);
  });

  it("delivers one id once for each sender, also for a retry during the first delivery", async () => {
    const { behavior, post, threads } = await setup();
    await behavior.runCli(["set", "other", "--thread", "thr_b"]);
    const body = message({ id: "1" });
    const replies = await Promise.all([post(body), post(body)]);
    replies.push(await post(body), await post({ ...body, sender: "other" }));
    expect(replies.map(({ status }) => status)).toEqual([200, 200, 200, 200]);
    expect(threads()).toEqual(["thr_a", "thr_b"]);
  });

  it("delivers one id once when the first delivery ends while the retry looks up its thread", async () => {
    const { bb, post, send } = await setup();
    let endFirst = () => {};
    send.mockImplementationOnce(() => new Promise((done) => (endFirst = () => done({ delivery: "sent" }))));
    const body = message({ id: "1" });
    const first = post(body);
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    const { kv } = bb.storage;
    const get = kv.get.bind(kv);
    vi.spyOn(kv, "get").mockImplementationOnce(async (name: string) => {
      endFirst();
      await first;
      return get(name) as never;
    });
    expect((await post(body)).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("delivers each message that has no id", async () => {
    const { post, send } = await setup();
    await post(message());
    await post(message());
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("answers 502 when the thread refuses, and delivers the retry", async () => {
    const { post, send } = await setup();
    send.mockRejectedValueOnce(new Error("archived"));
    const body = message({ id: "1" });
    expect((await post(body)).status).toBe(502);
    expect((await post(body)).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("sends the next message to a new thread after a change", async () => {
    const { behavior, post, threads } = await setup();
    await post(message());
    await behavior.callRpc("setRoute", { sender: "sample", threadId: "thr_b" });
    await post(message());
    expect(threads()).toEqual(["thr_a", "thr_b"]);
  });

  it.each([{ message: " " }, { sender: "Bad Name" }, { files: [{ name: "a", type: "x", base64: "aGVq" }] }])(
    "rejects %j",
    async (extra) => {
      const { post } = await setup();
      expect((await post(message(extra))).status).toBe(400);
    },
  );
});

describe("CLI", () => {
  it("sets, lists, and removes senders and the default thread", async () => {
    const { behavior } = await setup();
    const run = async (...args: string[]) => behavior.runCli(args);
    expect((await run("set", "--default", "--thread", "thr_d")).exitCode).toBe(0);
    expect((await run("list")).stdout.trim().split("\n")).toEqual([
      "(default)\tthr_d\tTitle thr_d",
      "sample\tthr_a\tTitle thr_a",
    ]);
    for (const bad of [
      ["set", "sample", "--thread", "nope"],
      ["set", "Bad Name", "--thread", "thr_a"],
      ["set", "sample", "--default", "--thread", "thr_a"],
      ["set", "--thread", "thr_a"],
      ["remove", "missing"],
    ]) {
      expect((await run(...bad)).exitCode, bad.join(" ")).not.toBe(0);
    }
    expect((await run("remove", "sample")).exitCode).toBe(0);
    expect((await run("remove", "--default")).exitCode).toBe(0);
    expect(JSON.parse((await run("list", "--json")).stdout)).toEqual([]);
  });
});
