import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import {
  CliproxyError,
  loadCliproxyCredentials,
  normalizeBaseUrl,
  parseAntigravityQuota,
  parseAntigravityTier,
  parseAuthFiles,
  resetCliproxyState,
  toRawUsage,
} from "../lib/cliproxy.ts";
import {
  sidebarUsageWindows,
  sidebarWindowPaces,
} from "../lib/sidebar-usage.ts";
import { normalizeUsage } from "../lib/usage.ts";

const NOW = new Date("2026-11-12T19:00:00Z");
const nowSeconds = NOW.getTime() / 1000;
const FUTURE = String(nowSeconds + 6 * 86_400);
const PAST = String(nowSeconds - 3_600);

function claudeSignals(utilization: string, reset: string) {
  return {
    "Anthropic-Ratelimit-Unified-7d-Utilization": utilization,
    "Anthropic-Ratelimit-Unified-7d-Reset": reset,
  };
}

function authFiles() {
  return {
    files: [
      {
        provider: "claude",
        account: "me@example.com",
        status: "active",
        success: 10,
        failed: 1,
        cooldowns: [],
        recent_requests: [{ time: "16:40-16:50", success: 5, failed: 0 }],
        quota: { signals: claudeSignals("0.01", FUTURE) },
        model_quotas: {
          "claude-opus-5-5": { signals: claudeSignals("0.01", FUTURE) },
          "claude-haiku-5-5": { signals: claudeSignals("0.0", FUTURE) },
          "claude-fable-5-2": {
            signals: claudeSignals("0.17", String(nowSeconds + 86_400)),
          },
          "claude-sonnet-5": { signals: claudeSignals("0.21", PAST) },
        },
      },
      {
        provider: "codex",
        account: "me@example.com",
        status: "active",
        id_token: { plan_type: "pro" },
        quota: {
          signals: {
            "X-Codex-Primary-Window-Minutes": "10080",
            "X-Codex-Primary-Used-Percent": "54",
            "X-Codex-Primary-Reset-At": FUTURE,
            "X-Codex-Secondary-Window-Minutes": "0",
            "X-Codex-Secondary-Used-Percent": "0",
          },
        },
      },
    ],
  };
}

beforeEach(() => resetCliproxyState());

test("normalizeBaseUrl accepts http(s) only and drops the path", () => {
  assert.equal(
    normalizeBaseUrl(" https://host.ts.net:8317/v0/x "),
    "https://host.ts.net:8317",
  );
  assert.equal(normalizeBaseUrl("ftp://host"), null);
  assert.equal(normalizeBaseUrl("nope"), null);
  assert.equal(normalizeBaseUrl(""), null);
});

test("parseAuthFiles maps Claude weekly and model windows, skips stale ones", () => {
  const [claude] = parseAuthFiles(authFiles(), NOW);
  assert.ok(claude);
  assert.deepEqual(
    claude.windows.map((window) => [window.label, window.usedPercent]),
    [
      ["Weekly limit", 1],
      ["Fable", 17],
    ],
  );
  assert.equal(claude.success, 10);
  assert.equal(claude.recent.length, 1);
});

test("parseAuthFiles maps Codex windows and plan", () => {
  const codex = parseAuthFiles(authFiles(), NOW)[1];
  assert.ok(codex);
  assert.equal(codex.planLabel, "Pro");
  assert.deepEqual(
    codex.windows.map((window) => [window.label, window.usedPercent]),
    [["Weekly limit", 54]],
  );
});

test("toRawUsage reports missing and disabled credentials as errors", () => {
  const credentials = parseAuthFiles(authFiles(), NOW);
  assert.equal(toRawUsage(credentials, "claude").status, "ok");
  assert.equal(toRawUsage([], "codex").status, "error");
  const disabled = credentials.map((credential) => ({
    ...credential,
    disabled: true,
  }));
  assert.equal(toRawUsage(disabled, "claude").status, "error");
});

test("parseAuthFiles rejects an unexpected body", () => {
  assert.throws(() => parseAuthFiles({ nope: 1 }, NOW), CliproxyError);
});

