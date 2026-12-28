import { mailboxTriggers } from "./migration-v138-mail.js";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { migrationsV01ToV26 } from "./migration-v01-v26-foundation.js";
import { migrationsV27ToV44 } from "./migration-v27-v44-toolkits-routes-trust.js";
import { migrationsV45ToV60 } from "./migration-v45-v60-canaries-channels.js";
import { migrationV61 } from "./migration-v61-conductor-projections.js";
import { migrationsV62ToV65 } from "./migration-v62-v65-identity-and-usage.js";
import { migrationV66 } from "./migration-v66-workspaces.js";
import { migrationsV67ToV78 } from "./migration-v67-v78-attach-and-package-records.js";
import { migrationV79 } from "./migration-v79-pause-and-holds.js";
import { migrationV80 } from "./migration-v80-approval-rules.js";
import { migrationV81 } from "./migration-v81-held-calls.js";
import { migrationV82 } from "./migration-v82-tool-scopes.js";
import { migrationV83 } from "./migration-v83-built-tools.js";
import { migrationV84 } from "./migration-v84-schedules.js";
import { migrationV85 } from "./migration-v85-events-and-trials.js";
import { migrationV86 } from "./migration-v86-tool-folders.js";
import { migrationV87 } from "./migration-v87-tool-screens.js";
import { migrationV88 } from "./migration-v88-events-and-tokens.js";
import { migrationV89 } from "./migration-v89-approval-answers.js";
import { migrationsV90ToV93 } from "./migration-v90-v93-settings-and-columns.js";
import { migrationV94 } from "./migration-v94-oauth-clients.js";
import { migrationV95 } from "./migration-v95-webhook-routes.js";
import { migrationV96 } from "./migration-v96-hosted-webhook-calls.js";
import { migrationV97 } from "./migration-v97-invocation-requests.js";
import { migrationV98 } from "./migration-v98-invocation-attempts.js";
import { migrationV99 } from "./migration-v99-schedule-runs-from.js";
import { migrationV100 } from "./migration-v100-event-deliveries-due.js";
import { migrationV101 } from "./migration-v101-connection-proxy.js";
import { migrationV102 } from "./migration-v102-model-route-affinity.js";
import { migrationV103 } from "./migration-v103-model-prices.js";
import { migrationV104 } from "./migration-v104-attempt-billing.js";
import { migrationV105 } from "./migration-v105-plan-readings.js";
import { migrationV106 } from "./migration-v106-memory.js";
import { migrationV107 } from "./migration-v107-memory-backfill.js";
import { migrationV108 } from "./migration-v108-backfill-run.js";
import { migrationV109 } from "./migration-v109-memory-project-keys.js";
import { migrationV110 } from "./migration-v110-model-holds.js";
import { migrationV111 } from "./migration-v111-openapi-server.js";
import { migrationV112 } from "./migration-v112-unbounded-child-calls.js";
import { migrationV113 } from "./migration-v113-skill-library.js";
import { migrationV114 } from "./migration-v114-connection-rules.js";
import { migrationV115 } from "./migration-v115-reach.js";
import { migrationV116 } from "./migration-v116-projects.js";
import { migrationV117 } from "./migration-v117-tool-packages.js";
import { migrationV118 } from "./migration-v118-team.js";
import { migrationV119 } from "./migration-v119-governance.js";
import { migrationV120 } from "./migration-v120-team-sso.js";
import { migrationV121 } from "./migration-v121-reports.js";
import { migrationV122 } from "./migration-v122-schedule-scripts.js";
import { migrationV123 } from "./migration-v123-lan-dashboard.js";
import { migrationV124 } from "./migration-v124-approval-rules-ended.js";
import { migrationV125 } from "./migration-v125-logins.js";
import { migrationV126 } from "./migration-v126-login-grants.js";
import { migrationV127 } from "./migration-v127-login-items.js";
import { migrationV129 } from "./migration-v129-harness-updates.js";
import { migrationV130 } from "./migration-v130-program-code-forget.js";
import { migrationV132 } from "./migration-v132-press-answers.js";
import { migrationV133 } from "./migration-v133-phone-remote.js";
import { migrationV134 } from "./migration-v134-allowed-by-setting.js";
import { migrationV140 } from "./migration-v140-brain-sync.js";
import { migrationV141 } from "./migration-v141-key-uses.js";
import { migrationV142 } from "./migration-v142-brain-sources.js";
import { migrationV143 } from "./migration-v143-memory-reflected.js";
import { migrationV144 } from "./migration-v144-device-linked.js";
import { migrationV145 } from "./migration-v145-brain-turns.js";
import { migrationV146 } from "./migration-v146-brain-source-ops.js";
import { migrationV147 } from "./migration-v147-brain-source-progress.js";
import { migrationV148 } from "./migration-v148-brain-scope.js";

