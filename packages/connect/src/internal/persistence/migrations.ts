import type { DatabaseSync } from "node:sqlite";
import { initialInvocationsTable, invocationsWithApprovalTable as approvalTable, invocationsWithCodeChildrenTable as codeChildrenTable } from "./invocation-migration-tables.js";
/** One local forward-only chain. Every step is one transaction and adds only tables its owner can prove. */
export interface MigrationStep {
  readonly version: number;
  readonly statements: readonly string[];
}
/** The largest integer JavaScript can read back without loss. */
const maximumSafeInteger = "9007199254740991";
const invocationsTable = initialInvocationsTable(maximumSafeInteger);
const invocationsWithCodeChildrenTable = codeChildrenTable(maximumSafeInteger);
const invocationsWithApprovalTable = approvalTable(maximumSafeInteger);
/** Safe model metadata only; credential bytes stay in the OS store. Staging and plan digests make the two-store write recoverable and idempotent. */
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
/**
 * Version 3 makes three claims true that version 2 only implied.
 *
 * `revision` is the authority revision of the whole connection set: every write
 * takes the next number, so a consumer can tell that anything changed. The
 * uniqueness key becomes the endpoint alone, because the provider is display
 * text the owner types and two spellings of it are still one upstream. And a
 * credential locator may name exactly one row, so no row can point recovery at
 * another row's material.
 */
const modelConnectionsRevision: readonly string[] = [
  `ALTER TABLE model_connections ADD COLUMN revision INTEGER NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND ${maximumSafeInteger})`,
  "UPDATE model_connections SET revision = rowid WHERE revision = 0",
  "DROP INDEX model_connections_endpoint",
  "CREATE UNIQUE INDEX model_connections_endpoint ON model_connections (endpoint)",
  "CREATE UNIQUE INDEX model_connections_locator ON model_connections (credential_locator) WHERE credential_locator IS NOT NULL",
  "CREATE UNIQUE INDEX model_connections_revision ON model_connections (revision) WHERE revision > 0",
];

/**
 * `tool_connections` is the model table's twin for a source of tools. It holds
 * the address Connect calls and the same two-store staging lifecycle, so an
 * interrupted write leaves the same durable trace and the same recovery clears
 * it. The credential material is again only in the OS credential store.
 *
 * `revision` is the same authority revision as the model table's: one number
 * across both tables, so a consumer that sees it move knows something in
 * Connections changed, whichever kind of connection changed.
 */
