// One small store for the badge and the page, so both show the same counts.
// Home reloads on mount, on each "items-changed" signal (any change to an
// item, from any surface), after a reconnect, when the window gets focus, and
// every POLL_MS while mounted, as a safety net. Requests made in the same tick
// collapse into one call.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { RpcContract } from "../contract";
import type { HomeItem, Overview } from "./contract";

/** The realtime channel (ITEMS_CHANGED in ../contract.ts), inlined so zod stays out of the bundle. */
const ITEMS_CHANGED_CHANNEL = "items-changed";
export const POLL_MS = 60_000;

export type HomeRpc = ReturnType<typeof useRpc<RpcContract>>;

export interface HomeState {
  overview: Overview | null;
  error: string | null;
}

const INITIAL: HomeState = { overview: null, error: null };

let state: HomeState = INITIAL;
const listeners = new Set<() => void>();
let inFlight = false;
let again = false;
let scheduled = false;

function setState(next: HomeState): void {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const getState = () => state;

export function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return typeof error === "string" && error ? error : "Something went wrong";
}

async function load(rpc: HomeRpc): Promise<void> {
  inFlight = true;
  try {
    const overview = await rpc.call("home_overview", null);
    setState({ overview, error: null });
  } catch (error) {
    // Keep the last good overview; show the error beside it.
    setState({ ...state, error: errorText(error) });
  } finally {
    inFlight = false;
    if (again) {
      again = false;
      void load(rpc);
    }
  }
}

export function requestRefresh(rpc: HomeRpc): void {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    if (inFlight) again = true;
    else void load(rpc);
  });
}

/**
 * Take an item off the open list at once, before the reload confirms it.
 * `closed` moves it to the struck-through "recently closed" rows.
 */
export function removeOpenItem(id: string, closed: boolean, now: number): void {
  const overview = state.overview;
  if (!overview) return;
  const item = overview.open.find((candidate) => candidate.id === id);
  if (!item) return;
  const open = overview.open.filter((candidate) => candidate.id !== id);
  const recentlyClosed: HomeItem[] = closed
    ? [{ ...item, status: "closed", closedAt: now }, ...overview.recentlyClosed].slice(0, 3)
    : overview.recentlyClosed;
  // Not closed means snoozed: it waits in the snoozed group until the reload.
  const snoozed = closed ? overview.snoozed : [...overview.snoozed, { ...item, status: "snoozed" }];
  setState({
    ...state,
    overview: {
      ...overview,
      open,
      snoozed,
      recentlyClosed,
      snoozedCount: snoozed.length,
      unreadCount: open.filter((candidate) => candidate.readAt === null).length,
    },
  });
}

/** Take a snoozed item off the snoozed group at once (woken or dismissed). */
export function removeSnoozedItem(id: string): void {
  const overview = state.overview;
  if (!overview) return;
  const snoozed = overview.snoozed.filter((item) => item.id !== id);
  setState({ ...state, overview: { ...overview, snoozed, snoozedCount: snoozed.length } });
}

/** Show an item as read at once. */
export function markReadLocally(id: string, now: number): void {
  const overview = state.overview;
  if (!overview) return;
  const open = overview.open.map((item) =>
    item.id === id && item.readAt === null ? { ...item, readAt: now } : item,
  );
  setState({
    ...state,
    overview: {
      ...overview,
      open,
      unreadCount: open.filter((item) => item.readAt === null).length,
    },
  });
}

// One poll timer for every mounted consumer (the badge and the page).
let pollers = 0;
let pollRpc: HomeRpc | null = null;
let stopTimer: (() => void) | null = null;

function startPolling(rpc: HomeRpc): () => void {
  pollRpc = rpc;
  pollers += 1;
  if (pollers === 1) {
    const tick = () => {
      if (pollRpc && document.visibilityState !== "hidden") requestRefresh(pollRpc);
    };
    const onFocus = () => {
      if (pollRpc) requestRefresh(pollRpc);
    };
    const timer = setInterval(tick, POLL_MS);
    window.addEventListener("focus", onFocus);
    stopTimer = () => {
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }
  return () => {
    pollers -= 1;
    if (pollers === 0) {
      stopTimer?.();
      stopTimer = null;
      pollRpc = null;
    }
  };
}

/** Tests only: forget everything between cases. */
export function resetHomeStore(): void {
  state = INITIAL;
  inFlight = false;
  again = false;
  scheduled = false;
}

export function useHome(): HomeState & { rpc: HomeRpc } {
  const rpc = useRpc<RpcContract>();
  const snapshot = useSyncExternalStore(subscribe, getState, getState);

  useEffect(() => {
    requestRefresh(rpc);
    return startPolling(rpc);
  }, [rpc]);

  useRealtime(ITEMS_CHANGED_CHANNEL, () => requestRefresh(rpc));

  // Realtime signals are not replayed, so reload after a reconnect.
  const connection = useRealtimeConnectionState();
  const previous = useRef(connection);
  useEffect(() => {
    if (previous.current !== "connected" && connection === "connected") {
      requestRefresh(rpc);
    }
    previous.current = connection;
  }, [connection, rpc]);

  return { ...snapshot, rpc };
}

/** The current time, ticking every `ms`, for elapsed labels. */
export function useNow(ms = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms]);
  return now;
}