/** One local forward-only chain. Every step is one transaction and adds only tables its owner can prove. */
export interface MigrationStep {
  readonly version: number;
  readonly statements: readonly string[];
  /** Runs inside the step's transaction after its statements. Schema fingerprints and the C1 bridges replay statements only. */
  readonly after?: (db: DatabaseSync) => void;
  /** A table rebuild runs with foreign keys off, as SQLite documents, and checks these tables' relations before commit. */
  readonly foreignKeysOff?: readonly string[];
}

/** Ordered by version. A new version is one file, its import above and one line here. */
export const MIGRATION_CHAIN: readonly MigrationStep[] = [
  ...migrationsV01ToV26,
  ...migrationsV27ToV44,
  ...migrationsV45ToV60,
  migrationV61,
  ...migrationsV62ToV65,
  migrationV66,
  ...migrationsV67ToV78,
  migrationV79,
  migrationV80,
  migrationV81,
  migrationV82,
  migrationV83,
  migrationV84,
  migrationV85,
  migrationV86,
  migrationV87,
  migrationV88,
  migrationV89,
  ...migrationsV90ToV93,
  migrationV94,
  migrationV95,
  migrationV96,
  migrationV97,
  migrationV98,
  migrationV99,
  migrationV100,
  migrationV101,
  migrationV102,
  migrationV103,
  migrationV104,
  migrationV105,
  migrationV106,
  migrationV107,
  migrationV108,
  migrationV109,
  migrationV110,
  migrationV111,
  migrationV112,
  migrationV113,
  migrationV114,
  migrationV115,
  migrationV116,
  migrationV117,
  migrationV118,
  migrationV119,
  migrationV120,
  migrationV121,
  migrationV122,
  migrationV123,
  migrationV124,
  migrationV125,
  migrationV126,
  migrationV127,
  { version: 128, statements: [
    "CREATE TABLE session_projects (project TEXT PRIMARY KEY CHECK (length(project) BETWEEN 1 AND 1024)) STRICT",
    "CREATE TABLE session_reads (seq INTEGER PRIMARY KEY, at TEXT NOT NULL, attachment TEXT NOT NULL, agent TEXT NOT NULL, action TEXT NOT NULL, label TEXT NOT NULL, refused INTEGER NOT NULL) STRICT",
  ] },
  migrationV129,
  migrationV130,
  // Which models a model delegation may use. A delegation is a harness_tokens row the owner issues to another Connect.
  { version: 131, statements: [
    "ALTER TABLE harness_tokens ADD COLUMN models_json TEXT CHECK (models_json IS NULL OR (length(models_json) <= 16384 AND json_valid(models_json) AND json_type(models_json) = 'array'))",
  ] },
  migrationV132,
  migrationV133,
  migrationV134,
  { version: 135, statements: [
    `CREATE TABLE project_claims (
      project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
      grant_key TEXT NOT NULL REFERENCES session_projects(project) ON DELETE CASCADE,
      attachment TEXT NOT NULL, run_id TEXT NOT NULL, task TEXT NOT NULL, files TEXT NOT NULL, expires_at TEXT NOT NULL,
      PRIMARY KEY (project_id, grant_key, attachment, run_id)
    ) STRICT`,
    `CREATE TABLE project_handoffs (
      seq INTEGER PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
      grant_key TEXT NOT NULL REFERENCES session_projects(project) ON DELETE CASCADE,
      recipient TEXT NOT NULL, sender TEXT NOT NULL, message TEXT NOT NULL, at TEXT NOT NULL
    ) STRICT`,
    "CREATE INDEX project_inbox ON project_handoffs (project_id, recipient, seq)",
  ] },
  { version: 136, statements: ["ALTER TABLE project_handoffs ADD COLUMN recipient_run TEXT"] },
  { version: 137, statements: [
    `CREATE TABLE shared_sources (conversation TEXT NOT NULL, project TEXT NOT NULL REFERENCES session_projects(project) ON DELETE CASCADE,
      folder TEXT NOT NULL, agent TEXT NOT NULL, session TEXT NOT NULL, PRIMARY KEY(conversation, agent), UNIQUE(project, agent, session)) STRICT`,
    `CREATE TABLE shared_events (conversation TEXT NOT NULL, sequence INTEGER NOT NULL, agent TEXT NOT NULL, digest TEXT NOT NULL,
      PRIMARY KEY(conversation, sequence), FOREIGN KEY(conversation,agent) REFERENCES shared_sources(conversation,agent) ON DELETE CASCADE) STRICT`,
  ] },
  { version: 138, statements: [
    `CREATE TABLE private_boxes (address TEXT PRIMARY KEY, proof TEXT NOT NULL UNIQUE, installation TEXT NOT NULL,
      project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE, folder TEXT NOT NULL,
      grant_key TEXT NOT NULL REFERENCES session_projects(project) ON DELETE CASCADE, agent TEXT NOT NULL,
      attachment TEXT NOT NULL REFERENCES attachments(attachment_id) ON DELETE CASCADE, generation INTEGER NOT NULL,
      toolkit TEXT, expires INTEGER NOT NULL) STRICT`,
    `CREATE TABLE private_messages (sender TEXT NOT NULL REFERENCES private_boxes(address) ON DELETE CASCADE,
      request_id TEXT NOT NULL, recipient TEXT NOT NULL REFERENCES private_boxes(address) ON DELETE CASCADE,
      digest TEXT NOT NULL, message TEXT NOT NULL, sent INTEGER NOT NULL, PRIMARY KEY(sender,request_id)) STRICT`,
    ...mailboxTriggers.map(trigger => trigger.statement),
  ] },
  { version: 139, statements: ["ALTER TABLE memory_state ADD COLUMN chosen_observer TEXT", "ALTER TABLE memory_state ADD COLUMN chosen_reflector TEXT"] },
  migrationV140,
  migrationV141,
  migrationV142,
  migrationV143,
  migrationV144,
  migrationV145,
  migrationV146,
  migrationV147,
  migrationV148,
];
export const latestSchemaVersion: number = MIGRATION_CHAIN[MIGRATION_CHAIN.length - 1].version;

