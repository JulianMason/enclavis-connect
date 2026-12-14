import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { closeSync, existsSync, mkdirSync, openSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { constants, DatabaseSync } from "node:sqlite";
import { dataDirectory } from "./owner-database.js";

/*
 * Each built tool keeps its own small store: one SQLite file per tool name,
 * beside Connect's own database and never in it. The file follows the name,
 * not the version, so Make live, Roll back, Restore and Retire keep it, and
 * Rename moves it. Only Clear removes it. Tables come from the tool's own
 * migrations/NNNN_name.sql files; connect_kv holds keys and JSON values.
 */
const folder = (): string => join(dataDirectory(), "tool-data");
export const dataFileOf = (name: string): string => join(folder(), `${name}.sqlite`);
const MAX_STATEMENT = 100 * 1024;
const MAX_BINDS = 100;
const MAX_ROWS = 10_000;
const MAX_VALUE = 1024 * 1024;
const KV = "CREATE TABLE IF NOT EXISTS connect_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT";
const APPLIED = "CREATE TABLE IF NOT EXISTS connect_migrations (name TEXT PRIMARY KEY, hash TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT";
const OWN = new Set(["connect_kv", "connect_migrations"]);
const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);
const refusal = (message: string): Error => Object.assign(new Error(message), { name: "ConnectRefusal" });

/** Says "changed" with the tool name after each write, for an open screen. */
export const dataChanges = new EventEmitter();
dataChanges.setMaxListeners(0);

type Mode = "tool" | "reader" | "connect";
type Store = { readonly database: DatabaseSync; mode: Mode; readonly name: string; writing?: boolean };
const WRITES = new Set([constants.SQLITE_INSERT, constants.SQLITE_UPDATE, constants.SQLITE_DELETE]);
const READS = new Set([constants.SQLITE_SELECT, constants.SQLITE_READ, constants.SQLITE_FUNCTION, constants.SQLITE_RECURSIVE]);
const NEVER = new Set([constants.SQLITE_ATTACH, constants.SQLITE_DETACH, constants.SQLITE_CREATE_VTABLE, constants.SQLITE_DROP_VTABLE]);
/* The pragmas that only describe tables, as pragma_table_info(name) does. */
const LOOKS = new Set(["table_info", "table_xinfo", "table_list", "index_list", "index_info", "foreign_key_list"]);

/* A tool may do anything to its own tables but attach, set a pragma or make virtual tables, and never change the record of its migrations. A reader may only read. */
const open = (name: string, limitBytes: number, readOnly = false): Store | undefined => {
  const path = dataFileOf(name);
  if (readOnly && !existsSync(path)) return undefined;
  mkdirSync(folder(), { recursive: true, mode: 0o700 });
  const database = new DatabaseSync(path, { allowExtension: false, timeout: 5_000, ...(readOnly ? { readOnly: true } : {}) });
  database.enableDefensive(true);
  if (!readOnly) {
    database.exec(KV);
    database.exec(APPLIED);
    const page = (database.prepare("PRAGMA page_size").get() as { page_size: number }).page_size;
    database.exec(`PRAGMA max_page_count = ${Math.max(16, Math.floor(limitBytes / page))}`);
  }
  const store: Store = { database, mode: readOnly ? "reader" : "connect", name };
  database.setAuthorizer((action, first, second) => {
    if (store.mode === "connect") return constants.SQLITE_OK;
    if (action === constants.SQLITE_PRAGMA) return LOOKS.has(first ?? "") ? constants.SQLITE_OK : constants.SQLITE_DENY;
    if (store.mode === "reader") return READS.has(action) ? constants.SQLITE_OK : constants.SQLITE_DENY;
    if (NEVER.has(action)) return constants.SQLITE_DENY;
    if ((first === "connect_migrations" || second === "connect_migrations") && !READS.has(action)) return constants.SQLITE_DENY;
    if (WRITES.has(action)) store.writing = true;
    return constants.SQLITE_OK;
  });
  return store;
};