const toolConnectionsTable = `
CREATE TABLE tool_connections (
  connection_id      TEXT    NOT NULL PRIMARY KEY,
  authority_id       TEXT    NOT NULL CHECK (authority_id = 'local'),
  protocol           TEXT    NOT NULL CHECK (protocol IN ('mcp', 'openapi', 'graphql', 'discovery', 'website', 'custom')),
  source             TEXT    NOT NULL CHECK (length(source) BETWEEN 1 AND 2048),
  label              TEXT    NOT NULL CHECK (length(label) BETWEEN 1 AND 128),
  enabled            INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  generation         INTEGER NOT NULL CHECK (generation BETWEEN 1 AND ${maximumSafeInteger}),
  revision           INTEGER NOT NULL CHECK (revision BETWEEN 0 AND ${maximumSafeInteger}),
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
/**
 * `tool_catalogue` is what one source said it can do, at one generation of that
 * connection. It is a cache of the source's own answer, so it is replaced whole
 * rather than merged: a tool the source stopped offering must stop being
 * offered here. The rows die with their connection.
 *
 * The input schema is stored because a catalogue of tool names is not usable by
 * an agent; the agent needs the shape of each call.
 */
const toolCatalogueTable = `
CREATE TABLE tool_catalogue (
  connection_id         TEXT    NOT NULL REFERENCES tool_connections (connection_id) ON DELETE CASCADE,
  connection_generation INTEGER NOT NULL CHECK (connection_generation BETWEEN 1 AND ${maximumSafeInteger}),
  operation_key         TEXT    NOT NULL CHECK (length(operation_key) BETWEEN 1 AND 512),
  label                 TEXT    NOT NULL CHECK (length(label) BETWEEN 1 AND 128),
  description           TEXT    NOT NULL CHECK (length(description) <= 2048),
  input_schema          TEXT    NOT NULL CHECK (length(input_schema) <= 65536),
  created_at            TEXT    NOT NULL,
  PRIMARY KEY (connection_id, connection_generation, operation_key)
) STRICT
`.trim();
/**
 * `model_catalogue` is what one model upstream said it serves, at one generation
 * of that connection. It is the same kind of thing as `tool_catalogue`: a copy
 * of the upstream's own answer, replaced whole, dying with its connection.
 *
 * A model needs no input schema. The shape of a chat call is the protocol, not
 * something each model declares.
 */
const modelCatalogueTable = `
CREATE TABLE model_catalogue (
  connection_id         TEXT    NOT NULL REFERENCES model_connections (connection_id) ON DELETE CASCADE,
  connection_generation INTEGER NOT NULL CHECK (connection_generation BETWEEN 1 AND ${maximumSafeInteger}),
  operation_key         TEXT    NOT NULL CHECK (length(operation_key) BETWEEN 1 AND 256),
  label                 TEXT    NOT NULL CHECK (length(label) BETWEEN 1 AND 128),
  description           TEXT    NOT NULL CHECK (length(description) <= 2048),
  created_at            TEXT    NOT NULL,
  PRIMARY KEY (connection_id, connection_generation, operation_key)
) STRICT
`.trim();

/**
 * `attachments` holds what Connect changed in an agent's own configuration, and
 * what it must put back.
 *
 * The row is written before the file is touched, so a daemon that dies mid
 * attachment still finds the exact fragment it staged and the exact bytes that
 * were there before. Without the previous bytes stored here, a rollback would
 * be a guess.
 *
 * A staging row is not an attachment. Both canaries must pass before the row
 * says attached, because an agent configured to reach a daemon that never
 * answered is not attached to anything.
 *
 * A null `restore_bytes` means there was no file before Connect wrote one, so
 * rolling back means removing the file rather than writing an empty one.
 *
 * One live row per agent is a database rule, not a code rule. That is what
 * stops a second generation from ever being issued for the same agent.
 */
const attachmentsTable = `
CREATE TABLE attachments (
  attachment_id   TEXT    NOT NULL PRIMARY KEY,
  agent_id        TEXT    NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 64),
  generation      INTEGER NOT NULL CHECK (generation BETWEEN 1 AND ${maximumSafeInteger}),
  lifecycle_state TEXT    NOT NULL CHECK (lifecycle_state IN ('staging', 'attached', 'detached')),
  binary_path     TEXT    NOT NULL CHECK (length(binary_path) BETWEEN 1 AND 1024),
  binary_version  TEXT    NOT NULL CHECK (length(binary_version) BETWEEN 1 AND 128),
  config_path     TEXT    NOT NULL CHECK (length(config_path) BETWEEN 1 AND 1024),
  source_digest   TEXT    NOT NULL CHECK (length(source_digest) = 64),
  managed_digest  TEXT    NOT NULL CHECK (length(managed_digest) = 64),
  restore_digest  TEXT    NOT NULL CHECK (length(restore_digest) = 64),
  restore_bytes   TEXT             CHECK (restore_bytes IS NULL OR length(restore_bytes) <= 1048576),
  model_canary    TEXT    NOT NULL CHECK (model_canary IN ('pending', 'pass', 'fail', 'skipped')),
  tool_canary     TEXT    NOT NULL CHECK (tool_canary IN ('pending', 'pass', 'fail', 'skipped')),
  plan_id         TEXT    NOT NULL CHECK (length(plan_id) BETWEEN 1 AND 128),
  plan_digest     TEXT    NOT NULL CHECK (length(plan_digest) = 64),
  created_at      TEXT    NOT NULL,
  updated_at      TEXT    NOT NULL,
  CHECK (lifecycle_state <> 'attached' OR (model_canary IN ('pass', 'skipped') AND tool_canary IN ('pass', 'skipped')))
) STRICT
`.trim();

const attachmentsModelFirstTable = attachmentsTable.replace("CREATE TABLE attachments (", "CREATE TABLE attachments_v14 ("); // `skipped`: model-first, no tool configured/checked.
/**
 * Immutable artifact metadata is the durable counterpart to bytes in the
 * content-addressed store.  Bytes are never placed in SQLite, while a blob
 * file without one of these rows is not an artifact and is removed on owner
 * reconciliation.  A lineage records create/update/delete history without
 * mutating an already issued version.
 */
const artifactsTable = `
CREATE TABLE artifacts (
  artifact_id       TEXT    NOT NULL PRIMARY KEY CHECK (length(artifact_id) BETWEEN 1 AND 128),
  lineage_id        TEXT    NOT NULL CHECK (length(lineage_id) BETWEEN 1 AND 128),
  version           INTEGER NOT NULL CHECK (version BETWEEN 1 AND ${maximumSafeInteger}),
  prior_artifact_id TEXT             REFERENCES artifacts (artifact_id),
  lifecycle_state   TEXT    NOT NULL CHECK (lifecycle_state IN ('available', 'tombstoned')),
  label             TEXT    NOT NULL CHECK (length(label) BETWEEN 1 AND 256),
  sha256            TEXT             CHECK (sha256 IS NULL OR length(sha256) = 64),
  media_type        TEXT             CHECK (media_type IS NULL OR length(media_type) BETWEEN 1 AND 128),
  size              INTEGER          CHECK (size IS NULL OR size BETWEEN 0 AND 1073741824),
  created_at        TEXT    NOT NULL,
  UNIQUE (lineage_id, version),
  CHECK ((lifecycle_state = 'available') = (sha256 IS NOT NULL AND media_type IS NOT NULL AND size IS NOT NULL)),
  CHECK ((lifecycle_state = 'tombstoned') = (sha256 IS NULL AND media_type IS NULL AND size IS NULL))
) STRICT
`.trim();

/** OAuth state/token bytes stay in the OS store; SQLite has only opaque locators and recovery state. */
const oauthOperationsTable = `
CREATE TABLE oauth_operations (
  operation_id       TEXT    NOT NULL PRIMARY KEY CHECK (length(operation_id) BETWEEN 1 AND 128),
  connection_id      TEXT             CHECK (connection_id IS NULL OR length(connection_id) BETWEEN 1 AND 128),
  operation_kind     TEXT    NOT NULL CHECK (operation_kind IN ('authorize', 'refresh', 'revoke')),
  provider           TEXT    NOT NULL CHECK (length(provider) BETWEEN 1 AND 128),
  lifecycle_state    TEXT    NOT NULL CHECK (lifecycle_state IN ('staging', 'pending_callback', 'dispatching', 'succeeded', 'failed', 'effect_unknown', 'expired')),
  operation_locator  TEXT             CHECK (operation_locator IS NULL OR length(operation_locator) = 64),
  grant_locator      TEXT             CHECK (grant_locator IS NULL OR length(grant_locator) = 64),
  state_sha256       TEXT             CHECK (state_sha256 IS NULL OR length(state_sha256) = 64),
  request_digest     TEXT    NOT NULL CHECK (length(request_digest) = 64),
  expires_at         TEXT    NOT NULL,
  failure_code       TEXT             CHECK (failure_code IS NULL OR failure_code IN ('provider_denied', 'exchange_failed', 'effect_unknown', 'expired')),
  created_at         TEXT    NOT NULL,
  updated_at         TEXT    NOT NULL,
  CHECK (lifecycle_state NOT IN ('staging', 'pending_callback') OR (operation_locator IS NOT NULL AND state_sha256 IS NOT NULL)),
  CHECK (lifecycle_state <> 'succeeded' OR grant_locator IS NOT NULL),
  CHECK ((lifecycle_state IN ('failed', 'effect_unknown')) = (failure_code IS NOT NULL)),
  CHECK ((lifecycle_state = 'effect_unknown') = (failure_code = 'effect_unknown')),
  CHECK ((operation_kind = 'authorize') = (state_sha256 IS NOT NULL))
) STRICT
`.trim();

/** Package revisions are immutable manifests; bytes live in the managed content store. */
const packageRevisionsTable = `
CREATE TABLE package_revisions (
  package_id       TEXT    NOT NULL CHECK (length(package_id) BETWEEN 1 AND 128),
  revision         INTEGER NOT NULL CHECK (revision BETWEEN 1 AND ${maximumSafeInteger}),
  manifest_json    TEXT    NOT NULL CHECK (length(manifest_json) BETWEEN 2 AND 4194304),
  root_sha256      TEXT    NOT NULL CHECK (length(root_sha256) = 64),
  source_locator   TEXT    NOT NULL CHECK (length(source_locator) BETWEEN 1 AND 2048),
  license          TEXT    NOT NULL CHECK (length(license) BETWEEN 1 AND 256),
  created_at       TEXT    NOT NULL,
  PRIMARY KEY (package_id, revision)
) STRICT
`.trim();

/** One staged installation generation, with explicit mixed/recovery truth. */
const packageInstallationsTable = `
CREATE TABLE package_installations (
  installation_id  TEXT    NOT NULL PRIMARY KEY CHECK (length(installation_id) BETWEEN 1 AND 128),
  package_id       TEXT    NOT NULL CHECK (length(package_id) BETWEEN 1 AND 128),
  revision         INTEGER NOT NULL CHECK (revision BETWEEN 1 AND ${maximumSafeInteger}),
  generation       INTEGER NOT NULL CHECK (generation BETWEEN 1 AND ${maximumSafeInteger}),
  desired_state    TEXT    NOT NULL CHECK (desired_state IN ('enabled', 'disabled')),
  lifecycle_state  TEXT    NOT NULL CHECK (lifecycle_state IN ('staged', 'applying', 'enabled', 'disabled', 'updating', 'recovery_required', 'failed', 'uninstalled')),
  current_revision INTEGER CHECK (current_revision IS NULL OR current_revision BETWEEN 1 AND ${maximumSafeInteger}),
  created_at       TEXT    NOT NULL,
  updated_at       TEXT    NOT NULL,
  UNIQUE (package_id, generation)
) STRICT
`.trim();

/** Durable content-bound per-target effects. A receipt is never a Package authority. */
const packageProjectionReceiptsTable = `
CREATE TABLE package_projection_receipts (
  installation_id      TEXT    NOT NULL REFERENCES package_installations (installation_id) ON DELETE CASCADE,
  package_id            TEXT    NOT NULL CHECK (length(package_id) BETWEEN 1 AND 128),
  package_revision      INTEGER NOT NULL CHECK (package_revision BETWEEN 1 AND ${maximumSafeInteger}),
  installation_generation INTEGER NOT NULL CHECK (installation_generation BETWEEN 1 AND ${maximumSafeInteger}),
  target_id             TEXT    NOT NULL CHECK (length(target_id) BETWEEN 1 AND 128),
  contribution_id       TEXT    NOT NULL CHECK (length(contribution_id) BETWEEN 1 AND 256),
  attachment_generation INTEGER NOT NULL CHECK (attachment_generation BETWEEN 1 AND ${maximumSafeInteger}),
  status                TEXT    NOT NULL CHECK (status IN ('staged', 'applied', 'removed', 'rolled_back', 'recovery_required')),
  before_digest         TEXT    NOT NULL CHECK (length(before_digest) = 64),
  after_digest          TEXT    NOT NULL CHECK (length(after_digest) = 64),
  rollback_digest       TEXT    NOT NULL CHECK (length(rollback_digest) = 64),
  receipt_digest        TEXT    NOT NULL CHECK (length(receipt_digest) = 64),
  updated_at            TEXT    NOT NULL,
  PRIMARY KEY (installation_id, target_id, contribution_id)
) STRICT
`.trim();

/** Immutable bytes captured at Package install; source paths are never read for a later projection. */
const packageRevisionFilesTable = `
CREATE TABLE package_revision_files (
  package_id       TEXT    NOT NULL,
  revision         INTEGER NOT NULL CHECK (revision BETWEEN 1 AND ${maximumSafeInteger}),
  contribution_id  TEXT    NOT NULL CHECK (length(contribution_id) BETWEEN 1 AND 256),
  path             TEXT    NOT NULL CHECK (length(path) BETWEEN 1 AND 4096),
  bytes            BLOB    NOT NULL,
  sha256           TEXT    NOT NULL CHECK (length(sha256) = 64),
  size             INTEGER NOT NULL CHECK (size BETWEEN 0 AND 1073741824),
  created_at       TEXT    NOT NULL,
  PRIMARY KEY (package_id, revision, contribution_id, path),
  FOREIGN KEY (package_id, revision) REFERENCES package_revisions (package_id, revision) ON DELETE CASCADE
) STRICT
`.trim();

/** Durable per-target intent. AgentAccess owns inspection/application; Packages owns this truth. */
const packageProjectionIntentsTable = `
CREATE TABLE package_projection_intents (
  installation_id       TEXT    NOT NULL REFERENCES package_installations (installation_id) ON DELETE CASCADE,
  package_id            TEXT    NOT NULL CHECK (length(package_id) BETWEEN 1 AND 128),
  package_revision      INTEGER NOT NULL CHECK (package_revision BETWEEN 1 AND ${maximumSafeInteger}),
  installation_generation INTEGER NOT NULL CHECK (installation_generation BETWEEN 1 AND ${maximumSafeInteger}),
  target_id             TEXT    NOT NULL CHECK (length(target_id) BETWEEN 1 AND 128),
  contribution_id       TEXT    NOT NULL CHECK (length(contribution_id) BETWEEN 1 AND 256),
  ownership_marker      TEXT    NOT NULL CHECK (length(ownership_marker) BETWEEN 1 AND 128),
  desired_state         TEXT    NOT NULL CHECK (desired_state IN ('present', 'absent')),
  expected_digest       TEXT    NOT NULL CHECK (length(expected_digest) = 64),
  inspection_state      TEXT    NOT NULL CHECK (inspection_state IN ('not_applied', 'settled_exact', 'conflict')),
  updated_at            TEXT    NOT NULL,
  PRIMARY KEY (installation_id, target_id, contribution_id)
) STRICT
`.trim();

/** Version 10 adds the restrictive artifact reference to a settled call. */
const invocationsWithArtifactsTable = `
CREATE TABLE invocations_v10 (
  invocation_id      TEXT    NOT NULL PRIMARY KEY CHECK (length(invocation_id) = 64),
  attachment_id      TEXT    NOT NULL CHECK (length(attachment_id) BETWEEN 1 AND 128),
  client_request_id  TEXT    NOT NULL CHECK (length(client_request_id) BETWEEN 1 AND 128),
  resource_address   TEXT    NOT NULL CHECK (length(resource_address) BETWEEN 1 AND 4096),
  catalogue_revision INTEGER NOT NULL CHECK (catalogue_revision BETWEEN 0 AND ${maximumSafeInteger}),
  input_digest       TEXT    NOT NULL CHECK (length(input_digest) = 64),
  lifecycle_state    TEXT    NOT NULL CHECK (lifecycle_state IN ('accepted', 'dispatching', 'succeeded', 'failed', 'effect_unknown')),
  result_inline      TEXT             CHECK (result_inline IS NULL OR length(result_inline) <= 262144),
  result_artifact_id TEXT             REFERENCES artifacts (artifact_id),
  result_sha256      TEXT             CHECK (result_sha256 IS NULL OR length(result_sha256) = 64),
  result_media_type  TEXT             CHECK (result_media_type IS NULL OR length(result_media_type) BETWEEN 1 AND 128),
  result_size        INTEGER          CHECK (result_size IS NULL OR result_size BETWEEN 0 AND 1073741824),
  failure_reason     TEXT             CHECK (failure_reason IS NULL OR failure_reason IN ('invalid_request', 'stale_address', 'dispatch_failed', 'permission_denied', 'unsupported_in_c0')),
  failure_message    TEXT             CHECK (failure_message IS NULL OR length(failure_message) BETWEEN 1 AND 2048),
  reconciliation_id  TEXT             CHECK (reconciliation_id IS NULL OR length(reconciliation_id) = 64),
  effect_reason      TEXT             CHECK (effect_reason IS NULL OR effect_reason IN ('provider_timeout', 'connection_lost', 'process_crash')),
  created_at         TEXT    NOT NULL,
  updated_at         TEXT    NOT NULL,
  UNIQUE (attachment_id, client_request_id),
  CHECK ((lifecycle_state = 'succeeded') = ((result_sha256 IS NOT NULL AND result_media_type IS NOT NULL AND result_size IS NOT NULL) AND ((result_inline IS NOT NULL AND result_artifact_id IS NULL) OR (result_inline IS NULL AND result_artifact_id IS NOT NULL)))),
  CHECK ((lifecycle_state = 'failed') = (failure_reason IS NOT NULL AND failure_message IS NOT NULL)),
  CHECK ((lifecycle_state = 'effect_unknown') = (reconciliation_id IS NOT NULL AND effect_reason IS NOT NULL))
) STRICT
`.trim();

/**
 * Version 7 makes a connection the owner ended a record rather than a claim on
 * its upstream.
 *
 * Disconnect leaves the row behind. That row is what a restored backup reads as
 * "this credential is gone", and what stops a revision number that was once
 * live from being handed out a second time. But a connection the owner ended
 * must not stop them connecting that same upstream again, so the uniqueness of
 * an endpoint and of a tool source now covers every row except an ended one.
 *
 * A write still in progress keeps its claim. Staging is how a second write to
 * the same upstream is refused before either of them creates any material, and
 * an index that let go of it would give that away.
 */
const disconnectedRowsFreeTheirUpstream: readonly string[] = [
  "DROP INDEX model_connections_endpoint",
  "CREATE UNIQUE INDEX model_connections_endpoint ON model_connections (endpoint) WHERE lifecycle_state <> 'disconnected'",
  "DROP INDEX tool_connections_source",
  "CREATE UNIQUE INDEX tool_connections_source ON tool_connections (source) WHERE lifecycle_state <> 'disconnected'",
];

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
  { version: 3, statements: modelConnectionsRevision },
  {
    version: 4,
    statements: [
      toolConnectionsTable,
      "CREATE UNIQUE INDEX tool_connections_source ON tool_connections (source)",
      "CREATE UNIQUE INDEX tool_connections_plan ON tool_connections (plan_id)",
      "CREATE UNIQUE INDEX tool_connections_locator ON tool_connections (credential_locator) WHERE credential_locator IS NOT NULL",
      "CREATE UNIQUE INDEX tool_connections_revision ON tool_connections (revision) WHERE revision > 0",
      toolCatalogueTable,
    ],
  },
  { version: 5, statements: [modelCatalogueTable] },
  {
    version: 6,
    statements: [
      attachmentsTable,
      "CREATE UNIQUE INDEX attachments_generation ON attachments (agent_id, generation)",
      "CREATE UNIQUE INDEX attachments_plan ON attachments (plan_id)",
      // At most one attachment per agent is live at a time. A second generation
      // cannot be issued while one is staged or attached, whatever the caller
      // believes.
      "CREATE UNIQUE INDEX attachments_live ON attachments (agent_id) WHERE lifecycle_state <> 'detached'",
    ],
  },
  { version: 7, statements: disconnectedRowsFreeTheirUpstream },
  {
    version: 8,
    statements: [
      invocationsTable,
      "CREATE INDEX invocations_state ON invocations (lifecycle_state)",
    ],
  },
  {
    // Each catalogue row is an operation Connect itself knows how to deliver,
    // not a label that must be re-derived from mutable source bytes at call
    // time. Recipes carry no credential material and are bounded like schemas.
    version: 9,
    statements: [
      "ALTER TABLE tool_catalogue ADD COLUMN delivery_recipe TEXT NOT NULL DEFAULT '{}' CHECK (length(delivery_recipe) BETWEEN 2 AND 65536)",
    ],
  },
  {
    version: 10,
    statements: [
      artifactsTable,
      invocationsWithArtifactsTable,
      "INSERT INTO invocations_v10 (invocation_id, attachment_id, client_request_id, resource_address, catalogue_revision, input_digest, lifecycle_state, result_inline, result_sha256, result_media_type, result_size, failure_reason, failure_message, reconciliation_id, effect_reason, created_at, updated_at) SELECT invocation_id, attachment_id, client_request_id, resource_address, catalogue_revision, input_digest, lifecycle_state, result_inline, result_sha256, result_media_type, result_size, failure_reason, failure_message, reconciliation_id, effect_reason, created_at, updated_at FROM invocations",
      "DROP TABLE invocations",
      "ALTER TABLE invocations_v10 RENAME TO invocations",
      "CREATE INDEX invocations_state ON invocations (lifecycle_state)",
      "CREATE INDEX artifacts_lineage ON artifacts (lineage_id, version)",
    ],
  },
  {
    // A source URL describes a provider endpoint, not one owner account.
    version: 11,
    statements: [
      "DROP INDEX tool_connections_source",
      "CREATE INDEX tool_connections_source ON tool_connections (source)",
    ],
  },
  {
    // OAuth state is a Connections-owned lifecycle; the table appears only
    // with the owner that can reconcile its OS-store material.
    version: 12,
    statements: [
      oauthOperationsTable,
      "CREATE UNIQUE INDEX oauth_operations_operation_locator ON oauth_operations (operation_locator) WHERE operation_locator IS NOT NULL",
      "CREATE UNIQUE INDEX oauth_operations_grant_locator ON oauth_operations (grant_locator) WHERE grant_locator IS NOT NULL",
      "CREATE UNIQUE INDEX oauth_operations_live_connection ON oauth_operations (connection_id, operation_kind) WHERE connection_id IS NOT NULL AND lifecycle_state IN ('staging', 'pending_callback', 'dispatching')",
    ],
  },
  { version: 13, statements: ["CREATE UNIQUE INDEX oauth_operations_state ON oauth_operations (state_sha256) WHERE state_sha256 IS NOT NULL"] },
  {
    // Invocations retain attachment identities after detach; replace only the attachment check.
    version: 14,
    statements: [
      attachmentsModelFirstTable,
      "INSERT INTO attachments_v14 (attachment_id, agent_id, generation, lifecycle_state, binary_path, binary_version, config_path, source_digest, managed_digest, restore_digest, restore_bytes, model_canary, tool_canary, plan_id, plan_digest, created_at, updated_at) SELECT attachment_id, agent_id, generation, lifecycle_state, binary_path, binary_version, config_path, source_digest, managed_digest, restore_digest, restore_bytes, model_canary, tool_canary, plan_id, plan_digest, created_at, updated_at FROM attachments",
      "DROP TABLE attachments",
      "ALTER TABLE attachments_v14 RENAME TO attachments",
      "CREATE UNIQUE INDEX attachments_generation ON attachments (agent_id, generation)",
      "CREATE UNIQUE INDEX attachments_plan ON attachments (plan_id)",
      "CREATE UNIQUE INDEX attachments_live ON attachments (agent_id) WHERE lifecycle_state <> 'detached'",
    ],
  },
  // Rebuild preserves existing catalogue rows and their delivery recipe while
  // extending the ownership bound for Graph's valid long operation IDs.
  { version: 15, statements: [toolCatalogueTable.replace("tool_catalogue", "tool_catalogue_v15"), "ALTER TABLE tool_catalogue_v15 ADD COLUMN delivery_recipe TEXT NOT NULL DEFAULT '{}' CHECK (length(delivery_recipe) BETWEEN 2 AND 65536)", "INSERT INTO tool_catalogue_v15 (connection_id, connection_generation, operation_key, label, description, input_schema, created_at, delivery_recipe) SELECT connection_id, connection_generation, operation_key, label, description, input_schema, created_at, delivery_recipe FROM tool_catalogue", "DROP TABLE tool_catalogue", "ALTER TABLE tool_catalogue_v15 RENAME TO tool_catalogue"] },
  // One logical refresh reuses its connection's grant locator; history must not forbid it.
  { version: 16, statements: ["DROP INDEX IF EXISTS oauth_operations_grant_locator", "CREATE INDEX oauth_operations_grant_locator ON oauth_operations (grant_locator) WHERE grant_locator IS NOT NULL"] },
  // Correct the mutually exclusive effect-unknown constraints from version 12.
  { version: 17, statements: [oauthOperationsTable.replace("oauth_operations", "oauth_operations_v17"), "INSERT INTO oauth_operations_v17 (operation_id, connection_id, operation_kind, provider, lifecycle_state, operation_locator, grant_locator, state_sha256, request_digest, expires_at, failure_code, created_at, updated_at) SELECT operation_id, connection_id, operation_kind, provider, lifecycle_state, operation_locator, grant_locator, state_sha256, request_digest, expires_at, failure_code, created_at, updated_at FROM oauth_operations", "DROP TABLE oauth_operations", "ALTER TABLE oauth_operations_v17 RENAME TO oauth_operations", "CREATE UNIQUE INDEX oauth_operations_operation_locator ON oauth_operations (operation_locator) WHERE operation_locator IS NOT NULL", "CREATE INDEX oauth_operations_grant_locator ON oauth_operations (grant_locator) WHERE grant_locator IS NOT NULL", "CREATE UNIQUE INDEX oauth_operations_live_connection ON oauth_operations (connection_id, operation_kind) WHERE connection_id IS NOT NULL AND lifecycle_state IN ('staging', 'pending_callback', 'dispatching')", "CREATE UNIQUE INDEX oauth_operations_state ON oauth_operations (state_sha256) WHERE state_sha256 IS NOT NULL"] },
  {
    // There is no second program-runs table: each code callback is one normal
    // invocation linked to its program parent and stable callback ordinal.
    version: 18,
    statements: [
      invocationsWithCodeChildrenTable,
      "INSERT INTO invocations_v18 (invocation_id, attachment_id, client_request_id, resource_address, catalogue_revision, input_digest, lifecycle_state, result_inline, result_artifact_id, result_sha256, result_media_type, result_size, failure_reason, failure_message, reconciliation_id, effect_reason, created_at, updated_at) SELECT invocation_id, attachment_id, client_request_id, resource_address, catalogue_revision, input_digest, lifecycle_state, result_inline, result_artifact_id, result_sha256, result_media_type, result_size, failure_reason, failure_message, reconciliation_id, effect_reason, created_at, updated_at FROM invocations",
      "DROP TABLE invocations",
      "ALTER TABLE invocations_v18 RENAME TO invocations",
      "CREATE INDEX invocations_state ON invocations (lifecycle_state)",
      "CREATE UNIQUE INDEX invocations_parent_ordinal ON invocations (parent_invocation_id, child_ordinal) WHERE parent_invocation_id IS NOT NULL",
    ],
  },
  {
    // An approval belongs to its invocation; freezing its request makes a
    // restart-safe resume possible without a parallel approval/workflow table.
    version: 19,
    statements: [
      invocationsWithApprovalTable,
      "INSERT INTO invocations_v19 (invocation_id, attachment_id, client_request_id, resource_address, catalogue_revision, input_digest, parent_invocation_id, child_ordinal, lifecycle_state, result_inline, result_artifact_id, result_sha256, result_media_type, result_size, failure_reason, failure_message, reconciliation_id, effect_reason, created_at, updated_at) SELECT invocation_id, attachment_id, client_request_id, resource_address, catalogue_revision, input_digest, parent_invocation_id, child_ordinal, lifecycle_state, result_inline, result_artifact_id, result_sha256, result_media_type, result_size, failure_reason, failure_message, reconciliation_id, effect_reason, created_at, updated_at FROM invocations",
      "DROP TABLE invocations", "ALTER TABLE invocations_v19 RENAME TO invocations",
      "CREATE INDEX invocations_state ON invocations (lifecycle_state)",
      "CREATE UNIQUE INDEX invocations_parent_ordinal ON invocations (parent_invocation_id, child_ordinal) WHERE parent_invocation_id IS NOT NULL",
      "CREATE UNIQUE INDEX invocations_continuation ON invocations (continuation_id) WHERE continuation_id IS NOT NULL",
    ],
  },
  { version: 20, statements: ["ALTER TABLE tool_catalogue ADD COLUMN app_artifact_id TEXT REFERENCES artifacts (artifact_id) ON DELETE RESTRICT"] },
  { version: 21, statements: [packageRevisionsTable, packageInstallationsTable, packageProjectionReceiptsTable, "CREATE INDEX package_installations_state ON package_installations (lifecycle_state)", "CREATE INDEX package_receipts_installation ON package_projection_receipts (installation_id)"] },
  { version: 22, statements: [packageRevisionFilesTable, packageProjectionIntentsTable, "CREATE INDEX package_revision_files_revision ON package_revision_files (package_id, revision)", "CREATE INDEX package_projection_intents_installation ON package_projection_intents (installation_id)"] },
  { version: 23, statements: [
    "ALTER TABLE package_projection_intents ADD COLUMN canonical_target_json TEXT NOT NULL DEFAULT '{\"schema\":\"CanonicalProjectionTargetV1\",\"canonicalParentIdentity\":\"legacy\",\"normalizedRelativePath\":\"legacy\",\"filesystemCaseMode\":\"sensitive\",\"materializationMode\":\"atomic_directory\",\"managedObjectKind\":\"native_skill_directory\",\"canonicalTargetId\":\"0000000000000000000000000000000000000000000000000000000000000000\"}'",
    "ALTER TABLE package_projection_intents ADD COLUMN effect_identity TEXT NOT NULL DEFAULT 'legacy'",
    "ALTER TABLE package_projection_intents ADD COLUMN preimage_digest TEXT NOT NULL DEFAULT '0000000000000000000000000000000000000000000000000000000000000000'",
    "ALTER TABLE package_projection_intents ADD COLUMN preimage_state TEXT NOT NULL DEFAULT 'present' CHECK (preimage_state IN ('absent', 'present'))",
    "ALTER TABLE package_projection_intents ADD COLUMN desired_digest TEXT NOT NULL DEFAULT '0000000000000000000000000000000000000000000000000000000000000000'",
    "ALTER TABLE package_projection_intents ADD COLUMN rollback_reference TEXT NOT NULL DEFAULT 'legacy'",
    "ALTER TABLE package_projection_intents ADD COLUMN consumer_generations_json TEXT NOT NULL DEFAULT '[]'",
    "UPDATE package_projection_intents SET inspection_state = 'conflict', effect_identity = 'legacy:' || installation_id || ':' || target_id || ':' || contribution_id, preimage_digest = expected_digest, desired_digest = expected_digest, rollback_reference = 'legacy:' || installation_id WHERE effect_identity = 'legacy'",
  ] },
  { version: 24, statements: [
    "ALTER TABLE package_projection_intents ADD COLUMN rollback_artifact_json TEXT NOT NULL DEFAULT '{\"schema\":\"ProjectionRollbackArtifactV1\",\"reference\":\"legacy\",\"state\":\"absent\",\"files\":[]}'",
  ] },
  { version: 25, statements: ["ALTER TABLE package_revision_files ADD COLUMN executable INTEGER NOT NULL DEFAULT 0 CHECK (executable IN (0, 1))"] },
  { version: 26, statements: [
    `CREATE TABLE package_revision_files_v26 (package_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND ${maximumSafeInteger}), contribution_id TEXT NOT NULL CHECK (length(contribution_id) BETWEEN 1 AND 256), path TEXT NOT NULL CHECK (length(path) BETWEEN 1 AND 4096), bytes BLOB NOT NULL, sha256 TEXT NOT NULL CHECK (length(sha256) = 64), size INTEGER NOT NULL CHECK (size BETWEEN 0 AND 1073741824), executable INTEGER NOT NULL CHECK (executable IN (0, 1)), created_at TEXT NOT NULL, PRIMARY KEY (package_id, revision, contribution_id, path), FOREIGN KEY (package_id, revision) REFERENCES package_revisions (package_id, revision) ON DELETE CASCADE) STRICT`,
    "INSERT INTO package_revision_files_v26 (package_id, revision, contribution_id, path, bytes, sha256, size, executable, created_at) SELECT package_id, revision, 'legacy', path, bytes, sha256, size, executable, created_at FROM package_revision_files",
    "DROP TABLE package_revision_files", "ALTER TABLE package_revision_files_v26 RENAME TO package_revision_files", "CREATE INDEX package_revision_files_revision ON package_revision_files (package_id, revision)"
  ] },
  { version: 27, statements: [
    `CREATE TABLE attachments_v27 (attachment_id TEXT NOT NULL PRIMARY KEY, agent_id TEXT NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 64), generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND ${maximumSafeInteger}), lifecycle_state TEXT NOT NULL CHECK (lifecycle_state IN ('staging', 'attached', 'detached')), binary_path TEXT NOT NULL CHECK (length(binary_path) BETWEEN 1 AND 1024), binary_version TEXT NOT NULL CHECK (length(binary_version) BETWEEN 1 AND 128), config_path TEXT NOT NULL CHECK (length(config_path) BETWEEN 1 AND 1024), source_digest TEXT NOT NULL CHECK (length(source_digest) = 64), managed_digest TEXT NOT NULL CHECK (length(managed_digest) = 64), restore_digest TEXT NOT NULL CHECK (length(restore_digest) = 64), restore_bytes TEXT CHECK (restore_bytes IS NULL OR length(restore_bytes) <= 1048576), model_canary TEXT NOT NULL CHECK (model_canary IN ('pending', 'pass', 'fail', 'skipped')), tool_canary TEXT NOT NULL CHECK (tool_canary IN ('pending', 'pass', 'fail', 'skipped')), plan_id TEXT NOT NULL CHECK (length(plan_id) BETWEEN 1 AND 128), plan_digest TEXT NOT NULL CHECK (length(plan_digest) = 64), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, CHECK (lifecycle_state <> 'attached' OR (model_canary IN ('pass', 'skipped') AND tool_canary IN ('pass', 'skipped')))) STRICT`,
    "INSERT INTO attachments_v27 (attachment_id, agent_id, generation, lifecycle_state, binary_path, binary_version, config_path, source_digest, managed_digest, restore_digest, restore_bytes, model_canary, tool_canary, plan_id, plan_digest, created_at, updated_at) SELECT attachment_id, agent_id, generation, lifecycle_state, binary_path, binary_version, config_path, source_digest, managed_digest, restore_digest, restore_bytes, model_canary, tool_canary, plan_id, plan_digest, created_at, updated_at FROM attachments",
    "DROP TABLE attachments", "ALTER TABLE attachments_v27 RENAME TO attachments", "CREATE UNIQUE INDEX attachments_generation ON attachments (agent_id, generation)", "CREATE UNIQUE INDEX attachments_plan ON attachments (plan_id)", "CREATE UNIQUE INDEX attachments_live ON attachments (agent_id) WHERE lifecycle_state <> 'detached'",
  ] },
  { version: 28, statements: [
    "ALTER TABLE model_connections ADD COLUMN model_key TEXT CHECK (model_key IS NULL OR length(model_key) BETWEEN 1 AND 256)",
  ] },
  { version: 29, statements: [
    "ALTER TABLE model_connections ADD COLUMN subscription_profile TEXT NOT NULL DEFAULT 'generic_oauth' CHECK (subscription_profile IN ('codex_subscription', 'claude_subscription', 'generic_oauth'))",
  ] },
  { version: 30, statements: [
    "ALTER TABLE model_connections ADD COLUMN wire_profile TEXT NOT NULL DEFAULT 'openai_compatible' CHECK (wire_profile IN ('openai_compatible', 'anthropic_api'))",
  ] },
  { version: 31, statements: [
    "ALTER TABLE oauth_operations ADD COLUMN subscription_profile TEXT NOT NULL DEFAULT 'generic_oauth' CHECK (subscription_profile IN ('codex_subscription', 'claude_subscription', 'generic_oauth'))",
  ] },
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

interface IndexExpectation {
  readonly name: string;
  readonly table: string;
  readonly columns: readonly string[];
  readonly unique: boolean;
  /**
   * The condition that decides which rows the index covers, exactly as the
   * index states it, or nothing when it covers them all.
   *
   * Which rows an index covers is half of what it enforces. An endpoint index
   * over every row would refuse an upstream the owner disconnected and wants
   * back; one over the ended rows only would let two live connections claim the
   * same upstream. Both of those are partial indexes, so the condition itself is
   * what has to match.
   */
  readonly where: string | undefined;
}

interface SchemaExpectation {
  readonly version: number;
  readonly tables: readonly TableExpectation[];
  readonly indexes: readonly IndexExpectation[];
}

const modelConnectionColumns: readonly string[] = [
  "connection_id", "authority_id", "provider", "endpoint", "label", "enabled", "generation",
  "lifecycle_state", "credential_kind", "credential_locator", "account_label",
  "plan_id", "plan_digest", "created_at", "updated_at",
];

const toolConnectionColumns: readonly string[] = [
  "connection_id", "authority_id", "protocol", "source", "label", "enabled", "generation", "revision",
  "lifecycle_state", "credential_kind", "credential_locator", "account_label",
  "plan_id", "plan_digest", "created_at", "updated_at",
];

const toolCatalogueColumns: readonly string[] = [
  "connection_id", "connection_generation", "operation_key", "label", "description", "input_schema", "created_at",
];
const toolCatalogueRecipeColumns: readonly string[] = [
  "connection_id", "connection_generation", "operation_key", "label", "description", "input_schema", "created_at", "delivery_recipe",
];
const toolCatalogueAppColumns: readonly string[] = [...toolCatalogueRecipeColumns, "app_artifact_id"];

const modelCatalogueColumns: readonly string[] = [
  "connection_id", "connection_generation", "operation_key", "label", "description", "created_at",
];

const attachmentColumns: readonly string[] = [
  "attachment_id", "agent_id", "generation", "lifecycle_state", "binary_path", "binary_version",
  "config_path", "source_digest", "managed_digest", "restore_digest", "restore_bytes",
  "model_canary", "tool_canary", "plan_id", "plan_digest", "created_at", "updated_at",
];

const invocationColumns: readonly string[] = [
  "invocation_id", "attachment_id", "client_request_id", "resource_address", "catalogue_revision", "input_digest", "lifecycle_state",
  "result_inline", "result_sha256", "result_media_type", "result_size", "failure_reason", "failure_message", "reconciliation_id", "effect_reason",
  "created_at", "updated_at",
];
const invocationArtifactColumns: readonly string[] = [
  "invocation_id", "attachment_id", "client_request_id", "resource_address", "catalogue_revision", "input_digest", "lifecycle_state",
  "result_inline", "result_artifact_id", "result_sha256", "result_media_type", "result_size", "failure_reason", "failure_message", "reconciliation_id", "effect_reason",
  "created_at", "updated_at",
];
const invocationCodeColumns: readonly string[] = [
  "invocation_id", "attachment_id", "client_request_id", "resource_address", "catalogue_revision", "input_digest", "parent_invocation_id", "child_ordinal", "lifecycle_state",
  "result_inline", "result_artifact_id", "result_sha256", "result_media_type", "result_size", "failure_reason", "failure_message", "reconciliation_id", "effect_reason",
  "created_at", "updated_at",
];
const invocationApprovalColumns: readonly string[] = [
  "invocation_id", "attachment_id", "client_request_id", "resource_address", "catalogue_revision", "input_digest", "request_inline", "parent_invocation_id", "child_ordinal", "lifecycle_state",
  "continuation_id", "continuation_kind", "continuation_digest", "continuation_prompt", "approval_decision", "result_inline", "result_artifact_id", "result_sha256", "result_media_type", "result_size", "failure_reason", "failure_message", "reconciliation_id", "effect_reason", "created_at", "updated_at",
];
const artifactColumns: readonly string[] = ["artifact_id", "lineage_id", "version", "prior_artifact_id", "lifecycle_state", "label", "sha256", "media_type", "size", "created_at"];
const oauthOperationColumns: readonly string[] = ["operation_id", "connection_id", "operation_kind", "provider", "lifecycle_state", "operation_locator", "grant_locator", "state_sha256", "request_digest", "expires_at", "failure_code", "created_at", "updated_at"];
const oauthOperationColumnsWithSubscription: readonly string[] = [...oauthOperationColumns, "subscription_profile"];
const packageRevisionColumns: readonly string[] = ["package_id", "revision", "manifest_json", "root_sha256", "source_locator", "license", "created_at"];
const packageInstallationColumns: readonly string[] = ["installation_id", "package_id", "revision", "generation", "desired_state", "lifecycle_state", "current_revision", "created_at", "updated_at"];
const packageReceiptColumns: readonly string[] = ["installation_id", "package_id", "package_revision", "installation_generation", "target_id", "contribution_id", "attachment_generation", "status", "before_digest", "after_digest", "rollback_digest", "receipt_digest", "updated_at"];
const packageRevisionFileColumns: readonly string[] = ["package_id", "revision", "path", "bytes", "sha256", "size", "created_at"];
const packageRevisionFileColumnsWithExecutable: readonly string[] = [...packageRevisionFileColumns, "executable"];
const packageRevisionFileColumnsWithContribution: readonly string[] = ["package_id", "revision", "contribution_id", "path", "bytes", "sha256", "size", "executable", "created_at"];
const packageProjectionIntentColumns: readonly string[] = ["installation_id", "package_id", "package_revision", "installation_generation", "target_id", "contribution_id", "ownership_marker", "desired_state", "expected_digest", "inspection_state", "updated_at", "canonical_target_json", "effect_identity", "preimage_digest", "preimage_state", "desired_digest", "rollback_reference", "consumer_generations_json", "rollback_artifact_json"];
const currentTables: readonly TableExpectation[] = [
  { name: "model_connections", columns: [...modelConnectionColumns, "revision"] }, { name: "tool_connections", columns: toolConnectionColumns },
  { name: "tool_catalogue", columns: toolCatalogueAppColumns }, { name: "model_catalogue", columns: modelCatalogueColumns },
  { name: "attachments", columns: attachmentColumns }, { name: "invocations", columns: invocationApprovalColumns },
  { name: "artifacts", columns: artifactColumns }, { name: "oauth_operations", columns: oauthOperationColumns }, { name: "package_revisions", columns: packageRevisionColumns }, { name: "package_installations", columns: packageInstallationColumns }, { name: "package_projection_receipts", columns: packageReceiptColumns }, { name: "package_revision_files", columns: packageRevisionFileColumns }, { name: "package_projection_intents", columns: packageProjectionIntentColumns },
];
const currentTablesWithExecutable: readonly TableExpectation[] = currentTables.map((table) => table.name === "package_revision_files" ? { ...table, columns: packageRevisionFileColumnsWithExecutable } : table);
const currentTablesWithContribution: readonly TableExpectation[] = currentTables.map((table) => table.name === "package_revision_files" ? { ...table, columns: packageRevisionFileColumnsWithContribution } : table);
// ALTER TABLE appends columns after the existing revision column. Keep these
// expectations in physical order so upgrade verification remains fail-closed.
const modelConnectionColumnsAfterRevision: readonly string[] = [...modelConnectionColumns, "revision"];
const modelConnectionColumnsWithKeyAfterRevision: readonly string[] = [...modelConnectionColumnsAfterRevision, "model_key"];
const modelConnectionColumnsWithSubscriptionAfterRevision: readonly string[] = [...modelConnectionColumnsWithKeyAfterRevision, "subscription_profile"];
const modelConnectionColumnsWithWireAfterRevision: readonly string[] = [...modelConnectionColumnsWithSubscriptionAfterRevision, "wire_profile"];
const currentTablesWithModelKey: readonly TableExpectation[] = currentTablesWithContribution.map((table) => table.name === "model_connections" ? { ...table, columns: modelConnectionColumnsWithKeyAfterRevision } : table);
const currentTablesWithModelSubscription: readonly TableExpectation[] = currentTablesWithModelKey.map((table) => table.name === "model_connections" ? { ...table, columns: modelConnectionColumnsWithSubscriptionAfterRevision } : table);
const currentTablesWithModelWire: readonly TableExpectation[] = currentTablesWithModelSubscription.map((table) => table.name === "model_connections" ? { ...table, columns: modelConnectionColumnsWithWireAfterRevision } : table);
const currentTablesWithOAuthSubscription: readonly TableExpectation[] = currentTablesWithModelWire.map((table) => table.name === "oauth_operations" ? { ...table, columns: oauthOperationColumnsWithSubscription } : table);
const packageProjectionIntentColumnsBeforeIntegrity: readonly string[] = ["installation_id", "package_id", "package_revision", "installation_generation", "target_id", "contribution_id", "ownership_marker", "desired_state", "expected_digest", "inspection_state", "updated_at"];
const currentTablesBeforeProjectionIntegrity: readonly TableExpectation[] = currentTables.map((table) => table.name === "package_projection_intents" ? { ...table, columns: packageProjectionIntentColumnsBeforeIntegrity } : table);
const packageProjectionIntentColumnsBeforeRollbackArtifact: readonly string[] = packageProjectionIntentColumns.filter((column) => column !== "rollback_artifact_json");
const currentTablesBeforeRollbackArtifact: readonly TableExpectation[] = currentTables.map((table) => table.name === "package_projection_intents" ? { ...table, columns: packageProjectionIntentColumnsBeforeRollbackArtifact } : table);
const currentTablesBeforePackages: readonly TableExpectation[] = [
  { name: "model_connections", columns: [...modelConnectionColumns, "revision"] }, { name: "tool_connections", columns: toolConnectionColumns },
  { name: "tool_catalogue", columns: toolCatalogueAppColumns }, { name: "model_catalogue", columns: modelCatalogueColumns },
  { name: "attachments", columns: attachmentColumns }, { name: "invocations", columns: invocationApprovalColumns },
  { name: "artifacts", columns: artifactColumns }, { name: "oauth_operations", columns: oauthOperationColumns },
];
const currentTablesBeforeMcpApps: readonly TableExpectation[] = [{ name: "model_connections", columns: [...modelConnectionColumns, "revision"] }, { name: "tool_connections", columns: toolConnectionColumns }, { name: "tool_catalogue", columns: toolCatalogueRecipeColumns }, { name: "model_catalogue", columns: modelCatalogueColumns }, { name: "attachments", columns: attachmentColumns }, { name: "invocations", columns: invocationApprovalColumns }, { name: "artifacts", columns: artifactColumns }, { name: "oauth_operations", columns: oauthOperationColumns }];
const preApprovalTables: readonly TableExpectation[] = [
  { name: "model_connections", columns: [...modelConnectionColumns, "revision"] }, { name: "tool_connections", columns: toolConnectionColumns },
  { name: "tool_catalogue", columns: toolCatalogueRecipeColumns }, { name: "model_catalogue", columns: modelCatalogueColumns },
  { name: "attachments", columns: attachmentColumns }, { name: "invocations", columns: invocationCodeColumns },
  { name: "artifacts", columns: artifactColumns }, { name: "oauth_operations", columns: oauthOperationColumns },
];
/** Schema versions 12–17 predate code-mode invocation lineage. */
const preCodeTables: readonly TableExpectation[] = [
  { name: "model_connections", columns: [...modelConnectionColumns, "revision"] }, { name: "tool_connections", columns: toolConnectionColumns },
  { name: "tool_catalogue", columns: toolCatalogueRecipeColumns }, { name: "model_catalogue", columns: modelCatalogueColumns },
  { name: "attachments", columns: attachmentColumns }, { name: "invocations", columns: invocationArtifactColumns },
  { name: "artifacts", columns: artifactColumns }, { name: "oauth_operations", columns: oauthOperationColumns },
];
const currentIndexes: readonly IndexExpectation[] = [
  { name: "model_connections_endpoint", table: "model_connections", columns: ["endpoint"], unique: true, where: "lifecycle_state <> 'disconnected'" }, { name: "model_connections_plan", table: "model_connections", columns: ["plan_id"], unique: true, where: undefined },
  { name: "model_connections_locator", table: "model_connections", columns: ["credential_locator"], unique: true, where: "credential_locator IS NOT NULL" }, { name: "model_connections_revision", table: "model_connections", columns: ["revision"], unique: true, where: "revision > 0" },
  { name: "tool_connections_source", table: "tool_connections", columns: ["source"], unique: false, where: undefined }, { name: "tool_connections_plan", table: "tool_connections", columns: ["plan_id"], unique: true, where: undefined },
  { name: "tool_connections_locator", table: "tool_connections", columns: ["credential_locator"], unique: true, where: "credential_locator IS NOT NULL" }, { name: "tool_connections_revision", table: "tool_connections", columns: ["revision"], unique: true, where: "revision > 0" },
  { name: "attachments_generation", table: "attachments", columns: ["agent_id", "generation"], unique: true, where: undefined }, { name: "attachments_plan", table: "attachments", columns: ["plan_id"], unique: true, where: undefined }, { name: "attachments_live", table: "attachments", columns: ["agent_id"], unique: true, where: "lifecycle_state <> 'detached'" },
  { name: "invocations_state", table: "invocations", columns: ["lifecycle_state"], unique: false, where: undefined }, { name: "invocations_parent_ordinal", table: "invocations", columns: ["parent_invocation_id", "child_ordinal"], unique: true, where: "parent_invocation_id IS NOT NULL" }, { name: "invocations_continuation", table: "invocations", columns: ["continuation_id"], unique: true, where: "continuation_id IS NOT NULL" }, { name: "artifacts_lineage", table: "artifacts", columns: ["lineage_id", "version"], unique: false, where: undefined },
  { name: "oauth_operations_operation_locator", table: "oauth_operations", columns: ["operation_locator"], unique: true, where: "operation_locator IS NOT NULL" }, { name: "oauth_operations_grant_locator", table: "oauth_operations", columns: ["grant_locator"], unique: true, where: "grant_locator IS NOT NULL" },
  { name: "oauth_operations_live_connection", table: "oauth_operations", columns: ["connection_id", "operation_kind"], unique: true, where: "connection_id IS NOT NULL AND lifecycle_state IN ('staging', 'pending_callback', 'dispatching')" },
];
const refreshIndexes: readonly IndexExpectation[] = currentIndexes.map((index) => index.name === "oauth_operations_grant_locator" ? { ...index, unique: false } : index);

const SCHEMA_EXPECTATIONS: readonly SchemaExpectation[] = [
  { version: 1, tables: [], indexes: [] },
  {
    version: 2,
    tables: [{ name: "model_connections", columns: modelConnectionColumns }],
    indexes: [
      { name: "model_connections_endpoint", table: "model_connections", columns: ["provider", "endpoint"], unique: true, where: undefined },
      { name: "model_connections_plan", table: "model_connections", columns: ["plan_id"], unique: true, where: undefined },
    ],
  },
  {
    version: 3,
    tables: [{ name: "model_connections", columns: [...modelConnectionColumns, "revision"] }],
    indexes: [
      { name: "model_connections_endpoint", table: "model_connections", columns: ["endpoint"], unique: true, where: undefined },
      { name: "model_connections_plan", table: "model_connections", columns: ["plan_id"], unique: true, where: undefined },
      { name: "model_connections_locator", table: "model_connections", columns: ["credential_locator"], unique: true, where: "credential_locator IS NOT NULL" },
      { name: "model_connections_revision", table: "model_connections", columns: ["revision"], unique: true, where: "revision > 0" },
    ],
  },
  {
    version: 4,
    tables: [
      { name: "model_connections", columns: [...modelConnectionColumns, "revision"] },
      { name: "tool_connections", columns: toolConnectionColumns },
      { name: "tool_catalogue", columns: toolCatalogueColumns },
    ],
    indexes: [
      { name: "model_connections_endpoint", table: "model_connections", columns: ["endpoint"], unique: true, where: undefined },
      { name: "model_connections_plan", table: "model_connections", columns: ["plan_id"], unique: true, where: undefined },
      { name: "model_connections_locator", table: "model_connections", columns: ["credential_locator"], unique: true, where: "credential_locator IS NOT NULL" },
      { name: "model_connections_revision", table: "model_connections", columns: ["revision"], unique: true, where: "revision > 0" },
      { name: "tool_connections_source", table: "tool_connections", columns: ["source"], unique: true, where: undefined },
      { name: "tool_connections_plan", table: "tool_connections", columns: ["plan_id"], unique: true, where: undefined },
      { name: "tool_connections_locator", table: "tool_connections", columns: ["credential_locator"], unique: true, where: "credential_locator IS NOT NULL" },
      { name: "tool_connections_revision", table: "tool_connections", columns: ["revision"], unique: true, where: "revision > 0" },
    ],
  },
  {
    version: 5,
    tables: [
      { name: "model_connections", columns: [...modelConnectionColumns, "revision"] },
      { name: "tool_connections", columns: toolConnectionColumns },
      { name: "tool_catalogue", columns: toolCatalogueColumns },
      { name: "model_catalogue", columns: modelCatalogueColumns },
    ],
    indexes: [
      { name: "model_connections_endpoint", table: "model_connections", columns: ["endpoint"], unique: true, where: undefined },
      { name: "model_connections_plan", table: "model_connections", columns: ["plan_id"], unique: true, where: undefined },
      { name: "model_connections_locator", table: "model_connections", columns: ["credential_locator"], unique: true, where: "credential_locator IS NOT NULL" },
      { name: "model_connections_revision", table: "model_connections", columns: ["revision"], unique: true, where: "revision > 0" },
      { name: "tool_connections_source", table: "tool_connections", columns: ["source"], unique: true, where: undefined },
      { name: "tool_connections_plan", table: "tool_connections", columns: ["plan_id"], unique: true, where: undefined },
      { name: "tool_connections_locator", table: "tool_connections", columns: ["credential_locator"], unique: true, where: "credential_locator IS NOT NULL" },
      { name: "tool_connections_revision", table: "tool_connections", columns: ["revision"], unique: true, where: "revision > 0" },
    ],
  },
  {
    version: 6,
    tables: [
      { name: "model_connections", columns: [...modelConnectionColumns, "revision"] },
      { name: "tool_connections", columns: toolConnectionColumns },
      { name: "tool_catalogue", columns: toolCatalogueColumns },
      { name: "model_catalogue", columns: modelCatalogueColumns },
      { name: "attachments", columns: attachmentColumns },
    ],
    indexes: [
      { name: "model_connections_endpoint", table: "model_connections", columns: ["endpoint"], unique: true, where: undefined },
      { name: "model_connections_plan", table: "model_connections", columns: ["plan_id"], unique: true, where: undefined },
      { name: "model_connections_locator", table: "model_connections", columns: ["credential_locator"], unique: true, where: "credential_locator IS NOT NULL" },
      { name: "model_connections_revision", table: "model_connections", columns: ["revision"], unique: true, where: "revision > 0" },
      { name: "tool_connections_source", table: "tool_connections", columns: ["source"], unique: true, where: undefined },
      { name: "tool_connections_plan", table: "tool_connections", columns: ["plan_id"], unique: true, where: undefined },
      { name: "tool_connections_locator", table: "tool_connections", columns: ["credential_locator"], unique: true, where: "credential_locator IS NOT NULL" },
      { name: "tool_connections_revision", table: "tool_connections", columns: ["revision"], unique: true, where: "revision > 0" },
      { name: "attachments_generation", table: "attachments", columns: ["agent_id", "generation"], unique: true, where: undefined },
      { name: "attachments_plan", table: "attachments", columns: ["plan_id"], unique: true, where: undefined },
      { name: "attachments_live", table: "attachments", columns: ["agent_id"], unique: true, where: "lifecycle_state <> 'detached'" },
    ],
  },
  {
    version: 7,
    tables: [
      { name: "model_connections", columns: [...modelConnectionColumns, "revision"] },
      { name: "tool_connections", columns: toolConnectionColumns },
      { name: "tool_catalogue", columns: toolCatalogueColumns },
      { name: "model_catalogue", columns: modelCatalogueColumns },
      { name: "attachments", columns: attachmentColumns },
    ],
    indexes: [
      { name: "model_connections_endpoint", table: "model_connections", columns: ["endpoint"], unique: true, where: "lifecycle_state <> 'disconnected'" },
      { name: "model_connections_plan", table: "model_connections", columns: ["plan_id"], unique: true, where: undefined },
      { name: "model_connections_locator", table: "model_connections", columns: ["credential_locator"], unique: true, where: "credential_locator IS NOT NULL" },
      { name: "model_connections_revision", table: "model_connections", columns: ["revision"], unique: true, where: "revision > 0" },
      { name: "tool_connections_source", table: "tool_connections", columns: ["source"], unique: true, where: "lifecycle_state <> 'disconnected'" },
      { name: "tool_connections_plan", table: "tool_connections", columns: ["plan_id"], unique: true, where: undefined },
      { name: "tool_connections_locator", table: "tool_connections", columns: ["credential_locator"], unique: true, where: "credential_locator IS NOT NULL" },
      { name: "tool_connections_revision", table: "tool_connections", columns: ["revision"], unique: true, where: "revision > 0" },
      { name: "attachments_generation", table: "attachments", columns: ["agent_id", "generation"], unique: true, where: undefined },
      { name: "attachments_plan", table: "attachments", columns: ["plan_id"], unique: true, where: undefined },
      { name: "attachments_live", table: "attachments", columns: ["agent_id"], unique: true, where: "lifecycle_state <> 'detached'" },
    ],
  },
  {
    version: 8,
    tables: [
      { name: "model_connections", columns: [...modelConnectionColumns, "revision"] },
      { name: "tool_connections", columns: toolConnectionColumns },
      { name: "tool_catalogue", columns: toolCatalogueColumns },
      { name: "model_catalogue", columns: modelCatalogueColumns },
      { name: "attachments", columns: attachmentColumns },
      { name: "invocations", columns: invocationColumns },
    ],
    indexes: [
      { name: "model_connections_endpoint", table: "model_connections", columns: ["endpoint"], unique: true, where: "lifecycle_state <> 'disconnected'" },
      { name: "model_connections_plan", table: "model_connections", columns: ["plan_id"], unique: true, where: undefined },
      { name: "model_connections_locator", table: "model_connections", columns: ["credential_locator"], unique: true, where: "credential_locator IS NOT NULL" },
      { name: "model_connections_revision", table: "model_connections", columns: ["revision"], unique: true, where: "revision > 0" },
      { name: "tool_connections_source", table: "tool_connections", columns: ["source"], unique: true, where: "lifecycle_state <> 'disconnected'" },
      { name: "tool_connections_plan", table: "tool_connections", columns: ["plan_id"], unique: true, where: undefined },
      { name: "tool_connections_locator", table: "tool_connections", columns: ["credential_locator"], unique: true, where: "credential_locator IS NOT NULL" },
      { name: "tool_connections_revision", table: "tool_connections", columns: ["revision"], unique: true, where: "revision > 0" },
      { name: "attachments_generation", table: "attachments", columns: ["agent_id", "generation"], unique: true, where: undefined },
      { name: "attachments_plan", table: "attachments", columns: ["plan_id"], unique: true, where: undefined },
      { name: "attachments_live", table: "attachments", columns: ["agent_id"], unique: true, where: "lifecycle_state <> 'detached'" },
      { name: "invocations_state", table: "invocations", columns: ["lifecycle_state"], unique: false, where: undefined },
    ],
  },
  {
    version: 9,
    tables: [
      { name: "model_connections", columns: [...modelConnectionColumns, "revision"] },
      { name: "tool_connections", columns: toolConnectionColumns },
      { name: "tool_catalogue", columns: toolCatalogueRecipeColumns },
      { name: "model_catalogue", columns: modelCatalogueColumns },
      { name: "attachments", columns: attachmentColumns },
      { name: "invocations", columns: invocationColumns },
    ],
    indexes: [
      { name: "model_connections_endpoint", table: "model_connections", columns: ["endpoint"], unique: true, where: "lifecycle_state <> 'disconnected'" },
      { name: "model_connections_plan", table: "model_connections", columns: ["plan_id"], unique: true, where: undefined },
      { name: "model_connections_locator", table: "model_connections", columns: ["credential_locator"], unique: true, where: "credential_locator IS NOT NULL" },
      { name: "model_connections_revision", table: "model_connections", columns: ["revision"], unique: true, where: "revision > 0" },
      { name: "tool_connections_source", table: "tool_connections", columns: ["source"], unique: true, where: "lifecycle_state <> 'disconnected'" },
      { name: "tool_connections_plan", table: "tool_connections", columns: ["plan_id"], unique: true, where: undefined },
      { name: "tool_connections_locator", table: "tool_connections", columns: ["credential_locator"], unique: true, where: "credential_locator IS NOT NULL" },
      { name: "tool_connections_revision", table: "tool_connections", columns: ["revision"], unique: true, where: "revision > 0" },
      { name: "attachments_generation", table: "attachments", columns: ["agent_id", "generation"], unique: true, where: undefined },
      { name: "attachments_plan", table: "attachments", columns: ["plan_id"], unique: true, where: undefined },
      { name: "attachments_live", table: "attachments", columns: ["agent_id"], unique: true, where: "lifecycle_state <> 'detached'" },
      { name: "invocations_state", table: "invocations", columns: ["lifecycle_state"], unique: false, where: undefined },
    ],
  },
  {
    version: 10,
    tables: [
      { name: "model_connections", columns: [...modelConnectionColumns, "revision"] },
      { name: "tool_connections", columns: toolConnectionColumns },
      { name: "tool_catalogue", columns: toolCatalogueRecipeColumns },
      { name: "model_catalogue", columns: modelCatalogueColumns },
      { name: "attachments", columns: attachmentColumns },
      { name: "invocations", columns: invocationArtifactColumns },
      { name: "artifacts", columns: artifactColumns },
    ],
    indexes: [
      { name: "model_connections_endpoint", table: "model_connections", columns: ["endpoint"], unique: true, where: "lifecycle_state <> 'disconnected'" },
      { name: "model_connections_plan", table: "model_connections", columns: ["plan_id"], unique: true, where: undefined },
      { name: "model_connections_locator", table: "model_connections", columns: ["credential_locator"], unique: true, where: "credential_locator IS NOT NULL" },
      { name: "model_connections_revision", table: "model_connections", columns: ["revision"], unique: true, where: "revision > 0" },
      { name: "tool_connections_source", table: "tool_connections", columns: ["source"], unique: true, where: "lifecycle_state <> 'disconnected'" },
      { name: "tool_connections_plan", table: "tool_connections", columns: ["plan_id"], unique: true, where: undefined },
      { name: "tool_connections_locator", table: "tool_connections", columns: ["credential_locator"], unique: true, where: "credential_locator IS NOT NULL" },
      { name: "tool_connections_revision", table: "tool_connections", columns: ["revision"], unique: true, where: "revision > 0" },
      { name: "attachments_generation", table: "attachments", columns: ["agent_id", "generation"], unique: true, where: undefined },
      { name: "attachments_plan", table: "attachments", columns: ["plan_id"], unique: true, where: undefined },
      { name: "attachments_live", table: "attachments", columns: ["agent_id"], unique: true, where: "lifecycle_state <> 'detached'" },
      { name: "invocations_state", table: "invocations", columns: ["lifecycle_state"], unique: false, where: undefined },
      { name: "artifacts_lineage", table: "artifacts", columns: ["lineage_id", "version"], unique: false, where: undefined },
    ],
  },
  {
    version: 11,
    tables: [
      { name: "model_connections", columns: [...modelConnectionColumns, "revision"] },
      { name: "tool_connections", columns: toolConnectionColumns },
      { name: "tool_catalogue", columns: toolCatalogueRecipeColumns },
      { name: "model_catalogue", columns: modelCatalogueColumns },
      { name: "attachments", columns: attachmentColumns },
      { name: "invocations", columns: invocationArtifactColumns },
      { name: "artifacts", columns: artifactColumns },
    ],
    indexes: [
      { name: "model_connections_endpoint", table: "model_connections", columns: ["endpoint"], unique: true, where: "lifecycle_state <> 'disconnected'" },
      { name: "model_connections_plan", table: "model_connections", columns: ["plan_id"], unique: true, where: undefined },
      { name: "model_connections_locator", table: "model_connections", columns: ["credential_locator"], unique: true, where: "credential_locator IS NOT NULL" },
      { name: "model_connections_revision", table: "model_connections", columns: ["revision"], unique: true, where: "revision > 0" },
      { name: "tool_connections_source", table: "tool_connections", columns: ["source"], unique: false, where: undefined },
      { name: "tool_connections_plan", table: "tool_connections", columns: ["plan_id"], unique: true, where: undefined },
      { name: "tool_connections_locator", table: "tool_connections", columns: ["credential_locator"], unique: true, where: "credential_locator IS NOT NULL" },
      { name: "tool_connections_revision", table: "tool_connections", columns: ["revision"], unique: true, where: "revision > 0" },
      { name: "attachments_generation", table: "attachments", columns: ["agent_id", "generation"], unique: true, where: undefined },
      { name: "attachments_plan", table: "attachments", columns: ["plan_id"], unique: true, where: undefined },
      { name: "attachments_live", table: "attachments", columns: ["agent_id"], unique: true, where: "lifecycle_state <> 'detached'" },
      { name: "invocations_state", table: "invocations", columns: ["lifecycle_state"], unique: false, where: undefined },
      { name: "artifacts_lineage", table: "artifacts", columns: ["lineage_id", "version"], unique: false, where: undefined },
    ],
  },
  { version: 12, tables: preCodeTables, indexes: currentIndexes.filter((index) => !["invocations_parent_ordinal", "invocations_continuation"].includes(index.name)) },
  { version: 13, tables: preCodeTables, indexes: [...currentIndexes.filter((index) => !["invocations_parent_ordinal", "invocations_continuation"].includes(index.name)), { name: "oauth_operations_state", table: "oauth_operations", columns: ["state_sha256"], unique: true, where: "state_sha256 IS NOT NULL" }] },
  { version: 14, tables: preCodeTables, indexes: [...currentIndexes.filter((index) => !["invocations_parent_ordinal", "invocations_continuation"].includes(index.name)), { name: "oauth_operations_state", table: "oauth_operations", columns: ["state_sha256"], unique: true, where: "state_sha256 IS NOT NULL" }] },
  { version: 15, tables: preCodeTables, indexes: [...currentIndexes.filter((index) => !["invocations_parent_ordinal", "invocations_continuation"].includes(index.name)), { name: "oauth_operations_state", table: "oauth_operations", columns: ["state_sha256"], unique: true, where: "state_sha256 IS NOT NULL" }] },
  { version: 16, tables: preCodeTables, indexes: [...refreshIndexes.filter((index) => !["invocations_parent_ordinal", "invocations_continuation"].includes(index.name)), { name: "oauth_operations_state", table: "oauth_operations", columns: ["state_sha256"], unique: true, where: "state_sha256 IS NOT NULL" }] },
  { version: 17, tables: preCodeTables, indexes: [...refreshIndexes.filter((index) => !["invocations_parent_ordinal", "invocations_continuation"].includes(index.name)), { name: "oauth_operations_state", table: "oauth_operations", columns: ["state_sha256"], unique: true, where: "state_sha256 IS NOT NULL" }] },
  { version: 18, tables: preApprovalTables, indexes: [...refreshIndexes.filter((index) => index.name !== "invocations_continuation"), { name: "oauth_operations_state", table: "oauth_operations", columns: ["state_sha256"], unique: true, where: "state_sha256 IS NOT NULL" }] },
  { version: 19, tables: currentTablesBeforeMcpApps, indexes: [...refreshIndexes, { name: "oauth_operations_state", table: "oauth_operations", columns: ["state_sha256"], unique: true, where: "state_sha256 IS NOT NULL" }] },
  { version: 20, tables: currentTablesBeforePackages, indexes: [...refreshIndexes, { name: "oauth_operations_state", table: "oauth_operations", columns: ["state_sha256"], unique: true, where: "state_sha256 IS NOT NULL" }] },
  { version: 21, tables: currentTables.filter((table) => !["package_revision_files", "package_projection_intents"].includes(table.name)), indexes: [...refreshIndexes, { name: "oauth_operations_state", table: "oauth_operations", columns: ["state_sha256"], unique: true, where: "state_sha256 IS NOT NULL" }, { name: "package_installations_state", table: "package_installations", columns: ["lifecycle_state"], unique: false, where: undefined }, { name: "package_receipts_installation", table: "package_projection_receipts", columns: ["installation_id"], unique: false, where: undefined }] },
  { version: 22, tables: currentTablesBeforeProjectionIntegrity, indexes: [...refreshIndexes, { name: "oauth_operations_state", table: "oauth_operations", columns: ["state_sha256"], unique: true, where: "state_sha256 IS NOT NULL" }, { name: "package_installations_state", table: "package_installations", columns: ["lifecycle_state"], unique: false, where: undefined }, { name: "package_receipts_installation", table: "package_projection_receipts", columns: ["installation_id"], unique: false, where: undefined }, { name: "package_revision_files_revision", table: "package_revision_files", columns: ["package_id", "revision"], unique: false, where: undefined }, { name: "package_projection_intents_installation", table: "package_projection_intents", columns: ["installation_id"], unique: false, where: undefined }] },
  { version: 23, tables: currentTablesBeforeRollbackArtifact, indexes: [...refreshIndexes, { name: "oauth_operations_state", table: "oauth_operations", columns: ["state_sha256"], unique: true, where: "state_sha256 IS NOT NULL" }, { name: "package_installations_state", table: "package_installations", columns: ["lifecycle_state"], unique: false, where: undefined }, { name: "package_receipts_installation", table: "package_projection_receipts", columns: ["installation_id"], unique: false, where: undefined }, { name: "package_revision_files_revision", table: "package_revision_files", columns: ["package_id", "revision"], unique: false, where: undefined }, { name: "package_projection_intents_installation", table: "package_projection_intents", columns: ["installation_id"], unique: false, where: undefined }] },
  { version: 24, tables: currentTables, indexes: [...refreshIndexes, { name: "oauth_operations_state", table: "oauth_operations", columns: ["state_sha256"], unique: true, where: "state_sha256 IS NOT NULL" }, { name: "package_installations_state", table: "package_installations", columns: ["lifecycle_state"], unique: false, where: undefined }, { name: "package_receipts_installation", table: "package_projection_receipts", columns: ["installation_id"], unique: false, where: undefined }, { name: "package_revision_files_revision", table: "package_revision_files", columns: ["package_id", "revision"], unique: false, where: undefined }, { name: "package_projection_intents_installation", table: "package_projection_intents", columns: ["installation_id"], unique: false, where: undefined }] },
  { version: 25, tables: currentTablesWithExecutable, indexes: [...refreshIndexes, { name: "oauth_operations_state", table: "oauth_operations", columns: ["state_sha256"], unique: true, where: "state_sha256 IS NOT NULL" }, { name: "package_installations_state", table: "package_installations", columns: ["lifecycle_state"], unique: false, where: undefined }, { name: "package_receipts_installation", table: "package_projection_receipts", columns: ["installation_id"], unique: false, where: undefined }, { name: "package_revision_files_revision", table: "package_revision_files", columns: ["package_id", "revision"], unique: false, where: undefined }, { name: "package_projection_intents_installation", table: "package_projection_intents", columns: ["installation_id"], unique: false, where: undefined }] },
  { version: 26, tables: currentTablesWithContribution, indexes: [...refreshIndexes, { name: "oauth_operations_state", table: "oauth_operations", columns: ["state_sha256"], unique: true, where: "state_sha256 IS NOT NULL" }, { name: "package_installations_state", table: "package_installations", columns: ["lifecycle_state"], unique: false, where: undefined }, { name: "package_receipts_installation", table: "package_projection_receipts", columns: ["installation_id"], unique: false, where: undefined }, { name: "package_revision_files_revision", table: "package_revision_files", columns: ["package_id", "revision"], unique: false, where: undefined }, { name: "package_projection_intents_installation", table: "package_projection_intents", columns: ["installation_id"], unique: false, where: undefined }] },
  { version: 27, tables: currentTablesWithContribution, indexes: [...refreshIndexes, { name: "oauth_operations_state", table: "oauth_operations", columns: ["state_sha256"], unique: true, where: "state_sha256 IS NOT NULL" }, { name: "package_installations_state", table: "package_installations", columns: ["lifecycle_state"], unique: false, where: undefined }, { name: "package_receipts_installation", table: "package_projection_receipts", columns: ["installation_id"], unique: false, where: undefined }, { name: "package_revision_files_revision", table: "package_revision_files", columns: ["package_id", "revision"], unique: false, where: undefined }, { name: "package_projection_intents_installation", table: "package_projection_intents", columns: ["installation_id"], unique: false, where: undefined }] },
  { version: 28, tables: currentTablesWithModelKey, indexes: [...refreshIndexes, { name: "oauth_operations_state", table: "oauth_operations", columns: ["state_sha256"], unique: true, where: "state_sha256 IS NOT NULL" }, { name: "package_installations_state", table: "package_installations", columns: ["lifecycle_state"], unique: false, where: undefined }, { name: "package_receipts_installation", table: "package_projection_receipts", columns: ["installation_id"], unique: false, where: undefined }, { name: "package_revision_files_revision", table: "package_revision_files", columns: ["package_id", "revision"], unique: false, where: undefined }, { name: "package_projection_intents_installation", table: "package_projection_intents", columns: ["installation_id"], unique: false, where: undefined }] },
  { version: 29, tables: currentTablesWithModelSubscription, indexes: [...refreshIndexes, { name: "oauth_operations_state", table: "oauth_operations", columns: ["state_sha256"], unique: true, where: "state_sha256 IS NOT NULL" }, { name: "package_installations_state", table: "package_installations", columns: ["lifecycle_state"], unique: false, where: undefined }, { name: "package_receipts_installation", table: "package_projection_receipts", columns: ["installation_id"], unique: false, where: undefined }, { name: "package_revision_files_revision", table: "package_revision_files", columns: ["package_id", "revision"], unique: false, where: undefined }, { name: "package_projection_intents_installation", table: "package_projection_intents", columns: ["installation_id"], unique: false, where: undefined }] },
  { version: 30, tables: currentTablesWithModelWire, indexes: [...refreshIndexes, { name: "oauth_operations_state", table: "oauth_operations", columns: ["state_sha256"], unique: true, where: "state_sha256 IS NOT NULL" }, { name: "package_installations_state", table: "package_installations", columns: ["lifecycle_state"], unique: false, where: undefined }, { name: "package_receipts_installation", table: "package_projection_receipts", columns: ["installation_id"], unique: false, where: undefined }, { name: "package_revision_files_revision", table: "package_revision_files", columns: ["package_id", "revision"], unique: false, where: undefined }, { name: "package_projection_intents_installation", table: "package_projection_intents", columns: ["installation_id"], unique: false, where: undefined }] },
  { version: 31, tables: currentTablesWithOAuthSubscription, indexes: [...refreshIndexes, { name: "oauth_operations_state", table: "oauth_operations", columns: ["state_sha256"], unique: true, where: "state_sha256 IS NOT NULL" }, { name: "package_installations_state", table: "package_installations", columns: ["lifecycle_state"], unique: false, where: undefined }, { name: "package_receipts_installation", table: "package_projection_receipts", columns: ["installation_id"], unique: false, where: undefined }, { name: "package_revision_files_revision", table: "package_revision_files", columns: ["package_id", "revision"], unique: false, where: undefined }, { name: "package_projection_intents_installation", table: "package_projection_intents", columns: ["installation_id"], unique: false, where: undefined }] },
];
export const verifyOwnerSchema = (db: DatabaseSync, version: number): void => {
  const expectation = SCHEMA_EXPECTATIONS.find((candidate) => candidate.version === version);
  if (expectation === undefined) throw new Error(`connectd has no schema expectation for version ${version}`);
  for (const table of expectation.tables) {
    // SAFETY: this query selects one named sqlite_master column for the table identity being verified.
    const definition = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table.name) as { sql?: string } | undefined;
    if (definition?.sql == null) throw new Error(`connectd database declares schema version ${version} but has no ${table.name} table`);
    if (!/\)\s*STRICT\s*$/i.test(String(definition.sql).trim())) throw new Error(`connectd database table ${table.name} is not STRICT`);
    // SAFETY: PRAGMA table_info returns rows with the named `name` field for this table.
    const columns = (db.prepare(`PRAGMA table_info(${table.name})`).all() as Array<{ name: string }>).map((column) => String(column.name));
    if (columns.join(",") !== table.columns.join(",")) throw new Error(`connectd database table ${table.name} has columns ${columns.join(",") || "none"}, expected ${table.columns.join(",")}`);
  }
  for (const index of expectation.indexes) {
    // SAFETY: this query selects the named index metadata row, which is checked immediately below.
    const found = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(index.name) as { name?: string; sql?: string } | undefined;
    if (found?.name == null) throw new Error(`connectd database declares schema version ${version} but is missing index ${index.name}`);
    // A name proves nothing. An index that is not unique, or that covers other
    // columns, would let the writes this schema depends on succeed twice.
    // SAFETY: PRAGMA index_list returns the documented name/unique fields for indexes on this table.
    const listed = (db.prepare(`PRAGMA index_list(${index.table})`).all() as Array<{ name: string; unique: number }>).find((entry) => String(entry.name) === index.name);
    // SAFETY: PRAGMA index_info returns the documented name field for this verified index.
    const columns = (db.prepare(`PRAGMA index_info(${index.name})`).all() as Array<{ name: string }>).map((column) => String(column.name));
    if (listed === undefined || (Number(listed.unique) === 1) !== index.unique) throw new Error(`connectd database index ${index.name} is not ${index.unique ? "unique" : "non-unique"}`);
    // The condition is read from the index itself rather than from a flag that
    // says only whether there is one. A wrong condition is still a partial
    // index, and it changes which writes SQLite refuses.
    const statement = String(found.sql ?? "").replace(/\s+/g, " ").trim();
    const marker = statement.indexOf(" WHERE ");
    const applies = marker === -1 ? undefined : statement.slice(marker + " WHERE ".length);
    if (applies !== index.where) throw new Error(`connectd database index ${index.name} applies where ${applies ?? "there is no condition"}, expected ${index.where ?? "no condition"}`);
    if (columns.join(",") !== index.columns.join(",")) throw new Error(`connectd database index ${index.name} covers ${columns.join(",") || "nothing"}, expected ${index.columns.join(",")}`);
  }
  // A trigger or a view can turn any statement below into a different one. The
  // schema this build reasons about has neither, so anything of the sort means
  // the file was written by another hand.
  // SAFETY: this query selects only the named sqlite_master `name` column.
  const programmable = (db.prepare("SELECT name FROM sqlite_master WHERE type IN ('trigger', 'view') ORDER BY name").all() as Array<{ name: string }>).map((entry) => String(entry.name));
  if (programmable.length !== 0) throw new Error(`connectd database carries triggers or views it did not create: ${programmable.join(", ")}`);
  const expectedIndexes = new Set(expectation.indexes.map((index) => index.name));
  // SAFETY: this query selects only the named sqlite_master `name` column.
  const extra = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name").all() as Array<{ name: string }>)
    .map((entry) => String(entry.name))
    .filter((name) => !name.startsWith("sqlite_autoindex_") && !expectedIndexes.has(name));
  if (extra.length !== 0) throw new Error(`connectd database carries indexes outside its schema: ${extra.join(", ")}`);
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
