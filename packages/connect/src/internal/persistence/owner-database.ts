import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { classifyOwnerSchema, latestSchemaVersion, migrateOwnerDatabase, verifyOwnerSchema } from "./migrations.js";
import { assertLocalFilesystem } from "./local-filesystem.js";
import { noteFault } from "../reports/report-faults.js";
import { connectEnvironment, defaultDataDirectory } from "../lifecycle/connect-environment.js";

export interface OwnerDatabase {
  readonly path: string;
  readonly schemaVersion: number;
  /** The opaque random identity this Connect installation presents to Enclavis. */
  readonly installationIdentity: string;
  /** The one open handle. Only the persistence seam may hold it; hosts read `schemaVersion`. */
  readonly database: DatabaseSync;
  /**
   * Throws when the file behind the open handle is no longer the file at the
   * path. A writer calls this before it creates anything a row must name.
   */
  verifyIdentity(): void;
  close(): void;
}

const applicationId = 0x45434f4e;
type SqliteRow = Readonly<Record<string, SQLOutputValue>>;

const sqliteNumber = (row: SqliteRow | undefined, column: string): number => Number(row?.[column] ?? 0);
const sqliteText = (row: SqliteRow | undefined, column: string): string => String(row?.[column] ?? "");
const sqliteTableNames = (rows: readonly SqliteRow[]): readonly string[] => rows.map((row) => sqliteText(row, "name"));
const sqliteErrorCode = (error: Error): string | undefined => {
  const code = Object.getOwnPropertyDescriptor(error, "code")?.value;
  return Object.prototype.toString.call(code) === "[object String]" ? String(code) : undefined;
};
const classifyExistingSchema = (db: DatabaseSync, version: number): ReturnType<typeof classifyOwnerSchema> => {
  const lineage = classifyOwnerSchema(db, version);
  if (lineage === "unknown") throw new Error(`connectd refused unknown schema lineage before metadata mutation (user_version=${version})`);
  return lineage;
};
export const plannedTableNames = [
  "model_connections",
  "tool_connections",
  "oauth_operations",
  "model_catalogue",
  "tool_catalogue",
  "tool_canary_candidates",
  "attachments",
  "agent_installations",
  "invocations",
  "invocation_requests",
  "invocation_attempts",
  "invocation_attempts_unreadable",
  "artifacts",
  "package_revisions",
  "package_installations",
  "package_installation_predecessor_trust",
  "package_projection_receipts",
  "package_revision_files",
  "package_projection_intents",
  "toolkit_generations",
  "model_route_generations",
  "product_state_generations",
  "channel_deliveries",
  "connect_installation",
  "models_switched_off",
  "provider_limit_readings",
  "workspaces",
  "connection_checks",
  "package_target_choices",
  "attach_skill_follow_ups",
  "attachment_repairs",
  "connect_pause",
  "held_removals",
  "approval_rules",
  "connections_holding_sends",
  "held_calls",
  "tool_scopes",
  "built_tool_versions",
  "built_tool_events",
  "schedules",
  "schedule_runs",
  "built_tool_steps",
  "built_tool_stops",
  "trial_runs",
  "webhook_calls",
  "event_hooks",
  "event_deliveries",
  "connection_notes",
  "trust_settings",
  "trust_changes",
  "tool_events",
  "harness_tokens",
  "approval_answers",
  "oauth_clients",
  "webhook_routes",
  "webhook_deliveries",
  "model_route_affinity",
  "model_prices",
  "memory_turns",
  "memory_items",
  "memory_sessions",
  "memory_state",
  "memory_backfill",
  "memory_backfill_sources",
  "memory_changes",
  "brain_observed",
  "brain_sources",
  "brain_source_items",
  "memory_reflected",
  "memory_kept_turns",
  "model_holds",
  "skill_sources",
  "skill_library",
  "model_debug_windows",
  "model_debug_records",
  "paired_devices",
  "reach_identity",
  "imported_sets",
  "projects",
  "project_scopes",
  "project_connection_choices",
  "npm_packages",
  "team_members",
  "team_connection_owners",
  "team_client_keys",
  "team_toolkits",
  "team_approval_rules",
  "team_approval_answers",
  "team_trusted_owners",
  "team_sets",
  "team_set_seen",
  "tool_input_rules",
  "toolkit_agent_approvals",
  "agent_feedback",
  "skill_library_events",
  "set_owner_keys",
  "team_sso",
  "team_sso_identities",
  "team_sso_invites",
  "reports",
  "report_events",
  "report_settings",
  "lan_dashboard",
  "lan_devices",
  "approval_rules_ended",
  "login_vault",
  "login_grants",
  "login_items",
  "session_projects",
  "shared_sources",
  "shared_events",
  "private_boxes",
  "private_messages",
  "session_reads",
  "project_claims",
  "project_handoffs",
  "harness_updates",
  "harness_update_events",
  "phone_remote",
  "phone_actions",
  "phone_passkeys",
  "key_uses",
] as const;

export const dataDirectory = (): string =>
  connectEnvironment.dataDirectory() ?? defaultDataDirectory();

