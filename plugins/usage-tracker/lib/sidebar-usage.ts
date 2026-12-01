import {
  formatUsedPercent,
  type AccountUsage,
  type ProviderUsage,
  type UsageWindow,
} from "./usage.ts";

import {
  FIVE_HOUR_MS,
  WEEK_MS,
  windowPace,
  worstPaceStatus,
  type PaceStatus,
  type WindowPace,
} from "./pace.ts";

export interface SidebarUsageWindows {
  session: UsageWindow | null;
  weekly: UsageWindow | null;
}

export interface SidebarWindowPace {
  window: UsageWindow;
  pace: WindowPace;
}

export interface SidebarWindowPaces {
  session: SidebarWindowPace | null;
  weekly: SidebarWindowPace | null;
  extras: SidebarWindowPace[];
}

function isSessionLabel(label: string): boolean {
  const normalized = label.toLowerCase();
  return (
    normalized.includes("five") ||
    normalized.includes("5 hour") ||
    normalized.includes("5-hour") ||
    normalized.includes("current session")
  );
}

function isWeeklyLabel(label: string): boolean {
  const normalized = label.toLowerCase();
  return (
    normalized.includes("week") ||
    normalized.includes("seven day") ||
    normalized.includes("7 day") ||
    normalized.includes("7-day")
  );
}

/** The part of a provider or account that holds usage windows. */
type WindowSource = Pick<ProviderUsage, "windows">;

export function sidebarUsageWindows(
  provider: WindowSource,
): SidebarUsageWindows {
  return {
    session:
      provider.windows.find((window) => isSessionLabel(window.label)) ?? null,
    weekly:
      provider.windows.find((window) => isWeeklyLabel(window.label)) ?? null,
  };
}

/**
 * Windows beyond the five-hour and weekly pair, such as model-scoped quotas
 * (for example a Fable limit). They render as extra rows in the details card.
 */
export function extraSidebarWindows(provider: WindowSource): UsageWindow[] {
  const { session, weekly } = sidebarUsageWindows(provider);
  return provider.windows.filter(
    (window) => window !== session && window !== weekly,
  );
}

function pacedWindow(
  window: UsageWindow | null,
  durationMs: number,
  now: Date,
): SidebarWindowPace | null {
  return window === null
    ? null
    : { window, pace: windowPace(window, durationMs, now) };
}

/**
 * Pace for every sidebar window. Model-scoped quotas (for example Fable) are
 * weekly windows, like the weekly limit.
 */
export function sidebarWindowPaces(
  provider: WindowSource,
  now: Date,
): SidebarWindowPaces {
  const { session, weekly } = sidebarUsageWindows(provider);
  return {
    session: pacedWindow(session, FIVE_HOUR_MS, now),
    weekly: pacedWindow(weekly, WEEK_MS, now),
    extras: extraSidebarWindows(provider).map((window) => ({
      window,
      pace: windowPace(window, WEEK_MS, now),
    })),
  };
}

/** The most severe window pace of a provider, for the collapsed strip. */
export function providerPaceStatus(
  provider: ProviderUsage,
  now: Date,
): PaceStatus {
  const paces = sidebarWindowPaces(provider, now);
  return worstPaceStatus(
    [paces.session, paces.weekly, ...paces.extras]
      .filter((entry): entry is SidebarWindowPace => entry !== null)
      .map((entry) => entry.pace),
  );
}

export function sidebarUsageSummary(provider: ProviderUsage): string {
  const { session, weekly } = sidebarUsageWindows(provider);
  const parts: string[] = [];
  if (session !== null) {
    parts.push(`${formatUsedPercent(session.usedPercent)}% session`);
  }
  if (weekly !== null) {
    parts.push(`${formatUsedPercent(weekly.usedPercent)}% wk`);
  }
  return parts.length === 0 ? "—" : parts.join(" · ");
}

export function sidebarUsagePrimarySummary(provider: ProviderUsage): string {
  const { session, weekly } = sidebarUsageWindows(provider);
  const primary = session ?? weekly;
  return primary === null ? "—%" : `${formatUsedPercent(primary.usedPercent)}%`;
}

export function mergeLastKnownWindows<T extends AccountUsage>(
  current: T,
  previous: AccountUsage | undefined,
): T {
  if (
    current.status === "ok" ||
    previous === undefined ||
    previous.windows.length === 0
  ) {
    return current;
  }

  const labels = new Set(current.windows.map((window) => window.label));
  return {
    ...current,
    windows: [
      ...current.windows,
      ...previous.windows.filter((window) => !labels.has(window.label)),
    ],
  };
}

/**
 * Keep last-known values through errors. When the source request failed
 * (accounts null), keep the last account list. When the source answered,
 * its account list stands, and each failed account keeps its own last-known
 * windows, matched by account id.
 */
export function mergeLastKnownUsage(
  current: ProviderUsage,
  previous: ProviderUsage | undefined,
): ProviderUsage {
  // Snapshots cached by older versions have no accounts field.
  const previousAccounts = previous?.accounts ?? null;
  if (current.accounts === null) {
    const merged = mergeLastKnownWindows(current, previous);
    return current.status === "ok"
      ? merged
      : { ...merged, accounts: previousAccounts };
  }
  const accounts = current.accounts.map((account) =>
    mergeLastKnownWindows(
      account,
      account.accountId === null
        ? undefined
        : previousAccounts?.find(
            (candidate) => candidate.accountId === account.accountId,
          ),
    ),
  );
  const primary = accounts.find(
    (account) =>
      account.accountId !== null && account.accountId === current.accountId,
  );
  return primary === undefined
    ? { ...current, accounts }
    : { ...current, ...primary, accounts };
}

/** Claude has no five-hour window anymore. Hide it, also in cached data. */
export function withoutRetiredWindows(provider: ProviderUsage): ProviderUsage {
  if (provider.id !== "claudeCode") return provider;
  const keep = (windows: UsageWindow[]) =>
    windows.filter((window) => !isSessionLabel(window.label));
  return {
    ...provider,
    windows: keep(provider.windows),
    accounts:
      provider.accounts?.map((account) => ({
        ...account,
        windows: keep(account.windows),
      })) ?? null,
  };
}
