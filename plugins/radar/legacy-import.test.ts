import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { closeReasonSchema, type Item } from "./contract";
import {
  SETTINGS_MARKER_KEY,
  importLegacySettings,
  importLegacyStore,
  readLegacySettings,
  readStoredSettingKeys,
  type SettingsTarget,
} from "./legacy-import";
import { createInboxPlugin } from "./server";
import { createStore, type NewItem } from "./store";

const T0 = 1_800_000_000_000;
const dirs: string[] = [];
const CARD = {
  interactionId: "int_1",
  headline: "Pick",
  decisions: [{ question: "Pick?", context: "", options: [{ label: "A", does: "a" }], suggested: 0, links: [] }],
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "radar-import-"));
  dirs.push(dir);
  return dir;
}

const ask = (n: number, extra: Partial<NewItem> = {}): NewItem => ({
  threadId: `thr_${n % 3}`,
  projectId: "proj_1",
  threadTitle: `Thread ${n % 3}`,
  projectName: "Project",
  parentThreadId: n % 2 ? "thr_parent" : null,
  kind: (["decide", "approve", "do"] as const)[n % 3]!,
  question: `Question ${n}?`,
  context: `Context ${n}`,
  options: n % 2 ? ["Yes", "No"] : null,
  recommendation: n % 2 ? "Yes" : null,
  ref: null,
  key: n % 4 === 0 ? `deploy:server-${n}` : undefined,
  source: "tool",
  card: null,
  ...extra,
});

/**
 * An Inbox data.db in WAL mode, shaped like the live one: open, read,
 * snoozed, and closed items with every close reason, a decision card,
 * rejected examples, and the detection log. The writer stays open, so part
 * of the data sits in the WAL file, as on a running server.
 */
function legacyInbox(dir: string) {
  const path = join(dir, "plugins", "inbox", "data.db");
  mkdirSync(join(dir, "plugins", "inbox"), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  let clock = T0;
  const store = createStore(db, () => clock);
  const ids: string[] = [];
  let n = 0;
  const add = (extra: Partial<NewItem> = {}) => {
    clock += 1000;
    const item = store.insert(ask(n++, extra));
    ids.push(item.id);
    return item;
  };
  add();
  store.markRead(add().id);
  store.snooze(add().id, T0 + 86_400_000 * 30);
  add({ source: "card", card: CARD });
  for (const reason of closeReasonSchema.options) {
    store.close(add().id, reason, reason === "answered" ? "Yes" : null);
  }
  store.addExample(store.require(ids.at(-1)!), "A status report, not a question");
  store.addExample(store.require(ids.at(-2)!), "Already handled");
  for (let i = 0; i < 5; i++) {
    store.logDetection({
      threadId: "thr_0", at: T0 + i, outcome: "no-ask", scores: null, passTwoRan: false,
      createdIds: [], repeatedIds: [], resolvedIds: [], durationMs: 12, error: null,
    });
  }
  return { path, db, store, ids };
}

function dump(db: Database.Database, table: string): unknown[] {
  return db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all();
}

function hashFiles(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    out[path] = createHash("sha256").update(readFileSync(path)).digest("hex");
  }
  return out;
}

function counts(db: Database.Database) {
  return db.prepare(`SELECT status, close_reason, COUNT(*) AS n FROM items GROUP BY 1, 2 ORDER BY 1, 2`).all();
}