export const databasePath = (): string =>
  process.env.ENCLAVIS_CONNECT_DATABASE ?? join(dataDirectory(), "connect.sqlite");

/** SQLite associates its journals with the pathname. A second name can detach them from the data. */
export const checkDatabaseFiles = (path: string): string | undefined => {
  let identity: string | undefined;
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const file = lstatSync(path + suffix, { bigint: true, throwIfNoEntry: false });
    // A name being removed, such as the journal SQLite deletes when a lock is released, can show zero links. That file is gone.
    if (!file || file.nlink === 0n) continue;
    if (!file.isFile() || file.nlink !== 1n || process.platform !== "win32" && Number(file.uid) !== process.getuid?.()) throw new Error("Check the Connect database files. Use regular files owned by this account without links.");
    if (!suffix) identity = `${file.dev}:${file.ino}`;
    else if (!identity) throw new Error("Connect found database sidecars without the database. Preserve them for recovery.");
  }
  return identity;
};

/** The schema the data at `path` is on, read without changing it; undefined when there is no data yet. */
export const storedSchemaVersion = (path: string): number | undefined => {
  if (!checkDatabaseFiles(path)) return undefined;
  const db = new DatabaseSync(path, { readOnly: true });
  try { return sqliteNumber(db.prepare("PRAGMA user_version").get(), "user_version"); } finally { db.close(); }
};

