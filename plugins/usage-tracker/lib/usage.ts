export const PROVIDER_IDS = ["codex", "claudeCode", "cursor", "antigravity"] as const;

export type ProviderId = (typeof PROVIDER_IDS)[number];
export type ProviderStatus =
  | "ok"
  | "not_installed"
  | "unauthenticated"
  | "expired"
  | "error";

export interface UsageCost {
  usedUsdCents: number;
  limitUsdCents: number;
}

export interface RawUsageWindow {
  label: string;
  usedPercent: number;
  resetsAt: string | null;
  cost?: UsageCost;
}

export interface RawHealthyProviderUsage {
  status: "ok";
  accountEmail: string | null;
  planLabel: string | null;
  windows: RawUsageWindow[];
}

export type RawProviderUsage = (
  | RawHealthyProviderUsage
  | { status: "not_installed" }
  | { status: "unauthenticated" }
  | { status: "expired" }
  | {
      status: "error";
      message: string;
      planLabel?: string | null;
      accountEmail?: string | null;
    }
) & {
  /** Stable source identity of the account, for matching cached readings. */
  accountId?: string | null;
  /** One entry per account, when the source has an account list. */
  accounts?: RawProviderUsage[];
};

export interface RawUsageResponse {
  codex?: RawProviderUsage;
  claudeCode?: RawProviderUsage;
  "claude-code"?: RawProviderUsage;
  cursor?: RawProviderUsage;
  "acp-cursor"?: RawProviderUsage;
  antigravity?: RawProviderUsage;
}

export interface UsageWindow {
  label: string;
  usedPercent: number;
  barPercent: number;
  resetsAt: string | null;
  cost: UsageCost | null;
}

export interface AccountUsage {
  status: ProviderStatus;
  accountId: string | null;
  accountEmail: string | null;
  planLabel: string | null;
  message: string | null;
  windows: UsageWindow[];
}

export interface ProviderUsage extends AccountUsage {
  id: ProviderId;
  name: string;
  resetCreditsAvailable: number | null;
  /**
   * Each account of the source. Null when the source has no account list or
   * its request failed. The panel shows blocks for two or more.
   */
  accounts: AccountUsage[] | null;
}

export interface UsageSnapshot {
  fetchedAt: string;
  host: {
    id: string | null;
    name: string | null;
  };
  providers: ProviderUsage[];
}

interface ProviderDefinition {
  id: ProviderId;
  name: string;
  loginCommand: string;
  responseIds: readonly (keyof RawUsageResponse)[];
}

const PROVIDERS: readonly ProviderDefinition[] = [
  {
    id: "codex",
    name: "Codex",
    loginCommand: "codex login",
    responseIds: ["codex"],
  },
  {
    id: "claudeCode",
    name: "Claude Code",
    loginCommand: "claude",
    responseIds: ["claude-code", "claudeCode"],
  },
  {
    id: "cursor",
    name: "Cursor",
    loginCommand: "cursor-agent login",
    responseIds: ["acp-cursor", "cursor"],
  },
  {
    id: "antigravity",
    name: "Antigravity",
    loginCommand: "agy",
    responseIds: ["antigravity"],
  },
];

export const REQUEST_ERROR_MESSAGE =
  "Usage could not be loaded. Check the agent session and try again.";

export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) {
    throw new TypeError("Usage percentages must be finite numbers");
  }
  return Math.min(100, Math.max(0, value));
}