/**
 * A version number alone cannot identify the predecessor of the C2 migration
 * chain: C1 v31 and the later C2 v31 used different tables and column
 * meanings. This fingerprint is deliberately read-only and includes SQLite's
 * executable schema, column metadata, foreign keys, and index metadata. Names
 * alone are not sufficient evidence of ownership.
 */
const normalizeSchemaValue = (value: unknown): string | number | null => {
  if (value == null) return null;
  return typeof value === "number" ? value : String(value).replace(/\s+/g, " ").trim();
};

const schemaFingerprint = (db: DatabaseSync): string => {
  const objects = (db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all() as Array<Record<string, unknown>>)
    .map((row) => ({
      type: normalizeSchemaValue(row.type),
      name: normalizeSchemaValue(row.name),
      tbl_name: normalizeSchemaValue(row.tbl_name),
      sql: normalizeSchemaValue(row.sql),
    }));
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>)
    .map(({ name }) => ({
      name,
      columns: (db.prepare(`PRAGMA table_xinfo(${name})`).all() as Array<Record<string, unknown>>).map((row) => ({
        cid: Number(row.cid), name: normalizeSchemaValue(row.name), type: normalizeSchemaValue(row.type),
        notnull: Number(row.notnull), dflt_value: normalizeSchemaValue(row.dflt_value), pk: Number(row.pk), hidden: Number(row.hidden),
      })),
      foreignKeys: (db.prepare(`PRAGMA foreign_key_list(${name})`).all() as Array<Record<string, unknown>>).map((row) =>
        Object.fromEntries(Object.entries(row).sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => [key, value == null ? null : String(value).replace(/\s+/g, " ").trim()]))),
      indexes: (db.prepare(`PRAGMA index_list(${name})`).all() as Array<Record<string, unknown>>).map((row) => ({
        name: normalizeSchemaValue(row.name), unique: Number(row.unique), origin: normalizeSchemaValue(row.origin), partial: Number(row.partial),
        columns: (db.prepare(`PRAGMA index_xinfo(${String(row.name)})`).all() as Array<Record<string, unknown>>).map((column) => ({
          seqno: Number(column.seqno), cid: Number(column.cid), name: normalizeSchemaValue(column.name), desc: Number(column.desc),
          coll: normalizeSchemaValue(column.coll), key: Number(column.key),
        })),
      })).sort((left, right) => String(left.name).localeCompare(String(right.name))),
    }));
  return createHash("sha256").update(JSON.stringify({ objects, tables })).digest("hex");
};

