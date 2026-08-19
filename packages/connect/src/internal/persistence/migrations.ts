import type { DatabaseSync } from "node:sqlite";

/**
 * The one local migration chain.
 *
 * A database only moves forward. Each step runs inside its own transaction and
 * writes its own version last, so an interrupted upgrade either leaves the
 * previous version wholly intact or lands wholly on the next one.
 *
 * Version 1 is the C0 spine: metadata pragmas and no tables. Every later step
 * adds exactly the tables its owning module writes in the same slice. A table
 * whose owner does not exist yet is not created early, because an unowned table
 * cannot be read, written or proved by anything.
 */
export interface MigrationStep {
  readonly version: number;
  readonly statements: readonly string[];
}

/** The largest integer JavaScript can read back without loss. */
const maximumSafeInteger = "9007199254740991";

/**
 * `model_connections` holds model endpoint and provider lifecycle plus safe
 * metadata only. Secret bytes never enter this table: the row carries the
 * opaque OS credential-store locator, and the credential store holds the
 * material. Tool schemas belong to `tool_catalogue` and never appear here.
 *
 * `staging` is the first half of the two-store write. A staging row names the
 * credential locator before the credential exists, so a crash leaves something
 * durable that can find and remove the material. Nothing reads a staging row as
 * a connection.
 *
 * `plan_id` and `plan_digest` make the apply durable-idempotent. A lost response
 * is answered from the row after a restart rather than becoming a second effect.
 *
 * Every integer column is bounded to what the JavaScript reader can represent,
 * because a value SQLite accepts but `node:sqlite` refuses to return would make
 * an otherwise valid row unreadable.
 */
const modelConnectionsTable = `
CREATE TABLE model_connections (
  connection_id      TEXT    NOT NULL PRIMARY KEY,
  authority_id       TEXT    NOT NULL CHECK (authority_id = 'local'),
  provider           TEXT    NOT NULL CHECK (length(provider) BETWEEN 1 AND 64),
  endpoint           TEXT    NOT NULL CHECK (length(endpoint) BETWEEN 1 AND 2048),
  label              TEXT    NOT NULL CHECK (length(label) BETWEEN 1 AND 128),
  enabled            INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  generation         INTEGER NOT NULL CHECK (generation BETWEEN 1 AND ${maximumSafeInteger}),
  lifecycle_state    TEXT    NOT NULL CHECK (lifecycle_state IN ('staging', 'connected', 'disabled', 'verification_required', 'disconnected')),
  credential_kind    TEXT    NOT NULL CHECK (credential_kind IN ('api_key', 'none')),
  credential_locator TEXT             CHECK (credential_locator IS NULL OR length(credential_locator) BETWEEN 1 AND 256),
  account_label      TEXT             CHECK (account_label IS NULL OR length(account_label) BETWEEN 1 AND 128),
  plan_id            TEXT    NOT NULL CHECK (length(plan_id) BETWEEN 1 AND 128),
  plan_digest        TEXT    NOT NULL CHECK (length(plan_digest) = 64),
  created_at         TEXT    NOT NULL,
  updated_at         TEXT    NOT NULL,
  CHECK ((credential_kind = 'none') = (credential_locator IS NULL))
) STRICT
`.trim();

export const MIGRATION_CHAIN: readonly MigrationStep[] = [
  { version: 1, statements: [] },
  {
    version: 2,
    statements: [
      modelConnectionsTable,
      "CREATE UNIQUE INDEX model_connections_endpoint ON model_connections (provider, endpoint)",
      "CREATE UNIQUE INDEX model_connections_plan ON model_connections (plan_id)",
    ],
  },
];

export const latestSchemaVersion: number = MIGRATION_CHAIN[MIGRATION_CHAIN.length - 1].version;

/**
 * What each version's schema must actually contain.
 *
 * This is stated separately from the statements above on purpose. The version
 * number is a claim; this is the check of that claim. A database that says it is
 * at version 2 but carries no `model_connections` table, or carries one built by
 * some other hand, is refused at open rather than crashing on first read.
 */
interface TableExpectation {
  readonly name: string;
  readonly columns: readonly string[];
}

interface SchemaExpectation {
  readonly version: number;
  readonly tables: readonly TableExpectation[];
  readonly indexes: readonly string[];
}

const SCHEMA_EXPECTATIONS: readonly SchemaExpectation[] = [
  { version: 1, tables: [], indexes: [] },
  {
    version: 2,
    tables: [{
      name: "model_connections",
      columns: [
        "connection_id", "authority_id", "provider", "endpoint", "label", "enabled", "generation",
        "lifecycle_state", "credential_kind", "credential_locator", "account_label",
        "plan_id", "plan_digest", "created_at", "updated_at",
      ],
    }],
    indexes: ["model_connections_endpoint", "model_connections_plan"],
  },
];

/** Refuses a database whose declared version does not match the schema it holds. */
export const verifyOwnerSchema = (db: DatabaseSync, version: number): void => {
  const expectation = SCHEMA_EXPECTATIONS.find((candidate) => candidate.version === version);
  if (expectation === undefined) throw new Error(`connectd has no schema expectation for version ${version}`);
  for (const table of expectation.tables) {
    const definition = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table.name) as { sql?: string } | undefined;
    if (definition?.sql == null) throw new Error(`connectd database declares schema version ${version} but has no ${table.name} table`);
    if (!/\)\s*STRICT\s*$/i.test(String(definition.sql).trim())) throw new Error(`connectd database table ${table.name} is not STRICT`);
    const columns = (db.prepare(`PRAGMA table_info(${table.name})`).all() as Array<{ name: string }>).map((column) => String(column.name));
    if (columns.join(",") !== table.columns.join(",")) throw new Error(`connectd database table ${table.name} has columns ${columns.join(",") || "none"}, expected ${table.columns.join(",")}`);
  }
  for (const index of expectation.indexes) {
    const found = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index) as { name?: string } | undefined;
    if (found?.name == null) throw new Error(`connectd database declares schema version ${version} but is missing index ${index}`);
  }
};

/**
 * Applies every pending step in order. Returns the version the database now
 * holds. A database ahead of this build is refused rather than downgraded,
 * because an older binary cannot know what a newer step wrote.
 */
export const migrateOwnerDatabase = (db: DatabaseSync, currentVersion: number): number => {
  if (currentVersion > latestSchemaVersion) throw new Error(`connectd refused a database at schema version ${currentVersion}; this build understands up to ${latestSchemaVersion}`);
  let version = currentVersion;
  for (const step of MIGRATION_CHAIN) {
    if (step.version <= version) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const statement of step.statements) db.exec(statement);
      db.exec(`PRAGMA user_version = ${step.version}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw new Error(`connectd migration to schema version ${step.version} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    version = step.version;
  }
  return version;
};