describe("importLegacyStore", () => {
  it("copies every item, example, and log row as it is, and keeps the old files unchanged", () => {
    const dir = tempDir();
    const legacy = legacyInbox(dir);
    const before = hashFiles(join(dir, "plugins", "inbox"));
    const target = new Database(":memory:");
    createStore(target, () => T0);

    const result = importLegacyStore(target, legacy.path, T0);

    expect(result).toMatchObject({
      status: "imported",
      copied: { items: legacy.ids.length, rejected_examples: 2, detection_log: 5 },
      legacy: { items: legacy.ids.length, rejected_examples: 2, detection_log: 5 },
    });
    for (const table of ["items", "rejected_examples", "detection_log"]) {
      expect(dump(target, table)).toEqual(dump(legacy.db, table));
    }
    expect(counts(target)).toEqual(counts(legacy.db));
    expect(new Set((counts(target) as { status: string }[]).map((row) => row.status))).toEqual(
      new Set(["open", "snoozed", "closed"]),
    );
    expect(hashFiles(join(dir, "plugins", "inbox"))).toEqual(before);
  });

  it("runs once: a second run copies nothing and changes nothing", () => {
    const dir = tempDir();
    const legacy = legacyInbox(dir);
    const target = new Database(":memory:");
    const store = createStore(target, () => T0);
    importLegacyStore(target, legacy.path, T0);
    // Radar works on after the import; a later load must not undo that.
    store.close(legacy.ids[0]!, "dismissed");
    const after = dump(target, "items");

    expect(importLegacyStore(target, legacy.path, T0 + 1)).toEqual({ status: "already-imported", source: "inbox" });
    expect(dump(target, "items")).toEqual(after);
  });

  it("completes a retry without duplicates or overwrites", () => {
    const dir = tempDir();
    const legacy = legacyInbox(dir);
    const target = new Database(":memory:");
    const store = createStore(target, () => T0);
    // A row that is already there (by id, or by card interaction) wins.
    const first = legacy.store.require(legacy.ids[0]!);
    store.insert({ ...ask(99), source: "card", card: CARD });
    target.prepare(`INSERT INTO items (id, thread_id, kind, question, question_norm, source, status, created_at, updated_at, last_asked_at, ask_count)
      VALUES (?, 'thr_x', 'do', 'Mine', 'mine', 'tool', 'open', 1, 1, 1, 1)`).run(first.id);

    const result = importLegacyStore(target, legacy.path, T0);

    expect(result).toMatchObject({ status: "imported", copied: { items: legacy.ids.length - 2 } });
    expect(store.require(first.id).question).toBe("Mine");
    expect((target.prepare(`SELECT COUNT(*) AS n FROM items`).get() as { n: number }).n).toBe(legacy.ids.length);
  });

  it("keeps every legacy log row and Radar's newer rows when Radar logged before a retry", () => {
    const dir = tempDir();
    const legacy = legacyInbox(dir);
    const legacyLog = dump(legacy.db, "detection_log");
    const target = new Database(":memory:");
    const store = createStore(target, () => T0);
    // A failed first import: Radar ran and logged with ids 1..3, the same ids as legacy rows.
    for (let i = 0; i < 3; i++) {
      store.logDetection({
        threadId: "thr_radar", at: T0 + 100 + i, outcome: "no-ask", scores: null, passTwoRan: false,
        createdIds: [], repeatedIds: [], resolvedIds: [], durationMs: 1, error: null,
      });
    }

    expect(importLegacyStore(target, legacy.path, T0)).toMatchObject({
      status: "imported", copied: { detection_log: legacyLog.length },
    });
    const rows = target.prepare(`SELECT * FROM detection_log ORDER BY id`).all() as { id: number; thread_id: string }[];
    expect(rows.slice(0, legacyLog.length)).toEqual(legacyLog);
    expect(rows.slice(legacyLog.length).map((row) => row.thread_id)).toEqual(["thr_radar", "thr_radar", "thr_radar"]);
    // The next row goes above every id, so the newest-first prune keeps Radar's rows.
    store.logDetection({
      threadId: "thr_next", at: T0 + 200, outcome: "no-ask", scores: null, passTwoRan: false,
      createdIds: [], repeatedIds: [], resolvedIds: [], durationMs: 1, error: null,
    });
    const last = target.prepare(`SELECT thread_id FROM detection_log ORDER BY id DESC LIMIT 1`).get() as { thread_id: string };
    expect(last.thread_id).toBe("thr_next");
  });

  it("reads an older Inbox schema without the newer columns", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "old"));
    const path = join(dir, "old", "data.db");
    const old = new Database(path);
    old.exec(`CREATE TABLE items (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, project_id TEXT, thread_title TEXT,
      project_name TEXT, parent_thread_id TEXT, kind TEXT NOT NULL, question TEXT NOT NULL, question_norm TEXT NOT NULL,
      context TEXT, options TEXT, recommendation TEXT, ref TEXT, source TEXT NOT NULL, card TEXT, interaction_id TEXT,
      status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_asked_at INTEGER NOT NULL,
      ask_count INTEGER NOT NULL, read_at INTEGER, snoozed_until INTEGER, closed_at INTEGER, close_reason TEXT,
      answer TEXT, message_seq INTEGER)`);
    old.exec(`INSERT INTO items VALUES ('inb_old', 'thr_a', NULL, NULL, NULL, NULL, 'do', 'Old?', 'old', NULL, NULL,
      NULL, NULL, 'tool', NULL, NULL, 'open', 1, 1, 1, 1, NULL, NULL, NULL, NULL, NULL, NULL)`);
    old.close();
    const target = new Database(":memory:");
    const store = createStore(target, () => T0);

    expect(importLegacyStore(target, path, T0)).toMatchObject({
      status: "imported",
      copied: { items: 1, rejected_examples: 0, detection_log: 0 },
    });
    expect(store.require("inb_old")).toMatchObject({ question: "Old?", excerpt: null, status: "open" });
  });

  it("does nothing and sets no marker when there is no Inbox data", () => {
    const target = new Database(":memory:");
    createStore(target, () => T0);
    const path = join(tempDir(), "plugins", "inbox", "data.db");
    expect(importLegacyStore(target, path, T0)).toEqual({ status: "no-legacy-data", source: "inbox" });
    expect(target.prepare(`SELECT COUNT(*) AS n FROM radar_legacy_import`).get()).toEqual({ n: 0 });
  });
});