/** Read-only ownership check used by the host lifecycle before destructive removal. */
export const isConnectDatabase = (path: string): boolean => {
  try {
    if (!checkDatabaseFiles(path)) return false;
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const version = sqliteNumber(db.prepare("PRAGMA user_version").get(), "user_version");
      const actualApplicationId = sqliteNumber(db.prepare("PRAGMA application_id").get(), "application_id");
      const userTables = sqliteTableNames(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all());
      const planned = new Set<string>(plannedTableNames);
      if (version < 1 || version > latestSchemaVersion || actualApplicationId !== applicationId || userTables.some((table) => !planned.has(table))) return false;
      return classifyOwnerSchema(db, version) !== "unknown";
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
};

/** The file a handle was opened on, by device and inode rather than by name. */
const fileIdentity = (path: string): string => {
  const id = checkDatabaseFiles(path);
  if (!id) throw new Error("Missing Connect owner database");
  return id;
};

export const openOwnerDatabase = (path = databasePath()): OwnerDatabase => {
  assertLocalFilesystem(dirname(path));
  checkDatabaseFiles(path);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // The file is created here, exclusively, rather than by SQLite. Only that
  // proves a database this start writes to is one this start made: an existence
  // check followed by an open would brand whatever appeared in between.
  let created = false;
  try {
    closeSync(openSync(path, "wx", 0o600));
    created = true;
  } catch (error) {
    if (!(error instanceof Error) || sqliteErrorCode(error) !== "EEXIST") throw error;
  }
  const existed = !created;
  const identity = fileIdentity(path);
  const db = new DatabaseSync(path);
  const verifyOpenedFile = () => {
    try { if (fileIdentity(path) !== identity) throw new Error("The Connect database changed during startup."); }
    catch (error) { db.close(); throw error; }
  };
  verifyOpenedFile();
  const versionBefore = sqliteNumber(db.prepare("PRAGMA user_version").get(), "user_version");
  const applicationIdBefore = sqliteNumber(db.prepare("PRAGMA application_id").get(), "application_id");
  const userTablesBefore = sqliteTableNames(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all());
  const planned = new Set<string>(plannedTableNames);
  const foreignTablesBefore = userTablesBefore.filter((table) => !planned.has(table));
  // An existing file may carry application id zero for one reason only: a
  // previous start created the file and died before branding it. Such a file is
  // still empty of bytes, so nothing can be lost by claiming it. A file at id
  // zero that holds anything at all belongs to someone else.
  const schemaObjectsBefore = sqliteNumber(db.prepare("SELECT count(*) AS present FROM sqlite_master").get(), "present");
  const emptyBefore = existed && statSync(path).size === 0 && versionBefore === 0 && schemaObjectsBefore === 0;
  const schemaBearingVersionZero = existed && versionBefore === 0 && schemaObjectsBefore !== 0;
  const ownedBefore = applicationIdBefore === applicationId || (applicationIdBefore === 0 && emptyBefore);
  if (existed && (!ownedBefore || schemaBearingVersionZero || versionBefore < 0 || versionBefore > latestSchemaVersion)) {
    db.close();
    throw new Error(`connectd refused existing foreign database before metadata mutation (application_id=${applicationIdBefore}, user_version=${versionBefore}, tables=${foreignTablesBefore.join(",") || "none"})`);
  }
  let lineage: ReturnType<typeof classifyOwnerSchema> | undefined;
  if (existed && versionBefore >= 1) {
    try {
      lineage = classifyExistingSchema(db, versionBefore);
      if (foreignTablesBefore.length !== 0 && lineage === "c2") throw new Error(`connectd database contains tables outside the planned migration chain: ${foreignTablesBefore.join(", ")}`);
    } catch (error) {
      db.close();
      noteFault("migration", "database", error, { reproduce: [`Start Connect on its own database at schema ${versionBefore} whose tables differ from the planned chain.`] });
      throw error;
    }
  }
  // secure_delete zeroes the bytes a rewritten or deleted row leaves behind, such as a forgotten login request.
  verifyOpenedFile();
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA secure_delete = ON; PRAGMA foreign_keys = ON; PRAGMA trusted_schema = OFF; PRAGMA application_id = ${applicationId};`);
  chmodSync(path, 0o600);
  try {
    migrateOwnerDatabase(db, Math.max(versionBefore, 1));
  } catch (error) {
    db.close();
    noteFault("migration", "database", error, { reproduce: [`Start Connect on a database at schema ${versionBefore}.`] });
    throw error;
  }
  const version = sqliteNumber(db.prepare("PRAGMA user_version").get(), "user_version");
  const actualApplicationId = sqliteNumber(db.prepare("PRAGMA application_id").get(), "application_id");
  if (version !== latestSchemaVersion || actualApplicationId !== applicationId) { db.close(); throw new Error("connectd database metadata pragmas are invalid"); }
  const userTables = sqliteTableNames(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all());
  const unexpectedTables = userTables.filter((table) => !planned.has(table));
  if (unexpectedTables.length !== 0) {
    db.close();
    throw new Error(`connectd database contains tables outside the planned migration chain: ${unexpectedTables.join(", ")}`);
  }
  // The version number is a claim about the schema. A file that says version 2
  // but holds no model_connections table, or one built by another hand, would
  // open here and crash on the first read, so the claim is checked.
  try {
    verifyOwnerSchema(db, version);
  } catch (error) {
    db.close();
    throw error;
  }
  const installationIdentity = sqliteText(db.prepare("SELECT installation_identity FROM connect_installation WHERE singleton = 1").get(), "installation_identity");
  if (!/^[A-Za-z0-9_-]{43}$/.test(installationIdentity)) { db.close(); throw new Error("connectd database has no installation identity"); }
  verifyOpenedFile();
  return {
    path,
    schemaVersion: version,
    installationIdentity,
    database: db,
    verifyIdentity: () => {
      let current: string;
      try { current = fileIdentity(path); } catch { throw new Error("the Connect owner database is no longer at its configured path"); }
      if (current !== identity) throw new Error("the Connect owner database at its configured path is not the one connectd opened");
    },
    close: () => db.close(),
  };
};

export const prepareOwnerDatabaseForPreservation = (path: string): void => {
  const identity = fileIdentity(path);
  const db = new DatabaseSync(path, { readOnly: false });
  try {
    // Ownership is judged through the same handle that then writes. Validating
    // one open file and checkpointing another would convert a database Connect
    // never made if the path changed between the two.
    const openedVersion = sqliteNumber(db.prepare("PRAGMA user_version").get(), "user_version");
    const openedApplicationId = sqliteNumber(db.prepare("PRAGMA application_id").get(), "application_id");
    const openedTables = sqliteTableNames(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all());
    const plannedNames = new Set<string>(plannedTableNames);
    if (openedApplicationId !== applicationId || openedVersion < 1 || openedVersion > latestSchemaVersion || openedTables.some((table) => !plannedNames.has(table))) {
      throw new Error("cannot prepare a foreign or invalid Connect database for preservation");
    }
    classifyExistingSchema(db, openedVersion);
    if (fileIdentity(path) !== identity) throw new Error("Connect database changed before preservation.");
    const checkpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    const busy = sqliteNumber(checkpoint, "busy");
    const log = sqliteNumber(checkpoint, "log");
    const checkpointed = sqliteNumber(checkpoint, "checkpointed");
    if (busy !== 0 || !((log === 0 && checkpointed === 0) || (log === -1 && checkpointed === -1))) throw new Error("Connect owner database WAL checkpoint did not complete");
    const mode = sqliteText(db.prepare("PRAGMA journal_mode=DELETE").get(), "journal_mode").toLowerCase();
    if (mode !== "delete") throw new Error(`Connect owner database journal conversion returned ${mode || "no mode"}`);
    const version = sqliteNumber(db.prepare("PRAGMA user_version").get(), "user_version");
    const actualApplicationId = sqliteNumber(db.prepare("PRAGMA application_id").get(), "application_id");
    const userTables = sqliteTableNames(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all());
    const planned = new Set<string>(plannedTableNames);
    const integrity = sqliteText(db.prepare("PRAGMA integrity_check").get(), "integrity_check");
    if (actualApplicationId !== applicationId || version < 1 || version > latestSchemaVersion || userTables.some((table) => !planned.has(table)) || integrity !== "ok") throw new Error("Connect owner database preservation validation failed");
  } finally {
    db.close();
  }
  if (fileIdentity(path) !== identity) throw new Error("Connect database changed during preservation.");
  if (existsSync(`${path}-wal`) || existsSync(`${path}-shm`)) throw new Error("Connect owner database preservation left SQLite sidecars present");
};
