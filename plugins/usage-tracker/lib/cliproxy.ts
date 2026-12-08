import type { RawProviderUsage, RawUsageWindow } from "./usage.ts";

const REQUEST_TIMEOUT_MS = 8_000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const CACHE_TTL_MS = 20_000;
/** After a rejected key, wait this long. The proxy bans IPs that fail repeatedly. */
export const REJECTED_KEY_BACKOFF_MS = 30 * 60_000;

export type CliproxyProvider = "claude" | "codex" | "antigravity";

const ANTIGRAVITY_QUOTA_URLS = [
  "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
  "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:retrieveUserQuotaSummary",
  "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
] as const;

const ANTIGRAVITY_LOAD_CODE_ASSIST_URL =
  "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";

const ANTIGRAVITY_HEADERS: Record<string, string> = {
  Authorization: "Bearer $TOKEN$",
  "Content-Type": "application/json",
  "User-Agent": "antigravity/hub/2.23.0 darwin/arm64",
};

const ANTIGRAVITY_PLAN_LABELS: Record<string, string> = {
  "free-tier": "Free",
  "g1-pro-tier": "Pro",
  "g1-ultra-tier": "Ultra",
  "g1-ultra-lite-tier": "Ultra Lite",
};

export interface CliproxyRequestBucket {
  time: string;
  success: number;
  failed: number;
}

export interface CliproxyCredential {
  /** Stable proxy identity of the credential. Never shown. */
  id: string;
  provider: string;
  /** Display label. Never an API key. */
  account: string;
  status: string;
  statusMessage: string;
  disabled: boolean;
  planLabel: string | null;
  success: number | null;
  failed: number | null;
  cooldowns: number;
  recent: CliproxyRequestBucket[];
  windows: RawUsageWindow[];
}

export interface CliproxyConfig {
  baseUrl: string;
  managementKey: string;
}

export class CliproxyError extends Error {}