// ---------------------------------------------------------------------------
// Settings

function legacyBbDb(dir: string) {
  const db = new Database(join(dir, "bb.db"));
  db.exec(`CREATE TABLE plugin_settings (plugin_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
    updated_at INTEGER NOT NULL, PRIMARY KEY (plugin_id, key))`);
  db.exec(`CREATE TABLE plugin_kv (plugin_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
    updated_at INTEGER NOT NULL, PRIMARY KEY (plugin_id, key))`);
  const setting = db.prepare(`INSERT INTO plugin_settings VALUES (?, ?, ?, 1)`);
  setting.run("inbox", "feedbackThreadId", JSON.stringify("thr_feedback"));
  setting.run("inbox", "askThreshold", JSON.stringify(0.7));
  setting.run("inbox", "pings", JSON.stringify(false));
  setting.run("inbox", "retired", JSON.stringify("x"));
  setting.run("home", "name", JSON.stringify("Hampus"));
  setting.run("other", "nudgeHour", JSON.stringify(3));
  db.prepare(`INSERT INTO plugin_kv VALUES ('inbox', 'nudge-date', ?, 1)`).run(JSON.stringify("2026-12-17"));
  db.prepare(`INSERT INTO plugin_kv VALUES ('other', 'x', '1', 1)`).run();
  db.close();
  mkdirSync(join(dir, "plugins", "inbox", "secrets"), { recursive: true });
  writeFileSync(join(dir, "plugins", "inbox", "secrets", "openaiApiKey"), "sk-legacy-key");
}

function fakeTarget(): SettingsTarget & { values: Record<string, unknown>; store: Map<string, unknown> } {
  const store = new Map<string, unknown>();
  const values: Record<string, unknown> = {};
  return {
    values,
    store,
    stored: () => new Set(Object.keys(values)),
    keys: { openaiApiKey: "string", feedbackThreadId: "string", askThreshold: "number", pings: "boolean", name: "string", nudgeHour: "number" },
    async set(next) {
      Object.assign(values, next);
    },
    kv: {
      async get<T>(key: string) {
        return store.get(key) as T | undefined;
      },
      async set(key: string, value: unknown) {
        store.set(key, value);
      },
    },
  };
}