test("a rejected key blocks further calls for 30 minutes", async () => {
  let calls = 0;
  const config = { baseUrl: "https://p.example:8317", managementKey: "bad" };
  const fetchImpl = async () => {
    calls += 1;
    return { status: 401, text: async () => '{"error":"invalid management key"}' };
  };
  await assert.rejects(loadCliproxyCredentials(config, fetchImpl, NOW), CliproxyError);
  await assert.rejects(loadCliproxyCredentials(config, fetchImpl, NOW), CliproxyError);
  assert.equal(calls, 1);
  const later = new Date(NOW.getTime() + 31 * 60_000);
  await assert.rejects(loadCliproxyCredentials(config, fetchImpl, later), CliproxyError);
  assert.equal(calls, 2);
});

test("a good response is cached for a short time and never leaks the key", async () => {
  let calls = 0;
  const config = { baseUrl: "https://p.example:8317", managementKey: "secret-key" };
  const fetchImpl = async (
    _url: string,
    init: { headers: Record<string, string> },
  ) => {
    calls += 1;
    assert.equal(init.headers.authorization, "Bearer secret-key");
    return { status: 200, text: async () => JSON.stringify(authFiles()) };
  };
  const first = await loadCliproxyCredentials(config, fetchImpl, NOW);
  await loadCliproxyCredentials(config, fetchImpl, NOW);
  assert.equal(calls, 1);
  assert.equal(first.length, 2);
  assert.ok(!JSON.stringify(first).includes("secret-key"));
});

test("network failures become a friendly error", async () => {
  const config = { baseUrl: "https://p.example:8317", managementKey: "k" };
  await assert.rejects(
    loadCliproxyCredentials(
      config,
      async () => {
        throw new Error("ECONNREFUSED");
      },
      NOW,
    ),
    /unreachable/u,
  );
});

test("Fable shows as 0% with no reset when its window has passed", () => {
  const body = authFiles();
  const claude = body.files[0];
  assert.ok(claude?.model_quotas);
  claude.model_quotas["claude-fable-5-2"] = {
    signals: claudeSignals("0.17", PAST),
  };
  const [parsed] = parseAuthFiles(body, NOW);
  assert.deepEqual(
    parsed?.windows.map((window) => [window.label, window.usedPercent, window.resetsAt]),
    [
      ["Weekly limit", 1, new Date(Number(FUTURE) * 1000).toISOString()],
      ["Fable", 0, null],
    ],
  );
});

function claudeFile(
  account: string,
  weekly: string,
  extra: Record<string, unknown> = {},
  fiveHour: string | null = null,
) {
  return {
    provider: "claude",
    name: `claude-${account}.json`,
    account,
    status: "active",
    quota: {
      signals: {
        ...claudeSignals(weekly, FUTURE),
        ...(fiveHour === null
          ? {}
          : {
              "Anthropic-Ratelimit-Unified-5h-Utilization": fiveHour,
              "Anthropic-Ratelimit-Unified-5h-Reset": String(nowSeconds + 3_600),
            }),
      },
    },
    ...extra,
  };
}

test("an API-key credential never shows its key as the label", () => {
  const [credential] = parseAuthFiles(
    {
      files: [
        {
          provider: "claude",
          name: "claude-api-key-1",
          account_type: "api_key",
          account: "sk-dummy-not-a-real-key",
          status: "active",
        },
      ],
    },
    NOW,
  );
  assert.equal(credential?.account, "API key");
  assert.equal(credential?.id, "claude-api-key-1");
});

test("Claude shows active and idle Max 5x windows and omits the Max 20x window", () => {
  const credentials = parseAuthFiles(
    {
      files: [
        claudeFile("active-5x", "0.01", { weight: 1 }, "0.11"),
        claudeFile("idle-5x", "0.02", { weight: 1 }),
        claudeFile("max-20x", "0.71", { weight: 4 }, "0.11"),
      ],
    },
    NOW,
  );
  const usage = toRawUsage(credentials, "claude");
  const panel = normalizeUsage({ claudeCode: usage }, { id: null, name: "CLIProxyAPI" })
    .providers.find((provider) => provider.id === "claudeCode");
  assert.deepEqual(
    panel?.accounts?.map((account) => {
      const rows = sidebarUsageWindows(account);
      return [
        account.accountId,
        rows.session?.usedPercent ?? null,
        rows.session?.resetsAt ?? null,
        rows.weekly?.usedPercent,
      ];
    }),
    [
      ["claude-active-5x.json", 11, new Date((nowSeconds + 3_600) * 1000).toISOString(), 1],
      ["claude-idle-5x.json", 0, null, 2],
      ["claude-max-20x.json", null, null, 71],
    ],
  );
});

