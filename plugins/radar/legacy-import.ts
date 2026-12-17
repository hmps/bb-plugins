// bb-plugin-radar — one-time import from the Inbox and Home plugins.
//
// Radar replaces the "inbox" and "home" plugins. bb keys plugin data by
// plugin id, so Radar starts with an empty store. On load, before it
// registers any read, Radar copies the old data into its own store:
//
//   - every row of items, rejected_examples, and detection_log from
//     <dataDir>/plugins/inbox/data.db;
//   - the stored Inbox and Home settings (bb.db plugin_settings) and the
//     Inbox secrets (<dataDir>/plugins/inbox/secrets/<key>);
//   - the Inbox kv rows (bb.db plugin_kv), such as the daily nudge date.
//
// The old files are opened read-only and never changed: they stay as a
// backup. Each part runs once. A marker records it, in the same transaction
// as the rows for the store. A part that fails leaves no marker, so the next
// load tries again; rows that are already there are skipped (INSERT OR
// IGNORE on the primary key), so a retry never duplicates or overwrites.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";

type Db = Database.Database;

export const LEGACY_INBOX_ID = "inbox";
export const LEGACY_HOME_ID = "home";
/** The tables Radar copies, in the order it copies them. */
export const LEGACY_TABLES = ["items", "rejected_examples", "detection_log"] as const;
/** kv key that marks the settings and kv import as done. */
export const SETTINGS_MARKER_KEY = "legacy-import/settings";

const MARKER_TABLE = `CREATE TABLE IF NOT EXISTS radar_legacy_import (
  source TEXT PRIMARY KEY,
  imported_at INTEGER NOT NULL,
  counts TEXT NOT NULL
)`;

export type TableCounts = Record<(typeof LEGACY_TABLES)[number], number>;

export type StoreImport =
  | { status: "imported"; source: string; copied: TableCounts; legacy: TableCounts }
  | { status: "already-imported"; source: string }
  | { status: "no-legacy-data"; source: string };

/** Opens a SQLite file read-only. It never creates, checkpoints, or writes it. */
export function openReadOnly(path: string): Db {
  return new Database(path, { readonly: true, fileMustExist: true });
}

function tableColumns(db: Db, schema: string, table: string): string[] {
  const rows = db.prepare(`PRAGMA ${schema}.table_info(${table})`).all() as { name: string }[];
  return rows.map((row) => row.name);
}