describe("importLegacySettings", () => {
  it("copies the Inbox and Home settings, the secret, and the kv rows once", async () => {
    const dir = tempDir();
    legacyBbDb(dir);
    const before = hashFiles(dir);
    const target = fakeTarget();
    const read = () => readLegacySettings(dir, ["openaiApiKey"]);

    expect(await importLegacySettings(target, read, T0)).toEqual({
      status: "imported",
      settings: ["askThreshold", "feedbackThreadId", "pings", "name", "openaiApiKey"],
      kv: ["nudge-date"],
    });
    expect(target.values).toEqual({
      feedbackThreadId: "thr_feedback",
      askThreshold: 0.7,
      pings: false,
      name: "Hampus",
      openaiApiKey: "sk-legacy-key",
    });
    expect(target.store.get("nudge-date")).toBe("2026-12-17");
    expect(hashFiles(dir)).toEqual(before);

    target.values.feedbackThreadId = "thr_changed_in_radar";
    expect(await importLegacySettings(target, read, T0 + 1)).toEqual({ status: "already-imported" });
    expect(target.values.feedbackThreadId).toBe("thr_changed_in_radar");
  });

  it("keeps the settings and secrets that Radar already stores", async () => {
    const dir = tempDir();
    legacyBbDb(dir);
    const target = fakeTarget();
    // Set in Radar before the import ran, or by a load that failed before its marker.
    target.values.pings = true;
    target.values.openaiApiKey = "sk-rotated-in-radar";

    await importLegacySettings(target, () => readLegacySettings(dir, ["openaiApiKey"]), T0);

    expect(target.values).toMatchObject({ pings: true, openaiApiKey: "sk-rotated-in-radar", askThreshold: 0.7 });
  });

  it("finds Radar's stored setting keys and secrets in bb.db and its secret files", () => {
    const dir = tempDir();
    legacyBbDb(dir);
    const db = new Database(join(dir, "bb.db"));
    db.prepare(`INSERT INTO plugin_settings VALUES ('radar', 'pings', 'true', 1)`).run();
    db.close();
    mkdirSync(join(dir, "plugins", "radar", "secrets"), { recursive: true });
    writeFileSync(join(dir, "plugins", "radar", "secrets", "openaiApiKey"), "sk-radar");

    expect([...readStoredSettingKeys(dir, "radar", ["openaiApiKey"])].sort()).toEqual(["openaiApiKey", "pings"]);
    expect([...readStoredSettingKeys(tempDir(), "radar", ["openaiApiKey"])]).toEqual([]);
  });

  it("sets no marker when bb.db is missing", async () => {
    const target = fakeTarget();
    expect(await importLegacySettings(target, () => readLegacySettings(tempDir(), []), T0)).toEqual({
      status: "no-legacy-data",
    });
    expect(target.store.has(SETTINGS_MARKER_KEY)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The plugin

describe("Radar on load", () => {
  it("serves the imported items to items_list and `bb inbox list` before anything else", async () => {
    const dir = tempDir();
    const legacy = legacyInbox(dir);
    legacyBbDb(dir);
    const { bb, harness } = createFakePluginHost({
      pluginId: "radar",
      sdk: {
        threads: { get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId }), list: async () => [] },
      } as never,
    });
    await createInboxPlugin({ now: () => T0, legacyDataDir: dir })(bb);

    const listed = (await harness.behavior.callRpc("items_list", { includeClosed: true })) as { items: Item[] };
    expect(listed.items.map((item) => item.id).sort()).toEqual([...legacy.ids].sort());
    const cli = await harness.behavior.runCli(["list", "--all", "--json"]);
    const shown = JSON.parse(cli.stdout ?? "[]") as { id: string; status: string }[];
    expect(shown.map((item) => item.status).sort()).toEqual(["open", "open", "open", "snoozed"]);
    expect(await bb.storage.kv.get("nudge-date")).toBe("2026-12-17");
  });
});