test("a past 5-hour reset clears Max 5x usage and its reset time", () => {
  const file = claudeFile("reset-5x", "0.01", { weight: 1 }, "0.11");
  file.quota.signals["Anthropic-Ratelimit-Unified-5h-Reset"] = PAST;
  const [claude] = parseAuthFiles({ files: [file] }, NOW);
  assert.deepEqual(claude?.windows[0], {
    label: "5-hour limit",
    usedPercent: 0,
    resetsAt: null,
  });
});

test("one Claude account gives a one-entry accounts list", () => {
  const credentials = parseAuthFiles({ files: [claudeFile("a@example.com", "0.3")] }, NOW);
  const usage = toRawUsage(credentials, "claude");
  assert.equal(usage.status, "ok");
  assert.equal(usage.accounts?.length, 1);
});

test("every enabled Claude account gets its own reading", () => {
  const credentials = parseAuthFiles(
    {
      files: [
        claudeFile("c@example.com", "0.9", {
          status: "error",
          status_message: "token expired",
        }),
        claudeFile("a@example.com", "0.3"),
        authFiles().files[1],
        claudeFile("b@example.com", "0.6"),
        claudeFile("d@example.com", "0.1", { disabled: true }),
      ],
    },
    NOW,
  );
  const usage = toRawUsage(credentials, "claude");
  assert.equal(usage.status, "ok");
  // The first healthy account is the provider's own reading.
  assert.equal(usage.status === "ok" ? usage.accountEmail : null, "a@example.com");
  assert.deepEqual(
    usage.accounts?.map((account) => [
      account.status,
      account.status === "ok" || account.status === "error"
        ? account.accountEmail
        : null,
      account.status === "ok"
        ? account.windows.map((window) => [window.label, window.usedPercent])
        : account.status === "error"
          ? account.message
          : null,
    ]),
    [
      ["error", "c@example.com", "token expired"],
      ["ok", "a@example.com", [["Weekly limit", 30]]],
      ["ok", "b@example.com", [["Weekly limit", 60]]],
    ],
  );
  assert.equal(toRawUsage(credentials, "codex").accounts?.length, 1);
});

test("parseAntigravityQuota maps groups, sorts 5h before weekly, and clears past resets", () => {
  const future5h = new Date(NOW.getTime() + 3 * 3_600_000).toISOString();
  const futureWeek = new Date(NOW.getTime() + 5 * 86_400_000).toISOString();
  const pastReset = new Date(NOW.getTime() - 60_000).toISOString();
  const windows = parseAntigravityQuota(
    {
      groups: [
        {
          displayName: "Gemini Models",
          buckets: [
            {
              bucketId: "gemini-weekly",
              window: "weekly",
              resetTime: futureWeek,
              remainingFraction: 0.9,
            },
            {
              bucketId: "gemini-5h",
              window: "5h",
              resetTime: future5h,
              remainingFraction: 0.75,
            },
          ],
        },
        {
          displayName: "Claude and GPT models",
          buckets: [
            {
              bucketId: "3p-weekly",
              window: "weekly",
              remainingFraction: 1,
            },
            {
              bucketId: "3p-5h",
              window: "5h",
              resetTime: pastReset,
              remainingFraction: 0.4,
            },
          ],
        },
      ],
    },
    NOW,
  );
  assert.ok(windows);
  assert.deepEqual(
    windows.map((window) => [
      window.label,
      Math.round(window.usedPercent),
      window.resetsAt,
    ]),
    [
      ["Gemini · 5-hour", 25, future5h],
      ["Gemini · Weekly", 10, futureWeek],
      ["Claude & GPT · 5-hour", 0, null],
      ["Claude & GPT · Weekly", 0, null],
    ],
  );
});