/** Return a normalized base URL, or null when the value is not http(s). */
export function normalizeBaseUrl(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function num(value: unknown): number | null {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function epochToIso(seconds: number | null): string | null {
  return seconds === null ? null : new Date(seconds * 1000).toISOString();
}

function isFuture(seconds: number | null, now: Date): boolean {
  return seconds !== null && seconds * 1000 > now.getTime();
}

function modelLabel(modelId: string): string {
  const parts = modelId.replace(/^claude-/u, "").split("-");
  const family = parts[0] ?? modelId;
  if (family === "fable") return "Fable";
  const name = family.charAt(0).toUpperCase() + family.slice(1);
  const version = parts.slice(1).join(".");
  return version === "" ? name : `${name} ${version}`;
}

interface ClaudeWindowReading {
  usedPercent: number;
  reset: number;
}

function claudeWeekly(
  signals: Record<string, unknown> | null,
  now: Date,
): ClaudeWindowReading | null {
  const utilization = num(signals?.["Anthropic-Ratelimit-Unified-7d-Utilization"]);
  const reset = num(signals?.["Anthropic-Ratelimit-Unified-7d-Reset"]);
  // A reset time in the past means the reading is from the previous window.
  if (utilization === null || reset === null || !isFuture(reset, now)) {
    return null;
  }
  return { usedPercent: utilization * 100, reset };
}

/** Read usage for an active five-hour window. */
function claudeFiveHour(
  signals: Record<string, unknown> | null,
  now: Date,
): ClaudeWindowReading | null {
  const utilization = num(signals?.["Anthropic-Ratelimit-Unified-5h-Utilization"]);
  const reset = num(signals?.["Anthropic-Ratelimit-Unified-5h-Reset"]);
  if (utilization === null || reset === null || !isFuture(reset, now)) {
    return null;
  }
  return { usedPercent: utilization * 100, reset };
}

function claudeWindows(
  file: Record<string, unknown>,
  now: Date,
): RawUsageWindow[] {
  const signals = record(record(file.quota)?.signals);
  const windows: RawUsageWindow[] = [];
  // The proxy weights Max 5x at 1 and Max 20x at 4. Other weights need a live reading.
  const weight = num(file.weight);
  const fiveHour = claudeFiveHour(signals, now);
  if (weight !== 4 && (weight === 1 || fiveHour !== null)) {
    windows.push({
      label: "5-hour limit",
      usedPercent: fiveHour?.usedPercent ?? 0,
      resetsAt: epochToIso(fiveHour?.reset ?? null),
    });
  }
  const weekly = claudeWeekly(signals, now);
  if (weekly !== null) {
    windows.push({
      label: "Weekly limit",
      usedPercent: weekly.usedPercent,
      resetsAt: epochToIso(weekly.reset),
    });
  }

  // Model-scoped quotas show as extra rows when they have their own window.
  const seen = new Set(windows.map((window) => window.label));
  const models = record(file.model_quotas) ?? {};
  for (const [modelId, entry] of Object.entries(models)) {
    const signals = record(record(entry)?.signals);
    const reading = claudeWeekly(signals, now);
    if (reading === null) {
      // Fable always shows. A reset time in the past means the window has
      // reset since the last reading, so usage starts again at 0%.
      const label = modelLabel(modelId);
      if (label === "Fable" && !seen.has(label) && signals !== null) {
        seen.add(label);
        windows.push({ label, usedPercent: 0, resetsAt: null });
      }
      continue;
    }
    // The same reset time means the shared weekly pool. Readings from other
    // models in that pool differ only by when they were observed.
    if (weekly !== null && reading.reset === weekly.reset) continue;
    const label = modelLabel(modelId);
    if (seen.has(label)) continue;
    seen.add(label);
    windows.push({
      label,
      usedPercent: reading.usedPercent,
      resetsAt: epochToIso(reading.reset),
    });
  }
  return windows;
}

function codexWindowLabel(minutes: number): string {
  if (minutes === 10_080) return "Weekly limit";
  if (minutes === 300) return "5-hour limit";
  if (minutes === 1_440) return "Daily limit";
  return `${minutes}-minute limit`;
}

function codexWindows(
  file: Record<string, unknown>,
  now: Date,
): RawUsageWindow[] {
  const signals = record(record(file.quota)?.signals);
  const windows: RawUsageWindow[] = [];
  for (const slot of ["Primary", "Secondary"] as const) {
    const minutes = num(signals?.[`X-Codex-${slot}-Window-Minutes`]);
    const used = num(signals?.[`X-Codex-${slot}-Used-Percent`]);
    const resetAt = num(signals?.[`X-Codex-${slot}-Reset-At`]);
    if (minutes === null || minutes <= 0 || used === null) continue;
    if (resetAt !== null && !isFuture(resetAt, now)) continue;
    windows.push({
      label: codexWindowLabel(minutes),
      usedPercent: used,
      resetsAt: epochToIso(resetAt),
    });
  }
  return windows;
}

function antigravityGroupLabel(displayName: string): string {
  const trimmed = displayName.trim();
  if (/^gemini/iu.test(trimmed)) return "Gemini";
  if (/claude.*gpt|gpt.*claude/iu.test(trimmed)) return "Claude & GPT";
  return trimmed.replace(/\s+models$/iu, "") || "Antigravity";
}

function antigravityBucketOrder(windowName: string): number {
  const normalized = windowName.trim().toLowerCase();
  if (
    normalized === "5h" ||
    normalized === "five-hour" ||
    normalized === "five_hour"
  ) {
    return 0;
  }
  if (normalized === "weekly" || normalized === "week") return 1;
  return 2;
}

function antigravityWindowLabel(
  groupLabel: string,
  multiGroup: boolean,
  windowName: string,
  fallback: string,
): string {
  const normalized = windowName.trim().toLowerCase();
  let suffix: string;
  if (
    normalized === "5h" ||
    normalized === "five-hour" ||
    normalized === "five_hour"
  ) {
    suffix = multiGroup ? "5-hour" : "5-hour limit";
  } else if (normalized === "weekly" || normalized === "week") {
    suffix = multiGroup ? "Weekly" : "Weekly limit";
  } else {
    suffix = fallback || windowName || "Quota";
  }
  return multiGroup ? `${groupLabel} · ${suffix}` : suffix;
}

function parseIsoMs(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const normalized = trimmed.replace(/(\.\d{6})\d+/u, "$1");
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

/** Parse the response body of `v1internal:retrieveUserQuotaSummary`. */
export function parseAntigravityQuota(
  body: unknown,
  now: Date = new Date(),
): RawUsageWindow[] | null {
  const groups = record(body)?.groups;
  if (!Array.isArray(groups)) return null;

  const validGroups = groups
    .map((raw) => record(raw))
    .filter((entry): entry is Record<string, unknown> => entry !== null);
  const multiGroup = validGroups.length > 1;
  const windows: RawUsageWindow[] = [];
  const seen = new Set<string>();

  for (const group of validGroups) {
    const groupLabel = antigravityGroupLabel(
      str(group.displayName) || str(group.display_name),
    );
    const rawBuckets = Array.isArray(group.buckets) ? group.buckets : [];
    const buckets = rawBuckets
      .map((raw) => record(raw))
      .filter((entry): entry is Record<string, unknown> => entry !== null)
      .sort(
        (left, right) =>
          antigravityBucketOrder(str(left.window)) -
          antigravityBucketOrder(str(right.window)),
      );

    for (const bucket of buckets) {
      const remaining = num(
        bucket.remainingFraction ?? bucket.remaining_fraction,
      );
      if (remaining === null) continue;
      const clampedRemaining = Math.min(1, Math.max(0, remaining));
      const windowName = str(bucket.window);
      const fallback =
        str(bucket.displayName) ||
        str(bucket.display_name) ||
        str(bucket.bucketId) ||
        str(bucket.bucket_id);
      const label = antigravityWindowLabel(
        groupLabel,
        multiGroup,
        windowName,
        fallback,
      );
      if (seen.has(label)) continue;
      seen.add(label);

      const resetMs = parseIsoMs(
        str(bucket.resetTime) || str(bucket.reset_time),
      );
      if (resetMs !== null && resetMs <= now.getTime()) {
        windows.push({ label, usedPercent: 0, resetsAt: null });
      } else {
        windows.push({
          label,
          usedPercent: (1 - clampedRemaining) * 100,
          resetsAt: resetMs === null ? null : new Date(resetMs).toISOString(),
        });
      }
    }
  }

  return windows.length === 0 ? null : windows;
}

/** Parse the response body of `v1internal:loadCodeAssist`. */
export function parseAntigravityTier(body: unknown): {
  planLabel: string | null;
  projectId: string | null;
} {
  const data = record(body);
  if (data === null) return { planLabel: null, projectId: null };
  const paidTier = record(data.paidTier ?? data.paid_tier);
  const currentTier = record(data.currentTier ?? data.current_tier);
  const tier = str(paidTier?.id) !== "" ? paidTier : currentTier;
  const tierId = str(tier?.id);
  const planLabel =
    (tierId !== "" ? ANTIGRAVITY_PLAN_LABELS[tierId] : undefined) ??
    (str(tier?.name) || null);
  const projectId =
    str(data.cloudaicompanionProject) ||
    str(data.cloudaicompanion_project) ||
    null;
  return { planLabel, projectId };
}

function planLabel(file: Record<string, unknown>): string | null {
  const plan = str(record(file.id_token)?.plan_type);
  return plan === "" ? null : plan.charAt(0).toUpperCase() + plan.slice(1);
}

/**
 * A display label for a credential. For an API-key credential the proxy puts
 * the key itself in `account`, so that field is used for OAuth only.
 */
function accountLabel(file: Record<string, unknown>): string {
  if (str(file.email) !== "") return str(file.email);
  if (str(file.account_type) === "api_key") return str(file.label) || "API key";
  return str(file.account) || str(file.label) || str(file.name);
}

/** Read the `files` list of `GET /v0/management/auth-files`. */
export function parseAuthFiles(
  body: unknown,
  now: Date = new Date(),
): CliproxyCredential[] {
  const files = record(body)?.files;
  if (!Array.isArray(files)) {
    throw new CliproxyError("CLIProxyAPI returned an unexpected auth-files response.");
  }
  return files.flatMap((raw): CliproxyCredential[] => {
    const file = record(raw);
    if (file === null) return [];
    const provider = str(file.provider);
    const recent = Array.isArray(file.recent_requests)
      ? file.recent_requests.flatMap((bucket): CliproxyRequestBucket[] => {
          const entry = record(bucket);
          const success = num(entry?.success);
          const failed = num(entry?.failed);
          return entry === null || success === null || failed === null
            ? []
            : [{ time: str(entry.time), success, failed }];
        })
      : [];
    return [
      {
        provider,
        id: str(file.id) || str(file.name),
        account: accountLabel(file),
        status: str(file.status),
        statusMessage: str(file.status_message),
        disabled: file.disabled === true,
        planLabel: planLabel(file),
        success: num(file.success),
        failed: num(file.failed),
        cooldowns: Array.isArray(file.cooldowns) ? file.cooldowns.length : 0,
        recent,
        windows:
          provider === "claude"
            ? claudeWindows(file, now)
            : provider === "codex"
              ? codexWindows(file, now)
              : [],
      },
    ];
  });
}

function credentialUsage(credential: CliproxyCredential): RawProviderUsage {
  if (credential.status !== "" && credential.status !== "active") {
    return {
      status: "error",
      message:
        credential.statusMessage ||
        `The CLIProxyAPI credential is ${credential.status}.`,
      accountId: credential.id || null,
      accountEmail: credential.account || null,
      planLabel: credential.planLabel,
    };
  }
  return {
    status: "ok",
    accountId: credential.id || null,
    accountEmail: credential.account || null,
    planLabel: credential.planLabel,
    windows: credential.windows,
  };
}

/**
 * Map the enabled credentials of a provider to BB's raw usage shape. The
 * first healthy one is the provider's own reading. `accounts` holds a reading
 * for each, so the panel knows the proxy answered.
 */
export function toRawUsage(
  credentials: readonly CliproxyCredential[],
  provider: CliproxyProvider,
): RawProviderUsage {
  const matching = credentials.filter((credential) => credential.provider === provider);
  const enabled = matching.filter((candidate) => !candidate.disabled);
  const accounts = enabled.map(credentialUsage);
  const primary =
    accounts.find((account) => account.status === "ok") ?? accounts[0];
  if (primary === undefined) {
    return {
      status: "error",
      message:
        matching.length === 0
          ? "CLIProxyAPI has no credential for this provider."
          : "The CLIProxyAPI credential for this provider is disabled.",
      accounts,
    };
  }
  return { ...primary, accounts };
}

export type FetchLike = (
  url: string,
  init: {
    method?: string;
    headers: Record<string, string>;
    body?: string;
    signal: AbortSignal;
  },
) => Promise<{ status: number; text(): Promise<string> }>;

function parseJsonBody(value: unknown): unknown {
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value;
}

async function proxyApiCall(
  config: CliproxyConfig,
  fetchImpl: FetchLike,
  payload: {
    auth_index: string;
    method: string;
    url: string;
    header: Record<string, string>;
    data: string;
  },
): Promise<{ statusCode: number; body: unknown } | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${config.baseUrl}/v0/management/api-call`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.managementKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (response.status !== 200) return null;
    const text = (await response.text()).slice(0, MAX_BODY_BYTES);
    const envelope = record(parseJsonBody(text));
    if (envelope === null) return null;
    const statusCode = num(envelope.status_code);
    if (statusCode === null) return null;
    return { statusCode, body: parseJsonBody(envelope.body) };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchAntigravityQuota(
  config: CliproxyConfig,
  fetchImpl: FetchLike,
  authIndex: string,
  projectId: string,
  now: Date,
): Promise<RawUsageWindow[] | null> {
  const data = JSON.stringify({ project: projectId });
  for (const url of ANTIGRAVITY_QUOTA_URLS) {
    const result = await proxyApiCall(config, fetchImpl, {
      auth_index: authIndex,
      method: "POST",
      url,
      header: ANTIGRAVITY_HEADERS,
      data,
    });
    if (result === null || result.statusCode < 200 || result.statusCode >= 300) {
      continue;
    }
    const windows = parseAntigravityQuota(result.body, now);
    if (windows !== null) return windows;
  }
  return null;
}

async function enrichAntigravityCredentials(
  config: CliproxyConfig,
  fetchImpl: FetchLike,
  rawBody: unknown,
  credentials: CliproxyCredential[],
  now: Date,
): Promise<CliproxyCredential[]> {
  const rawFiles = record(rawBody)?.files;
  if (!Array.isArray(rawFiles)) return credentials;

  const metaById = new Map<string, { authIndex: string; projectId: string }>();
  for (const raw of rawFiles) {
    const file = record(raw);
    if (file === null || str(file.provider) !== "antigravity") continue;
    const id = str(file.id) || str(file.name);
    const authIndex = str(file.auth_index);
    const projectId = str(file.project_id);
    if (id !== "" && authIndex !== "") {
      metaById.set(id, { authIndex, projectId });
    }
  }

  return Promise.all(
    credentials.map(async (credential) => {
      if (
        credential.provider !== "antigravity" ||
        credential.disabled ||
        (credential.status !== "" && credential.status !== "active")
      ) {
        return credential;
      }
      const meta = metaById.get(credential.id);
      if (meta === undefined) return credential;

      const tierPromise = proxyApiCall(config, fetchImpl, {
        auth_index: meta.authIndex,
        method: "POST",
        url: ANTIGRAVITY_LOAD_CODE_ASSIST_URL,
        header: ANTIGRAVITY_HEADERS,
        data: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
      }).then((result) =>
        result !== null && result.statusCode >= 200 && result.statusCode < 300
          ? parseAntigravityTier(result.body)
          : { planLabel: null, projectId: null },
      );

      let windows: RawUsageWindow[] | null;
      let tier: { planLabel: string | null; projectId: string | null };
      if (meta.projectId !== "") {
        [windows, tier] = await Promise.all([
          fetchAntigravityQuota(
            config,
            fetchImpl,
            meta.authIndex,
            meta.projectId,
            now,
          ),
          tierPromise,
        ]);
      } else {
        tier = await tierPromise;
        windows =
          tier.projectId === null
            ? null
            : await fetchAntigravityQuota(
                config,
                fetchImpl,
                meta.authIndex,
                tier.projectId,
                now,
              );
      }

      if (windows === null) {
        return {
          ...credential,
          planLabel: tier.planLabel ?? credential.planLabel,
        };
      }
      return {
        ...credential,
        planLabel: tier.planLabel ?? credential.planLabel,
        windows,
      };
    }),
  );
}

interface CacheEntry {
  at: number;
  credentials: CliproxyCredential[];
}

const cache = new Map<string, CacheEntry>();
const rejectedUntil = new Map<string, number>();

function cacheKey(config: CliproxyConfig): string {
  return `${config.baseUrl}\u0000${config.managementKey}`;
}

/** Clear module state. Tests use this. */
export function resetCliproxyState(): void {
  cache.clear();
  rejectedUntil.clear();
}

/**
 * Fetch the credentials. A rejected key blocks further calls for 30 minutes,
 * because repeated failed logins ban the caller's IP on the proxy.
 */
export async function loadCliproxyCredentials(
  config: CliproxyConfig,
  fetchImpl: FetchLike = fetch,
  now: Date = new Date(),
): Promise<CliproxyCredential[]> {
  const key = cacheKey(config);
  const blockedUntil = rejectedUntil.get(key);
  if (blockedUntil !== undefined && blockedUntil > now.getTime()) {
    throw new CliproxyError(
      "CLIProxyAPI rejected the management key. Fix the key in the plugin settings.",
    );
  }
  const cached = cache.get(key);
  if (cached !== undefined && now.getTime() - cached.at < CACHE_TTL_MS) {
    return cached.credentials;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${config.baseUrl}/v0/management/auth-files`, {
      headers: { authorization: `Bearer ${config.managementKey}` },
      signal: controller.signal,
    });
    const text = (await response.text()).slice(0, MAX_BODY_BYTES);
    if (response.status === 401 || response.status === 403) {
      if (/banned/iu.test(text)) {
        rejectedUntil.set(key, now.getTime() + REJECTED_KEY_BACKOFF_MS);
        throw new CliproxyError("CLIProxyAPI banned this IP. Try again later.");
      }
      rejectedUntil.set(key, now.getTime() + REJECTED_KEY_BACKOFF_MS);
      throw new CliproxyError(
        "CLIProxyAPI rejected the management key. Fix the key in the plugin settings.",
      );
    }
    if (response.status !== 200) {
      throw new CliproxyError(`CLIProxyAPI answered with HTTP ${response.status}.`);
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new CliproxyError("CLIProxyAPI returned a response that is not JSON.");
    }
    const parsed = parseAuthFiles(body, now);
    const credentials = await enrichAntigravityCredentials(
      config,
      fetchImpl,
      body,
      parsed,
      now,
    );
    cache.set(key, { at: now.getTime(), credentials });
    return credentials;
  } catch (error) {
    if (error instanceof CliproxyError) throw error;
    throw new CliproxyError(
      error instanceof Error && error.name === "AbortError"
        ? "CLIProxyAPI did not answer in time."
        : "CLIProxyAPI is unreachable.",
    );
  } finally {
    clearTimeout(timer);
  }
}
