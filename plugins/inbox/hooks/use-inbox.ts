// One small store for the badge, the sidebar, and the page, so the three
// stay in sync. Every consumer reads the same module-level state; the first
// mount loads it, and each "items-changed" signal or reconnect reloads it.
// Requests made in the same tick collapse into one `items_list` call.
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { DetectionStatus, Item, RpcContract } from "../contract";
import { errorText } from "../lib/inbox";

/** The realtime channel (ITEMS_CHANGED in contract.ts), inlined so zod stays out of the bundle. */
export const ITEMS_CHANGED_CHANNEL = "items-changed";

export type InboxRpc = ReturnType<typeof useRpc<RpcContract>>;

export interface InboxState {
  items: Item[];
  detection: DetectionStatus | null;
  loaded: boolean;
  error: string | null;
}

const INITIAL: InboxState = {
  items: [],
  detection: null,
  loaded: false,
  error: null,
};

let state: InboxState = INITIAL;
const listeners = new Set<() => void>();
let inFlight = false;
let again = false;
let scheduled = false;

function setState(next: InboxState): void {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getState(): InboxState {
  return state;
}

async function load(rpc: InboxRpc): Promise<void> {
  inFlight = true;
  try {
    const result = await rpc.call("items_list", {});
    setState({
      items: result.items,
      detection: result.detection,
      loaded: true,
      error: null,
    });
  } catch (error) {
    // Keep the last good list; show the error beside it.
    setState({ ...state, loaded: true, error: errorText(error) });
  } finally {
    inFlight = false;
    if (again) {
      again = false;
      void load(rpc);
    }
  }
}

/** Ask for a reload. Calls in the same tick share one request. */
export function requestRefresh(rpc: InboxRpc): void {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    if (inFlight) again = true;
    else void load(rpc);
  });
}

/** Put an item the server returned into the list; a closed one leaves it. Drops stale snapshots. */
export function upsertItem(item: Item): void {
  const existing = state.items.find((entry) => entry.id === item.id);
  if (existing && existing.updatedAt > item.updatedAt) return;
  const rest = state.items.filter((entry) => entry.id !== item.id);
  setState({
    ...state,
    items: item.status === "closed" ? rest : [...rest, item],
  });
}

/** Tests only: forget everything between cases. */
export function resetInboxStore(): void {
  state = INITIAL;
  inFlight = false;
  again = false;
  scheduled = false;
}

export function useInbox(): InboxState & { rpc: InboxRpc } {
  const rpc = useRpc<RpcContract>();
  const snapshot = useSyncExternalStore(subscribe, getState, getState);

  useEffect(() => {
    if (!state.loaded && !inFlight) requestRefresh(rpc);
  }, [rpc]);

  useRealtime(ITEMS_CHANGED_CHANNEL, () => requestRefresh(rpc));

  // Realtime signals are not replayed, so reload after a reconnect.
  const connection = useRealtimeConnectionState();
  const previous = useRef(connection);
  useEffect(() => {
    if (previous.current === "reconnecting" && connection === "connected") {
      requestRefresh(rpc);
    }
    previous.current = connection;
  }, [connection, rpc]);

  return { ...snapshot, rpc };
}

export const THREAD_CLOSED_PAGE_SIZE = 200;
export const THREAD_CLOSED_MAX = 5_000;

export interface ThreadInboxState {
  /** Every loaded item of the thread, closed ones included. */
  items: Item[];
  loaded: boolean;
  error: string | null;
  hasMoreClosed: boolean;
  canLoadMoreClosed: boolean;
  loadingMore: boolean;
  loadMoreClosed: () => void;
  rpc: InboxRpc;
  /** Put an item the server returned into this list and the shared store. */
  applyItem: (updated: Item) => void;
}

/**
 * One thread's items, closed ones included, for the thread page. It loads on
 * mount and reloads on each "items-changed" signal and reconnect. A response
 * that arrives after a newer request started is dropped.
 */