/** The legacy C1 shape is the only non-C2 lineage accepted by the classifier. */
const C1_V31_SCHEMA_FINGERPRINT = "0dfc483731d548ac9d9feaf50ed553ad80ec27e6362ef26e74da4efe5962577e";
const C1_V37_SCHEMA_FINGERPRINT = "b30f0153d5fe93402387fd5189dec60d4176486359122d4d31facf54d49f4528";
const C1_BRIDGED_V44_SCHEMA_FINGERPRINT = "1ed9468f3460a340718a512420e71e416699344b08ebba0cf72df642b4ea9709";
const C1_V37_FINAL_V44_SCHEMA_FINGERPRINT = "a8dc2a8a82fb6ef046569bdf553ae686dd5a6b2243fe5cf5ffdca1ae94574f8e";
const C1_V37_PARTIAL_V44_SCHEMA_FINGERPRINT = "3d1ef348b889a1c95ea0373e9ebed135ec0ab12c51f954feb1b9f9c2d3ac4def";
const C1_V37_RECOVERED_V44_SCHEMA_FINGERPRINT = "de94b765b799f338ed3d499caeda4c830f2bd95ec29b92bfc32f183d3837fded";

export type OwnerSchemaLineage = "c1-v31" | "c1-v37" | "c1-v37-partial-v44" | "c2" | "unknown";

const canonicalFingerprints = new Map<number, string>();
const canonicalSchemaFingerprint = (version: number): string => {
  const cached = canonicalFingerprints.get(version);
  if (cached !== undefined) return cached;
  const canonical = new DatabaseSync(":memory:");
  try {
    canonical.exec("PRAGMA foreign_keys = ON");
    for (const step of MIGRATION_CHAIN) {
      if (step.version > version) break;
      for (const statement of step.statements) canonical.exec(statement);
    }
    const fingerprint = schemaFingerprint(canonical);
    canonicalFingerprints.set(version, fingerprint);
    return fingerprint;
  } finally {
    canonical.close();
  }
};

/**
 * Classifies an already-open database without changing it. Call this before
 * WAL, application-id, or migration pragmas. Unknown or mixed schemas are
 * intentionally not accepted as a known Connect lineage.
 */
export const classifyOwnerSchema = (db: DatabaseSync, version: number): OwnerSchemaLineage => {
  if (version < 1 || version > latestSchemaVersion) return "unknown";
  const fingerprint = schemaFingerprint(db);
  if (version === 31 && fingerprint === C1_V31_SCHEMA_FINGERPRINT) return "c1-v31";
  if (version === 37 && fingerprint === C1_V37_SCHEMA_FINGERPRINT) return "c1-v37";
  if ((version === 44 || version === 45) && fingerprint === C1_BRIDGED_V44_SCHEMA_FINGERPRINT) return "c2";
  if ((version === 44 || version === 45) && fingerprint === C1_V37_FINAL_V44_SCHEMA_FINGERPRINT) return "c2";
  if (version === 44 && fingerprint === C1_V37_PARTIAL_V44_SCHEMA_FINGERPRINT) return "c1-v37-partial-v44";
  if ((version === 44 || version === 45) && fingerprint === C1_V37_RECOVERED_V44_SCHEMA_FINGERPRINT) return "c2";
  return fingerprint === canonicalSchemaFingerprint(version) ? "c2" : "unknown";
};

