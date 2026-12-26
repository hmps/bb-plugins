// One settings section: the default thread, and the thread of each sender.
import { useCallback, useEffect, useState } from "react";
import { definePluginApp, useRpc } from "@get-bb/plugin-sdk/app";
import type { RouteRow, rpcContract, ThreadRow } from "./server";

const field =
  "h-8 w-full min-w-0 rounded-md border border-input bg-transparent px-2 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring";
const button =
  "h-8 shrink-0 rounded-md border border-input px-3 text-sm hover:bg-accent disabled:opacity-50";

function ThreadPicker({ label, onPick }: { label: string; onPick: (thread: ThreadRow) => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const [query, setQuery] = useState("");
  const [threads, setThreads] = useState<ThreadRow[] | null>(null);

  useEffect(() => {
    let current = true;
    setThreads(null);
    if (!query.trim()) return;
    const timer = setTimeout(() => {
      rpc
        .call("findThreads", { query })
        .catch(() => [])
        .then((found) => current && setThreads(found));
    }, 200);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [query, rpc]);

  return (
    <div className="space-y-1">
      <input
        autoFocus
        type="search"
        className={field}
        aria-label={label}
        placeholder="Search threads"
        value={query}
        onChange={(event) => setQuery(event.currentTarget.value)}
      />
      {threads?.length === 0 ? (
        <p className="px-2 py-1 text-sm text-muted-foreground">No thread found</p>
      ) : (
        <ul>
          {threads?.map((thread) => (
            <li key={thread.id}>
              <button
                type="button"
                className="w-full truncate rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent"
                onClick={() => onPick(thread)}
              >
                {thread.title}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function SendersSection() {
  const rpc = useRpc<typeof rpcContract>();
  const [routes, setRoutes] = useState<RouteRow[] | null>(null);
  /** The sender whose thread is being picked. Null is the default thread. */
  const [picking, setPicking] = useState<string | null | undefined>();
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => setRoutes(await rpc.call("listRoutes", null)), [rpc]);
  const run = useCallback(async (action: () => Promise<unknown>) => {
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);
  useEffect(() => void run(load), [load, run]);

  const pick = (sender: string | null, thread: ThreadRow) =>
    run(async () => {
      await rpc.call("setRoute", { sender, threadId: thread.id });
      setPicking(undefined);
      setName("");
      await load();
    });

  if (!routes) return error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null;
  const rows: { sender: string | null; route?: RouteRow }[] = [
    { sender: null, route: routes.find(({ sender }) => sender === null) },
    ...routes.flatMap((route) => (route.sender === null ? [] : [{ sender: route.sender, route }])),
  ];
  const isNew = typeof picking === "string" && !routes.some(({ sender }) => sender === picking);
  return (
    <div className="space-y-4">
      {rows.map(({ sender, route }) => {
        const label = sender ?? "Default thread";
        return (
          <div key={label} className="space-y-2">
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium">{label}</div>
                <div
                  className={`truncate text-sm ${route?.title === null ? "text-destructive" : "text-muted-foreground"}`}
                >
                  {!route ? "None" : (route.title ?? `Thread ${route.threadId} not found`)}
                </div>
              </div>
              <button
                type="button"
                className={button}
                aria-label={picking === sender ? `Cancel: ${label}` : `Change thread: ${label}`}
                onClick={() => setPicking(picking === sender ? undefined : sender)}
              >
                {picking === sender ? "Cancel" : "Change thread"}
              </button>
              {route ? (
                <button
                  type="button"
                  className={button}
                  aria-label={`Remove: ${label}`}
                  onClick={() =>
                    void run(async () => {
                      await rpc.call("removeRoute", { sender });
                      setPicking(undefined);
                      await load();
                    })
                  }
                >
                  Remove
                </button>
              ) : null}
            </div>
            {picking === sender ? (
              <ThreadPicker label={`Thread: ${label}`} onPick={(thread) => void pick(sender, thread)} />
            ) : null}
          </div>
        );
      })}
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          setPicking(name);
        }}
      >
        <input
          className={field}
          aria-label="Sender name"
          placeholder="sender-name"
          pattern="[a-z0-9][a-z0-9\-]{0,63}"
          title="Lowercase letters, digits, and hyphens"
          required
          value={name}
          onChange={(event) => {
            setName(event.currentTarget.value);
            if (isNew) setPicking(undefined);
          }}
        />
        <button type="submit" className={button}>
          Add sender
        </button>
      </form>
      {isNew ? (
        <ThreadPicker label={`Thread: ${picking}`} onPick={(thread) => void pick(picking, thread)} />
      ) : null}
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({ id: "senders", title: "Senders", component: SendersSection });
});