export function useThreadInbox(threadId: string): ThreadInboxState {
  const rpc = useRpc<RpcContract>();
  const [closedLimit, setClosedLimit] = useState(THREAD_CLOSED_PAGE_SIZE);
  const [loadingMore, setLoadingMore] = useState(false);
  const [list, setList] = useState<{
    threadId: string;
    items: Item[];
    hasMoreClosed: boolean;
    loadedClosedLimit: number;
    loaded: boolean;
    error: string | null;
  }>({
    threadId,
    items: [],
    hasMoreClosed: false,
    loadedClosedLimit: 0,
    loaded: false,
    error: null,
  });
  const listRef = useRef(list);
  listRef.current = list;
  const latest = useRef(0);

  const reload = useCallback(() => {
    const request = ++latest.current;
    rpc
      .call("items_list", { threadId, includeClosed: true, closedLimit })
      .then(
        (result) => {
          if (request !== latest.current) return;
          setLoadingMore(false);
          setList({
            threadId,
            items: result.items,
            hasMoreClosed: result.hasMoreClosed ?? false,
            loadedClosedLimit: closedLimit,
            loaded: true,
            error: null,
          });
        },
        (error: unknown) => {
          if (request !== latest.current) return;
          setLoadingMore(false);
          // Keep the last good list; show the error beside it.
          setList((current) => ({
            threadId,
            items: current.threadId === threadId ? current.items : [],
            hasMoreClosed:
              current.threadId === threadId ? current.hasMoreClosed : false,
            loadedClosedLimit:
              current.threadId === threadId ? current.loadedClosedLimit : 0,
            loaded: true,
            error: errorText(error),
          }));
        },
      );
  }, [rpc, threadId, closedLimit]);

  useEffect(() => {
    reload();
  }, [reload]);

  useRealtime(ITEMS_CHANGED_CHANNEL, () => reload());

  const connection = useRealtimeConnectionState();
  const previous = useRef(connection);
  useEffect(() => {
    if (previous.current === "reconnecting" && connection === "connected") {
      reload();
    }
    previous.current = connection;
  }, [connection, reload]);

  const loadMoreClosed = useCallback(() => {
    const base =
      listRef.current.threadId === threadId
        ? listRef.current.loadedClosedLimit
        : 0;
    const next = Math.min(THREAD_CLOSED_MAX, base + THREAD_CLOSED_PAGE_SIZE);
    setLoadingMore(true);
    if (next === closedLimit) reload();
    else setClosedLimit(next);
  }, [threadId, closedLimit, reload]);

  const applyItem = useCallback((updated: Item) => {
    const current = listRef.current;
    if (current.threadId !== updated.threadId) return;
    const existing = current.items.find((entry) => entry.id === updated.id);
    if (existing && existing.updatedAt > updated.updatedAt) return;
    setList((prev) => {
      if (prev.threadId !== updated.threadId) return prev;
      const prevExisting = prev.items.find((entry) => entry.id === updated.id);
      if (prevExisting && prevExisting.updatedAt > updated.updatedAt) return prev;
      return {
        ...prev,
        items: [
          ...prev.items.filter((entry) => entry.id !== updated.id),
          updated,
        ],
      };
    });
    upsertItem(updated);
  }, []);

  // A list for another thread is stale while the new one loads.
  const current = list.threadId === threadId;
  return {
    items: current ? list.items : [],
    loaded: current && list.loaded,
    error: current ? list.error : null,
    hasMoreClosed: current && list.hasMoreClosed,
    canLoadMoreClosed:
      current && list.hasMoreClosed && list.loadedClosedLimit < THREAD_CLOSED_MAX,
    loadingMore: current && loadingMore,
    loadMoreClosed,
    rpc,
    applyItem,
  };
}

/** The current time, updated every minute, for ages and snooze wake-ups. */
export function useNow(intervalMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}