const c1BridgeStatements = [27, 28, 29, 30, 31, 32, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43]
  .flatMap((version) => MIGRATION_CHAIN.find((step) => step.version === version)?.statements ?? []);

/**
 * C1 wrote model profile columns before the C2 chain reached the same version
 * numbers. Bridge that exact lineage in one transaction, applying only the
 * C2 objects it does not already own. The caller must have classified the
 * database from its untouched schema first.
 */
const migrateC1V31ToV44 = (db: DatabaseSync): void => {
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const statement of c1BridgeStatements) db.exec(statement);
    db.exec("PRAGMA user_version = 44");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw new Error(`connectd C1 v31 compatibility bridge failed: ${error instanceof Error ? error.message : String(error)}`);
  }
};
const migrateC1V37ToV44 = (db: DatabaseSync): void => {
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const version of [36, 37, 38, 39, 40, 41, 42, 43, 44]) for (const statement of MIGRATION_CHAIN.find((step) => step.version === version)?.statements ?? []) db.exec(statement);
    db.exec("PRAGMA user_version = 44");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw new Error(`connectd C1 v37 compatibility bridge failed: ${error instanceof Error ? error.message : String(error)}`);
  }
};
const migrateC1V37PartialV44 = (db: DatabaseSync): void => {
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const version of [36, 37]) for (const statement of MIGRATION_CHAIN.find((step) => step.version === version)?.statements ?? []) db.exec(statement);
    db.exec("PRAGMA user_version = 44");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw new Error(`connectd C1 partial v44 recovery failed: ${error instanceof Error ? error.message : String(error)}`);
  }
};
/**
 * What each version's schema must actually contain.
 * This is stated separately from the statements above on purpose. The version
 * number is a claim; this is the check of that claim. A database that says it is
 * at version 2 but carries no `model_connections` table, or carries one built by
 * some other hand, is refused at open rather than crashing on first read.
 */
export { verifyOwnerSchema } from "./migration-schema-expectations.js";

/**
 * Applies every pending step in order. Returns the version the database now
 * holds. A database ahead of this build is refused rather than downgraded,
 * because an older binary cannot know what a newer step wrote.
 */
export const migrateOwnerDatabase = (db: DatabaseSync, currentVersion: number): number => {
  if (currentVersion > latestSchemaVersion) throw new Error(`connectd refused a database at schema version ${currentVersion}; this build understands up to ${latestSchemaVersion}`);
  const lineage = currentVersion === 31 || currentVersion === 37 || currentVersion >= 43 ? classifyOwnerSchema(db, currentVersion) : "c2";
  if (lineage === "unknown") throw new Error(`connectd refused an unknown schema lineage at version ${currentVersion}`);
  if (lineage === "c1-v31") {
    migrateC1V31ToV44(db);
    currentVersion = 44;
  }
  if (lineage === "c1-v37") {
    migrateC1V37ToV44(db);
    currentVersion = 44;
  }
  if (lineage === "c1-v37-partial-v44") {
    migrateC1V37PartialV44(db);
    currentVersion = 44;
  }
  let version = currentVersion;
  for (const step of MIGRATION_CHAIN) {
    if (step.version <= version) continue;
    const foreignKeysWereOn = step.foreignKeysOff !== undefined && Number(Object.values(db.prepare("PRAGMA foreign_keys").get() ?? {})[0]) === 1;
    if (foreignKeysWereOn) db.exec("PRAGMA foreign_keys = OFF");
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const statement of step.statements) db.exec(statement);
      step.after?.(db);
      for (const table of foreignKeysWereOn ? step.foreignKeysOff ?? [] : []) {
        if (db.prepare(`PRAGMA foreign_key_check(${table})`).get() !== undefined) throw new Error(`the rebuild left ${table} with a broken reference`);
      }
      db.exec(`PRAGMA user_version = ${step.version}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw new Error(`connectd migration to schema version ${step.version} failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (foreignKeysWereOn) db.exec("PRAGMA foreign_keys = ON");
    }
    version = step.version;
  }
  return version;
};