test("parseAntigravityTier prefers paidTier over currentTier and extracts project", () => {
  assert.deepEqual(
    parseAntigravityTier({
      currentTier: { id: "free-tier", name: "Antigravity" },
      paidTier: { id: "g1-ultra-lite-tier", name: "Google AI Ultra" },
      cloudaicompanionProject: "aicode-consumers",
    }),
    { planLabel: "Ultra Lite", projectId: "aicode-consumers" },
  );
  assert.deepEqual(
    parseAntigravityTier({
      currentTier: { id: "free-tier", name: "Antigravity" },
    }),
    { planLabel: "Free", projectId: null },
  );
});

test("loadCliproxyCredentials enriches Antigravity credentials via api-call", async () => {
  const future5h = new Date(NOW.getTime() + 2 * 3_600_000).toISOString();
  const futureWeek = new Date(NOW.getTime() + 6 * 86_400_000).toISOString();
  const config = { baseUrl: "https://p.example:8317", managementKey: "secret" };
  const fetchImpl = async (
    url: string,
    init: { method?: string; headers: Record<string, string>; body?: string },
  ) => {
    if (url.endsWith("/v0/management/auth-files")) {
      return {
        status: 200,
        text: async () =>
          JSON.stringify({
            files: [
              {
                provider: "antigravity",
                id: "antigravity-1.json",
                email: "me@example.com",
                auth_index: "idx_1",
                project_id: "proj_1",
                status: "active",
                disabled: false,
                success: 17,
                failed: 0,
              },
            ],
          }),
      };
    }
    assert.equal(init.method, "POST");
    const req = JSON.parse(init.body ?? "{}") as { url: string; auth_index: string };
    assert.equal(req.auth_index, "idx_1");
    if (req.url.includes("loadCodeAssist")) {
      return {
        status: 200,
        text: async () =>
          JSON.stringify({
            status_code: 200,
            body: JSON.stringify({
              paidTier: { id: "g1-ultra-lite-tier", name: "Google AI Ultra" },
            }),
          }),
      };
    }
    return {
      status: 200,
      text: async () =>
        JSON.stringify({
          status_code: 200,
          body: JSON.stringify({
            groups: [
              {
                displayName: "Gemini Models",
                buckets: [
                  {
                    bucketId: "gemini-5h",
                    window: "5h",
                    resetTime: future5h,
                    remainingFraction: 0.5,
                  },
                  {
                    bucketId: "gemini-weekly",
                    window: "weekly",
                    resetTime: futureWeek,
                    remainingFraction: 0.9,
                  },
                ],
              },
              {
                displayName: "Claude and GPT models",
                buckets: [
                  {
                    bucketId: "3p-5h",
                    window: "5h",
                    resetTime: future5h,
                    remainingFraction: 0.4,
                  },
                ],
              },
            ],
          }),
        }),
    };
  };

  const credentials = await loadCliproxyCredentials(config, fetchImpl, NOW);
  const usage = toRawUsage(credentials, "antigravity");
  assert.equal(usage.status, "ok");
  assert.equal(usage.planLabel, "Ultra Lite");
  assert.equal(usage.accountEmail, "me@example.com");

  const panel = normalizeUsage(
    { antigravity: usage },
    { id: null, name: "CLIProxyAPI" },
    NOW,
  ).providers.find((provider) => provider.id === "antigravity");
  assert.ok(panel);
  const paces = sidebarWindowPaces(panel, NOW);
  assert.equal(paces.session?.window.label, "Gemini · 5-hour");
  assert.equal(paces.weekly?.window.label, "Gemini · Weekly");
  assert.equal(paces.extras.length, 1);
  assert.equal(paces.extras[0]?.window.label, "Claude & GPT · 5-hour");
  // 3h elapsed out of 5h (60%) at 60% used -> projected 100% (at_risk), not 7-day pace.
  assert.equal(paces.extras[0]?.pace.status, "at_risk");
});