const plainError = (error: unknown, limitBytes: number): Error => {
  const text = error instanceof Error ? error.message : String(error);
  if (/full/i.test(text)) return refusal(`This tool's data is full: it may keep ${Math.round(limitBytes / (1024 * 1024))} MiB. The person can change this on the Permissions page.`);
  if (/not authorized/i.test(text)) return refusal("A tool's data refuses ATTACH, PRAGMA, virtual tables and changes to connect_migrations.");
  return refusal(`The data call failed: ${text.slice(0, 300)}`);
};

const bindable = (value: unknown): string | number | null | Uint8Array => {
  if (value === null || typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  throw refusal("A bound value must be text, a number, true, false or null.");
};

/* The tool's own migrations, in number order, each once. One that changed after it ran is refused by name. */
const migrate = (store: Store, files: Readonly<Record<string, string>>): void => {
  const wanted = Object.entries(files).filter(([path]) => /^migrations\/\d{4}_[A-Za-z0-9_-]+\.sql$/.test(path)).sort(([a], [b]) => a.localeCompare(b));
  if (wanted.length === 0) return;
  const applied = new Map((store.database.prepare("SELECT name, hash FROM connect_migrations").all() as { name: string; hash: string }[]).map((row) => [row.name, row.hash]));
  const due = wanted.filter(([path, text]) => {
    const hash = createHash("sha256").update(text).digest("hex");
    if (applied.has(path) && applied.get(path) !== hash) throw refusal(`${path} changed after Connect ran it. Leave it as it was and add a new migration file instead.`);
    return !applied.has(path);
  });
  if (due.length === 0) return;
  store.database.exec("BEGIN IMMEDIATE");
  try {
    for (const [path, text] of due) {
      store.mode = "tool";
      try { store.database.exec(text); } catch (error) { throw refusal(`${path} failed: ${error instanceof Error ? error.message.slice(0, 300) : String(error)}`); }
      store.mode = "connect";
      store.database.prepare("INSERT INTO connect_migrations (name, hash, applied_at) VALUES (?, ?, ?)").run(path, createHash("sha256").update(text).digest("hex"), new Date().toISOString());
    }
    store.database.exec("COMMIT");
  } catch (error) { store.mode = "connect"; store.database.exec("ROLLBACK"); throw error; }
};

/**
 * The data host one run of a built tool gets. Its store opens on the first
 * call, runs any new migrations, and closes when the run ends.
 */
export const toolData = (name: string, files: Readonly<Record<string, string>>, limitBytes: number, beforeWrite?: () => void) => {
  let store: Store | undefined;
  const ready = (): Store => { if (store === undefined) { store = open(name, limitBytes)!; migrate(store, files); } return store; };
  const changed = () => dataChanges.emit("changed", name);
  const call = async (input: unknown): Promise<unknown> => {
    const request = isObject(input) ? input : {};
    const own = ready();
    try {
      if (request.op === "sql") {
        if (typeof request.query !== "string" || request.query.length > MAX_STATEMENT) throw refusal("catalogue.sql needs a query of at most 100 KB, then an array of values for each ?.");
        const params = request.params === undefined ? [] : request.params;
        if (!Array.isArray(params) || params.length > MAX_BINDS) throw refusal("Pass at most 100 values, as an array: catalogue.sql(query, [a, b]).");
        own.mode = "tool";
        own.writing = false;
        const statement = own.database.prepare(request.query);
        const values = params.map(bindable);
        if (own.writing) beforeWrite?.(); // Includes INSERT ... RETURNING, which has columns.
        if (statement.columns().length > 0) {
          const rows: unknown[] = [];
          for (const row of statement.iterate(...values)) { if (rows.length === MAX_ROWS) throw refusal("A query may return 10,000 rows. Use LIMIT and ask again."); rows.push(row); }
          return { rows };
        }
        const ran = statement.run(...values);
        if (Number(ran.changes) > 0 || /^\s*(create|drop|alter)/i.test(request.query)) changed();
        return { rows: [], changes: Number(ran.changes), lastId: Number(ran.lastInsertRowid) };
      }
      own.mode = "connect";
      const key = request.key;
      if (request.op === "list") {
        const prefix = typeof request.prefix === "string" ? request.prefix : "";
        const rows = own.database.prepare("SELECT key, value FROM connect_kv WHERE substr(key, 1, length(?)) = ? ORDER BY key LIMIT 1000").all(prefix, prefix) as { key: string; value: string }[];
        return { items: rows.map((row) => ({ key: row.key, value: JSON.parse(row.value) as unknown })) };
      }
      if (typeof key !== "string" || key.length === 0 || key.length > 512) throw refusal("A key is text of 1 to 512 characters.");
      if (request.op === "get") { const row = own.database.prepare("SELECT value FROM connect_kv WHERE key = ?").get(key) as { value: string } | undefined; return { value: row === undefined ? null : JSON.parse(row.value) as unknown }; }
      if (request.op === "delete") { beforeWrite?.(); const gone = own.database.prepare("DELETE FROM connect_kv WHERE key = ?").run(key).changes; if (Number(gone) > 0) changed(); return { deleted: Number(gone) > 0 }; }
      if (request.op === "set") {
        const text = JSON.stringify(request.value ?? null);
        if (Buffer.byteLength(text) > MAX_VALUE) throw refusal("A value may hold 1 MiB as JSON.");
        beforeWrite?.();
        own.database.prepare("INSERT INTO connect_kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(key, text, new Date().toISOString());
        changed();
        return { saved: true };
      }
      throw refusal("Use catalogue.sql(query, values), or catalogue.kv.get, set, delete and list.");
    } catch (error) { throw error instanceof Error && error.name === "ConnectRefusal" ? error : plainError(error, limitBytes); }
    finally { own.mode = "connect"; }
  };
  return { call, close: () => { store?.database.close(); store = undefined; } };
};

const tablesOf = (database: DatabaseSync): string[] => (database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((row) => row.name).filter((name) => !OWN.has(name) || name === "connect_kv");
const quoted = (name: string): string => `"${name.replaceAll("\"", "\"\"")}"`;

/* The first 50 rows of a table, each value cut to 1,000 characters, and no more rows once they pass 512 KiB, so the Data tab stays one answer. Export has every value whole. */
const rowsOf = (database: DatabaseSync, table: string, columns: readonly string[]): (string | null)[][] => {
  const rows: (string | null)[][] = [];
  let used = 0;
  for (const row of database.prepare(`SELECT * FROM ${quoted(table)} LIMIT 50`).all() as Record<string, unknown>[]) {
    const cells = columns.map((column) => row[column] === null || row[column] === undefined ? null : typeof row[column] === "object" ? "(bytes)" : ((text) => text.length > 1000 ? `${text.slice(0, 1000)}…` : text)(String(row[column])));
    used += Buffer.byteLength(JSON.stringify(cells));
    if (used > 512 * 1024) break;
    rows.push(cells);
  }
  return rows;
};

/** What one tool keeps, for the Data tab: each table with its rows and columns, and the first 50 rows of the one picked. */
export const readToolData = (name: string, limitBytes: number, picked?: string) => {
  const path = dataFileOf(name);
  const bytes = existsSync(path) ? statSync(path).size : 0;
  const store = open(name, limitBytes, true);
  if (store === undefined) return { schema: "BuiltToolDataV1", name, bytes, limitBytes, tables: [], migrations: [] } as const;
  store.mode = "connect";
  try {
    const tables = tablesOf(store.database).slice(0, 200).map((table) => ({ name: table, rows: Number((store.database.prepare(`SELECT count(*) AS n FROM ${quoted(table)}`).get() as { n: number }).n), columns: (store.database.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]).map((row) => row.name).slice(0, 100) }));
    const migrations = (store.database.prepare("SELECT name, applied_at AS at FROM connect_migrations ORDER BY name").all() as { name: string; at: string }[]).map((row) => ({ name: row.name, at: row.at }));
    const table = tables.find((item) => item.name === picked) ?? tables.find((item) => item.rows > 0 && item.name !== "connect_kv") ?? tables[0];
    const shown = table === undefined ? undefined : { table: table.name, columns: table.columns, rows: rowsOf(store.database, table.name, table.columns) };
    return { schema: "BuiltToolDataV1", name, bytes, limitBytes, tables, migrations, ...(shown === undefined ? {} : { shown }) } as const;
  } finally { store.database.close(); }
};

/** A read only query from the tool's own screen. */
export const queryToolData = (name: string, query: unknown, params: unknown): { rows: unknown[] } => {
  if (typeof query !== "string" || query.length > MAX_STATEMENT) throw refusal("query needs SQL of at most 100 KB.");
  if (params !== undefined && (!Array.isArray(params) || params.length > MAX_BINDS)) throw refusal("Pass at most 100 values, as an array.");
  const store = open(name, 0, true);
  if (store === undefined) return { rows: [] };
  try {
    const statement = store.database.prepare(query);
    const rows: unknown[] = [];
    for (const row of statement.iterate(...((params as unknown[] | undefined) ?? []).map(bindable))) { if (rows.length === MAX_ROWS) break; rows.push(row); }
    return { rows };
  } catch (error) { throw error instanceof Error && error.name === "ConnectRefusal" ? error : refusal(`The query failed: ${error instanceof Error ? error.message.slice(0, 300) : String(error)}. A screen may only read.`); }
  finally { store.database.close(); }
};

/** Every table into one JSON file in Downloads, a row at a time. */
export const exportToolData = (name: string): string => {
  const store = open(name, 0, true);
  if (store === undefined) throw refusal("This tool keeps no data yet.");
  const downloads = join(process.env.HOME ?? homedir(), "Downloads");
  if (!existsSync(downloads)) { store.database.close(); throw refusal("Connect could not find your Downloads folder."); }
  const stem = `connect-data-${name.replaceAll("_", "-")}-${new Date().toISOString().slice(0, 10)}`;
  let file = "";
  let handle = -1;
  for (let attempt = 0; attempt < 1000 && handle < 0; attempt += 1) {
    file = `${stem}${attempt === 0 ? "" : `-${attempt}`}.json`;
    try { handle = openSync(join(downloads, file), "wx", 0o600); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") { store.database.close(); throw refusal("Connect could not write the export."); } }
  }
  try {
    writeSync(handle, `{"tool":${JSON.stringify(name)},"tables":{`);
    tablesOf(store.database).forEach((table, index) => {
      writeSync(handle, `${index === 0 ? "" : ","}${JSON.stringify(table)}:[`);
      let first = true;
      for (const row of store.database.prepare(`SELECT * FROM ${quoted(table)}`).iterate()) { writeSync(handle, `${first ? "" : ","}${JSON.stringify(row, (_key, value: unknown) => value instanceof Uint8Array ? Buffer.from(value).toString("base64") : value)}`); first = false; }
      writeSync(handle, "]");
    });
    writeSync(handle, "}}\n");
  } finally { closeSync(handle); store.database.close(); }
  return file;
};

/** The person clears a tool's data: the file goes, and the next run starts empty and runs its migrations again. */
export const clearToolData = (name: string): boolean => {
  let gone = false;
  for (const suffix of ["", "-journal", "-wal", "-shm"]) { const path = `${dataFileOf(name)}${suffix}`; if (existsSync(path)) { unlinkSync(path); gone = true; } }
  if (gone) dataChanges.emit("changed", name);
  return gone;
};

/** A renamed tool keeps its data under the new name. */
export const moveToolData = (name: string, to: string): void => {
  if (!existsSync(dataFileOf(name)) || existsSync(dataFileOf(to))) return;
  renameSync(dataFileOf(name), dataFileOf(to));
};