function finiteNumber(value: number, label: string): number {
  if (!Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
  return value;
}

function statusMessage(
  provider: ProviderDefinition,
  usage: Exclude<RawProviderUsage, RawHealthyProviderUsage>,
): string {
  switch (usage.status) {
    case "not_installed":
      return `${provider.name} is not installed on this machine.`;
    case "unauthenticated":
      return `Sign in with \`${provider.loginCommand}\`, then refresh usage.`;
    case "expired":
      return `The ${provider.name} session expired. Run \`${provider.loginCommand}\`, then refresh usage.`;
    case "error":
      return usage.message.trim() || `${provider.name} usage is unavailable.`;
  }
}

function normalizeAccount(
  definition: ProviderDefinition,
  usage: RawProviderUsage,
): AccountUsage {
  if (usage.status !== "ok") {
    return {
      status: usage.status,
      accountId: usage.accountId ?? null,
      accountEmail: usage.status === "error" ? (usage.accountEmail ?? null) : null,
      planLabel: usage.status === "error" ? (usage.planLabel ?? null) : null,
      message: statusMessage(definition, usage),
      windows: [],
    };
  }

  return {
    status: "ok",
    accountId: usage.accountId ?? null,
    accountEmail: usage.accountEmail,
    planLabel: usage.planLabel,
    message: null,
    windows: usage.windows.map((window) => ({
      label: window.label,
      usedPercent: finiteNumber(window.usedPercent, "usedPercent"),
      barPercent: clampPercent(window.usedPercent),
      resetsAt: window.resetsAt,
      cost:
        window.cost === undefined
          ? null
          : {
              usedUsdCents: finiteNumber(
                window.cost.usedUsdCents,
                "usedUsdCents",
              ),
              limitUsdCents: finiteNumber(
                window.cost.limitUsdCents,
                "limitUsdCents",
              ),
            },
    })),
  };
}

function normalizeProvider(
  definition: ProviderDefinition,
  usage: RawProviderUsage,
  resetCreditsAvailable: number | null,
): ProviderUsage {
  const accounts = usage.accounts;
  return {
    id: definition.id,
    name: definition.name,
    ...normalizeAccount(definition, usage),
    resetCreditsAvailable,
    accounts:
      accounts === undefined
        ? null
        : accounts.map((account) => normalizeAccount(definition, account)),
  };
}

export function normalizeUsage(
  response: RawUsageResponse,
  host: UsageSnapshot["host"],
  fetchedAt = new Date(),
  codexResetCreditsAvailable: number | null = null,
): UsageSnapshot {
  return {
    fetchedAt: fetchedAt.toISOString(),
    host,
    providers: PROVIDERS.map((provider) => {
      const usage = provider.responseIds
        .map((responseId) => response[responseId])
        .find((candidate) => candidate !== undefined);
      return normalizeProvider(
        provider,
        usage ?? { status: "not_installed" },
        provider.id === "codex" ? codexResetCreditsAvailable : null,
      );
    }),
  };
}

export function formatUsedPercent(value: number, locale?: string): string {
  if (!Number.isFinite(value)) return "—";
  return new Intl.NumberFormat(locale, {
    maximumFractionDigits: 1,
  }).format(value);
}

/** Short weekday and time, or null when the timestamp is missing or invalid. */
export function formatWeekdayTime(
  value: string | null,
  locale?: string,
): string | null {
  if (value === null) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(locale, {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

export function formatResetTime(
  value: string | null,
  locale?: string,
): string {
  const label = formatWeekdayTime(value, locale);
  return label === null ? "Reset unavailable" : `Resets ${label}`;
}

export function formatFetchedAt(value: string, locale?: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Updated recently";
  return `Updated ${new Intl.DateTimeFormat(locale, {
    hour: "numeric",
    minute: "2-digit",
  }).format(date)}`;
}

export function formatCost(cost: UsageCost, locale?: string): string {
  const format = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
  });
  return `${format.format(cost.usedUsdCents / 100)} of ${format.format(cost.limitUsdCents / 100)}`;
}

export function providerStatusLabel(status: ProviderStatus): string {
  switch (status) {
    case "ok":
      return "Available";
    case "not_installed":
      return "Not installed";
    case "unauthenticated":
      return "Sign in required";
    case "expired":
      return "Session expired";
    case "error":
      return "Unavailable";
  }
}