function quote(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * Copies the Inbox store at `legacyPath` into `target`, once. `target` must
 * already hold Radar's schema (createStore runs first). Throws when a copy
 * does not match the source; the transaction then leaves no row and no marker.
 */
export function importLegacyStore(
  target: Db,
  legacyPath: string,
  now: number,
  source: string = LEGACY_INBOX_ID,
): StoreImport {
  target.exec(MARKER_TABLE);
  const done = target.prepare(`SELECT 1 FROM radar_legacy_import WHERE source = ?`).get(source);
  if (done) return { status: "already-imported", source };
  if (!existsSync(legacyPath)) return { status: "no-legacy-data", source };

  const legacy = openReadOnly(legacyPath);
  try {
    // One read transaction, so the counts and the rows come from one snapshot.
    const read = legacy.transaction(() => {
      const out: { table: string; columns: string[]; rows: unknown[][]; count: number }[] = [];
      for (const table of LEGACY_TABLES) {
        const exists = legacy
          .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`)
          .get(table);
        if (!exists) {
          out.push({ table, columns: [], rows: [], count: 0 });
          continue;
        }
        const theirs = new Set(tableColumns(legacy, "main", table));
        const columns = tableColumns(target, "main", table).filter((name) => theirs.has(name));
        const rows = legacy
          .prepare(`SELECT ${columns.map(quote).join(", ")} FROM ${quote(table)}`)
          .raw()
          .all() as unknown[][];
        out.push({ table, columns, rows, count: rows.length });
      }
      return out;
    });
    const tables = read();

    const copied = {} as TableCounts;
    const legacyCounts = {} as TableCounts;
    target.transaction(() => {
      for (const { table, columns, rows, count } of tables) {
        const key = table as keyof TableCounts;
        legacyCounts[key] = count;
        copied[key] = 0;
        if (rows.length === 0) continue;
        if (table === "detection_log") makeRoomForLegacyLog(target, columns, rows);
        const insert = target.prepare(
          `INSERT OR IGNORE INTO ${quote(table)} (${columns.map(quote).join(", ")})
           VALUES (${columns.map(() => "?").join(", ")})`,
        );
        for (const row of rows) copied[key] += insert.run(...row).changes;
        // Every source row must now be in the target, copied now or before.
        const keyColumn = columns.includes("id") ? "id" : columns[0]!;
        const keyIndex = columns.indexOf(keyColumn);
        // An item can also be there under its card's interaction id.
        const altIndex = table === "items" ? columns.indexOf("interaction_id") : -1;
        const has = target.prepare(
          altIndex >= 0
            ? `SELECT 1 FROM items WHERE id = ? OR (interaction_id IS NOT NULL AND interaction_id = ?)`
            : `SELECT 1 FROM ${quote(table)} WHERE ${quote(keyColumn)} = ?`,
        );
        const missing = rows.filter((row) =>
          !(altIndex >= 0 ? has.get(row[keyIndex], row[altIndex]) : has.get(row[keyIndex])),
        );
        if (missing.length > 0) {
          throw new Error(`legacy import: ${missing.length} ${table} rows did not copy`);
        }
      }
      target
        .prepare(`INSERT INTO radar_legacy_import (source, imported_at, counts) VALUES (?, ?, ?)`)
        .run(source, now, JSON.stringify({ legacy: legacyCounts, copied }));
    })();
    return { status: "imported", source, copied, legacy: legacyCounts };
  } finally {
    legacy.close();
  }
}

/**
 * detection_log ids are an AUTOINCREMENT counter in both stores, so they
 * collide when Radar logged rows before a retried import. No legacy row can
 * be in the target yet (the rows and the marker commit together), so move
 * Radar's own rows above every legacy id: the legacy rows keep their ids and
 * stay older, and the newest-2000 prune keeps Radar's newer rows.
 */
function makeRoomForLegacyLog(target: Db, columns: string[], rows: unknown[][]): void {
  const idIndex = columns.indexOf("id");
  if (idIndex < 0) return;
  const { maxTarget } = target
    .prepare(`SELECT COALESCE(MAX(id), 0) AS maxTarget FROM detection_log`)
    .get() as { maxTarget: number };
  if (maxTarget === 0) return;
  const maxLegacy = rows.reduce<number>((max, row) => Math.max(max, Number(row[idIndex]) || 0), 0);
  const shift = Math.max(maxTarget, maxLegacy);
  target.prepare(`UPDATE detection_log SET id = id + ?`).run(shift);
}

// ---------------------------------------------------------------------------
// Settings and kv

export interface LegacySettings {
  /** Stored (non-default) values by key, from every legacy plugin. */
  values: Record<string, unknown>;
  /** kv rows of the legacy Inbox plugin. */
  kv: Record<string, unknown>;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/**
 * Reads the stored settings and kv rows of the legacy plugins from bb.db,
 * and the named secrets from their files. Read-only. Returns null when
 * bb.db is missing or has no such tables.
 */
export function readLegacySettings(
  dataDir: string,
  secretKeys: readonly string[],
  sources: readonly string[] = [LEGACY_INBOX_ID, LEGACY_HOME_ID],
): LegacySettings | null {
  const bbDbPath = join(dataDir, "bb.db");
  if (!existsSync(bbDbPath)) return null;
  const db = openReadOnly(bbDbPath);
  const values: Record<string, unknown> = {};
  const kv: Record<string, unknown> = {};
  try {
    const hasTable = (name: string) =>
      Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name));
    if (!hasTable("plugin_settings") || !hasTable("plugin_kv")) return null;
    const settingRows = db.prepare(`SELECT key, value FROM plugin_settings WHERE plugin_id = ?`);
    for (const source of sources) {
      for (const row of settingRows.all(source) as { key: string; value: string }[]) {
        const value = parseJson(row.value);
        if (value !== undefined && !(row.key in values)) values[row.key] = value;
      }
    }
    for (const row of db
      .prepare(`SELECT key, value FROM plugin_kv WHERE plugin_id = ?`)
      .all(LEGACY_INBOX_ID) as { key: string; value: string }[]) {
      const value = parseJson(row.value);
      if (value !== undefined) kv[row.key] = value;
    }
  } finally {
    db.close();
  }
  for (const key of secretKeys) {
    const path = join(dataDir, "plugins", LEGACY_INBOX_ID, "secrets", key);
    if (!existsSync(path)) continue;
    const secret = readFileSync(path, "utf8");
    if (secret) values[key] = secret;
  }
  return { values, kv };
}

/**
 * The setting and secret keys that `pluginId` already stores, from bb.db and
 * its secret files. Read-only. Empty when bb.db is missing.
 */
export function readStoredSettingKeys(
  dataDir: string,
  pluginId: string,
  secretKeys: readonly string[],
): Set<string> {
  const keys = new Set<string>();
  const bbDbPath = join(dataDir, "bb.db");
  if (existsSync(bbDbPath)) {
    const db = openReadOnly(bbDbPath);
    try {
      const table = db
        .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'plugin_settings'`)
        .get();
      if (table) {
        for (const row of db
          .prepare(`SELECT key FROM plugin_settings WHERE plugin_id = ?`)
          .all(pluginId) as { key: string }[]) {
          keys.add(row.key);
        }
      }
    } finally {
      db.close();
    }
  }
  for (const key of secretKeys) {
    const path = join(dataDir, "plugins", pluginId, "secrets", key);
    if (existsSync(path) && readFileSync(path, "utf8")) keys.add(key);
  }
  return keys;
}

export interface SettingsTarget {
  /** Radar's own setting keys and types. */
  keys: Record<string, "string" | "number" | "boolean">;
  /** The keys that Radar already stores; their values win over legacy ones. */
  stored(): Set<string>;
  set(values: Record<string, string | number | boolean>): Promise<unknown>;
  kv: {
    get<T>(key: string): Promise<T | undefined>;
    set(key: string, value: unknown): Promise<void>;
  };
}

export type SettingsImport =
  | { status: "imported"; settings: string[]; kv: string[] }
  | { status: "already-imported" }
  | { status: "no-legacy-data" };

/**
 * Copies the legacy settings and kv rows into Radar, once. Only keys that
 * Radar defines, with the right type, are copied; Radar's settings, secrets,
 * and kv rows that already exist win. Returns the copied key names (never the values).
 */
export async function importLegacySettings(
  target: SettingsTarget,
  read: () => LegacySettings | null,
  now: number,
): Promise<SettingsImport> {
  if (await target.kv.get(SETTINGS_MARKER_KEY)) return { status: "already-imported" };
  const legacy = read();
  if (legacy === null) return { status: "no-legacy-data" };
  const settings: Record<string, string | number | boolean> = {};
  const stored = target.stored();
  for (const [key, value] of Object.entries(legacy.values)) {
    if (stored.has(key)) continue;
    const type = target.keys[key];
    if (type !== undefined && typeof value === type) settings[key] = value as string | number | boolean;
  }
  if (Object.keys(settings).length > 0) await target.set(settings);
  const kvKeys: string[] = [];
  for (const [key, value] of Object.entries(legacy.kv)) {
    if (key === SETTINGS_MARKER_KEY) continue;
    if ((await target.kv.get(key)) !== undefined) continue;
    await target.kv.set(key, value);
    kvKeys.push(key);
  }
  await target.kv.set(SETTINGS_MARKER_KEY, { importedAt: now, settings: Object.keys(settings), kv: kvKeys });
  return { status: "imported", settings: Object.keys(settings), kv: kvKeys };
}
