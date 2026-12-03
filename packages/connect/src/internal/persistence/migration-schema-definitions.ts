import { initialInvocationsTable, invocationsWithApprovalTable as approvalTable, invocationsWithCancellationTable as cancellationTable, invocationsWithConductorChildrenTable as conductorChildrenTable, invocationsWithModelRouteRequestCapacityTable as modelRouteInvocationRequestCapacityTable, invocationsWithModelRouteTable as modelRouteInvocationTable, invocationsWithModelRouteV35Table as modelRouteInvocationV35Table, invocationsWithToolkitPolicyTable as toolkitPolicyTable } from "./invocation-migration-tables.js";

export const maximumSafeInteger = "9007199254740991";
export const invocationsTable = initialInvocationsTable(maximumSafeInteger);
export const invocationsWithConductorChildrenTable = conductorChildrenTable(maximumSafeInteger);
export const invocationsWithApprovalTable = approvalTable(maximumSafeInteger);
export const invocationsWithToolkitPolicyTable = toolkitPolicyTable(maximumSafeInteger);
export const invocationsWithModelRouteTable = modelRouteInvocationTable(maximumSafeInteger);
export const invocationsWithModelRouteRequestCapacityTable = modelRouteInvocationRequestCapacityTable(maximumSafeInteger);
export const invocationsWithModelRouteV35Table = modelRouteInvocationV35Table(maximumSafeInteger);
export const invocationsWithCancellationTable = cancellationTable(maximumSafeInteger);
/** Safe model metadata only; credential bytes stay in the OS store. Staging and plan digests make the two-store write recoverable and idempotent. */
export const modelConnectionsTable = `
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

/** Version 3 establishes a global revision, endpoint uniqueness and one credential locator per row. */
export const modelConnectionsRevision: readonly string[] = [
  `ALTER TABLE model_connections ADD COLUMN revision INTEGER NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND ${maximumSafeInteger})`,
  "UPDATE model_connections SET revision = rowid WHERE revision = 0",
  "DROP INDEX model_connections_endpoint",
  "CREATE UNIQUE INDEX model_connections_endpoint ON model_connections (endpoint)",
  "CREATE UNIQUE INDEX model_connections_locator ON model_connections (credential_locator) WHERE credential_locator IS NOT NULL",
  "CREATE UNIQUE INDEX model_connections_revision ON model_connections (revision) WHERE revision > 0",
];

/** Durable tool-source metadata; secret bytes remain in the owner credential store. */
export const toolConnectionsTable = `
CREATE TABLE tool_connections (
  connection_id      TEXT    NOT NULL PRIMARY KEY,
  authority_id       TEXT    NOT NULL CHECK (authority_id = 'local'),
  protocol           TEXT    NOT NULL CHECK (protocol IN ('mcp', 'openapi', 'graphql', 'discovery', 'website', 'custom', 'executable')),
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

/** C2 executable sources bind to the exact Package revision and trust grant. */
export const toolConnectionsTableWithPackageRef = toolConnectionsTable
  .replace("  created_at         TEXT    NOT NULL,", `  package_id         TEXT             CHECK (package_id IS NULL OR length(package_id) BETWEEN 1 AND 128),\n  package_revision   INTEGER          CHECK (package_revision IS NULL OR package_revision BETWEEN 1 AND ${maximumSafeInteger}),\n  trust_grant_digest TEXT             CHECK (trust_grant_digest IS NULL OR length(trust_grant_digest) = 64),\n  created_at         TEXT    NOT NULL,`)
  .replace("  CHECK ((credential_kind = 'none') = (credential_locator IS NULL))", "  CHECK ((credential_kind = 'none') = (credential_locator IS NULL)),\n  CHECK ((package_id IS NULL) = (package_revision IS NULL AND trust_grant_digest IS NULL)),\n  CHECK (package_id IS NULL OR protocol = 'executable')");
/**
 * `tool_catalogue` is what one source said it can do, at one generation of that
 * connection. It is a cache of the source's own answer, so it is replaced whole
 * rather than merged: a tool the source stopped offering must stop being
 * offered here. The rows die with their connection.
 *
 * The input schema is stored because a catalogue of tool names is not usable by
 * an agent; the agent needs the shape of each call.
 */
export const toolCatalogueTable = `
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

/** The bounded, validated canary choices for each published tool generation. */
export const toolCanaryCandidatesTable = `
CREATE TABLE tool_canary_candidates (
  connection_id         TEXT    NOT NULL,
  connection_generation INTEGER NOT NULL CHECK (connection_generation BETWEEN 1 AND ${maximumSafeInteger}),
  operation_key         TEXT    NOT NULL,
  candidate_priority     INTEGER NOT NULL CHECK (candidate_priority BETWEEN 1 AND 3),
  input_json             TEXT    NOT NULL CHECK (length(input_json) BETWEEN 2 AND 65536),
  retry_safe             INTEGER NOT NULL CHECK (retry_safe IN (0, 1)),
  candidate_digest       TEXT    NOT NULL CHECK (length(candidate_digest) = 64),
  PRIMARY KEY (connection_id, connection_generation, operation_key),
  FOREIGN KEY (connection_id, connection_generation, operation_key) REFERENCES tool_catalogue (connection_id, connection_generation, operation_key) ON DELETE CASCADE
) STRICT
`.trim();

/** v47 binds each projected choice to the exact source row that published it. */
export const toolCanaryCandidatesTableWithSourceBinding = toolCanaryCandidatesTable.replace(
  "  candidate_priority     INTEGER NOT NULL CHECK (candidate_priority BETWEEN 1 AND 3),",
  `  source                 TEXT    NOT NULL CHECK (length(source) BETWEEN 1 AND 2048),\n  source_revision       INTEGER NOT NULL CHECK (source_revision BETWEEN 0 AND ${maximumSafeInteger}),\n  candidate_priority     INTEGER NOT NULL CHECK (candidate_priority BETWEEN 1 AND 3),`,
);
/**
 * `model_catalogue` is what one model upstream said it serves, at one generation
 * of that connection. It is the same kind of thing as `tool_catalogue`: a copy
 * of the upstream's own answer, replaced whole, dying with its connection.
 *
 * A model needs no input schema. The shape of a chat call is the protocol, not
 * something each model declares.
 */
export const modelCatalogueTable = `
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
export const attachmentsTable = `
CREATE TABLE attachments (
  attachment_id   TEXT    NOT NULL PRIMARY KEY,
  agent_id        TEXT    NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 64),
  generation      INTEGER NOT NULL CHECK (generation BETWEEN 1 AND ${maximumSafeInteger}),
  lifecycle_state TEXT    NOT NULL CHECK (lifecycle_state IN ('staging', 'attached', 'detaching', 'detached')),
  binary_path     TEXT    NOT NULL CHECK (length(binary_path) BETWEEN 1 AND 1024),
  binary_version  TEXT    NOT NULL CHECK (length(binary_version) BETWEEN 1 AND 128),
  config_path     TEXT    NOT NULL CHECK (length(config_path) BETWEEN 1 AND 1024),
  source_digest   TEXT    NOT NULL CHECK (length(source_digest) = 64),
  managed_digest  TEXT    NOT NULL CHECK (length(managed_digest) = 64),
  restore_digest  TEXT    NOT NULL CHECK (length(restore_digest) = 64),
  restore_bytes   TEXT             CHECK (restore_bytes IS NULL OR length(restore_bytes) <= 1048576),
  model_canary    TEXT    NOT NULL CHECK (model_canary IN ('pending', 'pass', 'fail')),
  tool_canary     TEXT    NOT NULL CHECK (tool_canary IN ('pending', 'pass', 'fail', 'skipped')),
  plan_id         TEXT    NOT NULL CHECK (length(plan_id) BETWEEN 1 AND 128),
  plan_digest     TEXT    NOT NULL CHECK (length(plan_digest) = 64),
  created_at      TEXT    NOT NULL,
  updated_at      TEXT    NOT NULL,
  CHECK (lifecycle_state <> 'attached' OR (model_canary = 'pass' AND tool_canary IN ('pass', 'skipped')))
) STRICT
`.trim();

export const attachmentsModelFirstTable = attachmentsTable.replace("CREATE TABLE attachments (", "CREATE TABLE attachments_v14 ("); // `skipped`: model-first, no tool configured/checked.
export const attachmentsMcpOnlyWithToolkitTable = `CREATE TABLE attachments_v32 (attachment_id TEXT NOT NULL PRIMARY KEY, agent_id TEXT NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 64), generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND ${maximumSafeInteger}), lifecycle_state TEXT NOT NULL CHECK (lifecycle_state IN ('staging', 'attached', 'detached')), binary_path TEXT NOT NULL CHECK (length(binary_path) BETWEEN 1 AND 1024), binary_version TEXT NOT NULL CHECK (length(binary_version) BETWEEN 1 AND 128), config_path TEXT NOT NULL CHECK (length(config_path) BETWEEN 1 AND 1024), source_digest TEXT NOT NULL CHECK (length(source_digest) = 64), managed_digest TEXT NOT NULL CHECK (length(managed_digest) = 64), restore_digest TEXT NOT NULL CHECK (length(restore_digest) = 64), restore_bytes TEXT CHECK (restore_bytes IS NULL OR length(restore_bytes) <= 1048576), model_canary TEXT NOT NULL CHECK (model_canary IN ('pending', 'pass', 'fail', 'skipped')), tool_canary TEXT NOT NULL CHECK (tool_canary IN ('pending', 'pass', 'fail', 'skipped')), plan_id TEXT NOT NULL CHECK (length(plan_id) BETWEEN 1 AND 128), plan_digest TEXT NOT NULL CHECK (length(plan_digest) = 64), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, toolkit_id TEXT NOT NULL CHECK (length(toolkit_id) BETWEEN 1 AND 128), CHECK (lifecycle_state <> 'attached' OR (model_canary IN ('pass', 'skipped') AND tool_canary IN ('pass', 'skipped')))) STRICT`;
/**
 * Immutable artifact metadata is the durable counterpart to bytes in the
 * content-addressed store.  Bytes are never placed in SQLite, while a blob
 * file without one of these rows is not an artifact and is removed on owner
 * reconciliation.  A lineage records create/update/delete history without
 * mutating an already issued version.
 */
export const artifactsTable = `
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
export const oauthOperationsTable = `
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
export const packageRevisionsTable = `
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
export const packageInstallationsTable = `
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

/** C2 trust remains installation-owned while SQLite rejects identity substitution. */
export const packageInstallationsTrustBindingTrigger = `
CREATE TRIGGER package_installations_trust_binding
  BEFORE UPDATE OF trust_document_json, trust_digest, trust_package_revision, trust_root_artifact_id, trust_content_sha256, trust_created_at ON package_installations
  FOR EACH ROW WHEN NEW.trust_digest IS NOT NULL
  BEGIN
    SELECT CASE WHEN NOT EXISTS (
      SELECT 1 FROM package_revisions AS revision
      JOIN artifacts AS artifact ON artifact.artifact_id = revision.root_artifact_id
      WHERE revision.package_id = NEW.package_id
        AND revision.revision = NEW.revision
        AND NEW.trust_package_revision = NEW.revision
        AND NEW.trust_root_artifact_id = revision.root_artifact_id
        AND NEW.trust_content_sha256 = revision.root_sha256
        AND artifact.sha256 = revision.root_sha256
        AND artifact.lifecycle_state = 'available'
    ) THEN RAISE(ABORT, 'Package installation trust identity is invalid') END;
    SELECT CASE WHEN OLD.trust_digest IS NOT NULL AND (
      NEW.trust_document_json <> OLD.trust_document_json
      OR NEW.trust_digest <> OLD.trust_digest
      OR NEW.trust_package_revision <> OLD.trust_package_revision
      OR NEW.trust_root_artifact_id <> OLD.trust_root_artifact_id
      OR NEW.trust_content_sha256 <> OLD.trust_content_sha256
      OR NEW.trust_created_at <> OLD.trust_created_at
    ) THEN RAISE(ABORT, 'Package installation trust is immutable') END;
  END
`.trim();

/**
 * Trust captured before an installation revision is replaced.  It is a
 * short-lived recovery record, not a second installation authority: the row
 * is keyed by the exact update generation and can only refer to the
 * installation's current predecessor revision and immutable artifact.
 */
export const packageInstallationPredecessorTrustTable = `
CREATE TABLE package_installation_predecessor_trust (
  installation_id       TEXT    NOT NULL REFERENCES package_installations (installation_id) ON DELETE CASCADE,
  update_generation     INTEGER NOT NULL CHECK (update_generation BETWEEN 1 AND ${maximumSafeInteger}),
  package_id            TEXT    NOT NULL CHECK (length(package_id) BETWEEN 1 AND 128),
  package_revision      INTEGER NOT NULL CHECK (package_revision BETWEEN 1 AND ${maximumSafeInteger}),
  trust_document_json   TEXT    NOT NULL CHECK (length(trust_document_json) BETWEEN 2 AND 65536),
  trust_digest          TEXT    NOT NULL CHECK (length(trust_digest) = 64),
  trust_root_artifact_id TEXT   NOT NULL REFERENCES artifacts (artifact_id) ON DELETE RESTRICT,
  trust_content_sha256  TEXT    NOT NULL CHECK (length(trust_content_sha256) = 64),
  trust_created_at      TEXT    NOT NULL,
  PRIMARY KEY (installation_id, update_generation)
) STRICT
`.trim();

/** A predecessor may be captured only from the installation's current trust. */
export const packageInstallationPredecessorTrustBindingTrigger = `
CREATE TRIGGER package_installation_predecessor_trust_binding
  BEFORE INSERT ON package_installation_predecessor_trust
  FOR EACH ROW
  BEGIN
    SELECT CASE WHEN NOT EXISTS (
      SELECT 1 FROM package_installations AS installation
      JOIN package_revisions AS revision ON revision.package_id = installation.package_id AND revision.revision = installation.revision
      JOIN artifacts AS artifact ON artifact.artifact_id = revision.root_artifact_id
      WHERE installation.installation_id = NEW.installation_id
        AND NEW.update_generation > installation.generation
        AND installation.package_id = NEW.package_id
        AND installation.revision = NEW.package_revision
        AND (installation.current_revision IS NULL OR installation.current_revision = installation.revision)
        AND installation.trust_document_json = NEW.trust_document_json
        AND installation.trust_digest = NEW.trust_digest
        AND installation.trust_package_revision = NEW.package_revision
        AND installation.trust_root_artifact_id = NEW.trust_root_artifact_id
        AND installation.trust_content_sha256 = NEW.trust_content_sha256
        AND installation.trust_created_at = NEW.trust_created_at
        AND revision.root_artifact_id = NEW.trust_root_artifact_id
        AND revision.root_sha256 = NEW.trust_content_sha256
        AND artifact.sha256 = NEW.trust_content_sha256
        AND artifact.lifecycle_state = 'available'
    ) THEN RAISE(ABORT, 'Package predecessor trust source is invalid') END;
  END
`.trim();

/** A predecessor record is immutable until the owning transition settles. */
export const packageInstallationPredecessorTrustImmutableTrigger = `
CREATE TRIGGER package_installation_predecessor_trust_immutable
  BEFORE UPDATE ON package_installation_predecessor_trust
  BEGIN SELECT RAISE(ABORT, 'Package predecessor trust is immutable'); END
`.trim();

export const packageRevisionsTrustImmutableTrigger = `
CREATE TRIGGER package_revisions_trust_immutable
  BEFORE UPDATE OF root_artifact_id, root_sha256 ON package_revisions
  FOR EACH ROW WHEN EXISTS (
    SELECT 1 FROM package_installations
    WHERE package_id = OLD.package_id AND trust_package_revision = OLD.revision
  )
  BEGIN SELECT RAISE(ABORT, 'Trusted Package revision content is immutable'); END
`.trim();

export const artifactsTrustImmutableTrigger = `
CREATE TRIGGER artifacts_trust_immutable
  BEFORE UPDATE OF sha256 ON artifacts
  FOR EACH ROW WHEN EXISTS (
    SELECT 1 FROM package_installations WHERE trust_root_artifact_id = OLD.artifact_id
  )
  BEGIN SELECT RAISE(ABORT, 'Trusted Package artifact content is immutable'); END
`.trim();

/** Durable content-bound per-target effects. A receipt is never a Package authority. */
export const packageProjectionReceiptsTable = `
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
export const packageRevisionFilesTable = `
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
export const packageProjectionIntentsTable = `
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

/** v71: one record per folder, so a change can take a copy out of one folder and write it to another for the same agent. */
const canonicalTargetKey = "  canonical_target_id   TEXT    NOT NULL CHECK (length(canonical_target_id) = 64),\n  PRIMARY KEY (installation_id, target_id, contribution_id, canonical_target_id)";
export const packageProjectionReceiptsByFolderTable = packageProjectionReceiptsTable
  .replace("CREATE TABLE package_projection_receipts", "CREATE TABLE package_projection_receipts_v71")
  .replace("  PRIMARY KEY (installation_id, target_id, contribution_id)", canonicalTargetKey);
export const packageProjectionIntentsByFolderTable = packageProjectionIntentsTable
  .replace("CREATE TABLE package_projection_intents", "CREATE TABLE package_projection_intents_v71")
  .replace("  PRIMARY KEY (installation_id, target_id, contribution_id)", [
    "  canonical_target_json TEXT    NOT NULL,",
    "  effect_identity       TEXT    NOT NULL,",
    "  preimage_digest       TEXT    NOT NULL,",
    "  preimage_state        TEXT    NOT NULL CHECK (preimage_state IN ('absent', 'present')),",
    "  desired_digest        TEXT    NOT NULL,",
    "  rollback_reference    TEXT    NOT NULL,",
    "  consumer_generations_json TEXT NOT NULL,",
    "  rollback_artifact_json TEXT   NOT NULL,",
    canonicalTargetKey,
  ].join("\n"));

/** Durable receipt and lifecycle state for an agent acquisition owned by Connect.
 * Adapter detection remains ephemeral; this table records only a receipt for
 * an artifact whose source, publisher and ownership Connect can prove. */
export const agentInstallationsTable = `
CREATE TABLE agent_installations (
  installation_id TEXT NOT NULL PRIMARY KEY CHECK (length(installation_id) BETWEEN 1 AND 128),
  agent_id TEXT NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 64),
  generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND ${maximumSafeInteger}),
  lifecycle_state TEXT NOT NULL CHECK (lifecycle_state IN ('staged', 'installed', 'update_pending', 'repair_required', 'uninstall_pending', 'removed', 'failed')),
  source_manifest TEXT NOT NULL CHECK (length(source_manifest) BETWEEN 1 AND 2048),
  publisher TEXT NOT NULL CHECK (length(publisher) BETWEEN 1 AND 256),
  version TEXT NOT NULL CHECK (length(version) BETWEEN 1 AND 128),
  artifact_sha256 TEXT NOT NULL CHECK (length(artifact_sha256) = 64),
  ownership_marker TEXT NOT NULL CHECK (length(ownership_marker) BETWEEN 1 AND 256),
  receipt_json TEXT CHECK (receipt_json IS NULL OR length(receipt_json) BETWEEN 2 AND 65536),
  recovery_state TEXT NOT NULL CHECK (recovery_state IN ('none', 'required', 'in_progress', 'complete')),
  removal_state TEXT NOT NULL CHECK (removal_state IN ('not_requested', 'pending', 'complete')),
  last_error TEXT CHECK (last_error IS NULL OR length(last_error) BETWEEN 1 AND 2048),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (agent_id, generation)
) STRICT
`.trim();

/** Version 10 adds the restrictive artifact reference to a settled call. */
export const invocationsWithArtifactsTable = `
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
export const disconnectedRowsFreeTheirUpstream: readonly string[] = [
  "DROP INDEX model_connections_endpoint",
  "CREATE UNIQUE INDEX model_connections_endpoint ON model_connections (endpoint) WHERE lifecycle_state <> 'disconnected'",
  "DROP INDEX tool_connections_source",
  "CREATE UNIQUE INDEX tool_connections_source ON tool_connections (source) WHERE lifecycle_state <> 'disconnected'",
];

/** The sole C3 policy-profile table: immutable generations, never copied catalogue rows. */
export const toolkitGenerationsTable = `
CREATE TABLE toolkit_generations (
  toolkit_id      TEXT    NOT NULL CHECK (length(toolkit_id) BETWEEN 1 AND 128),
  generation      INTEGER NOT NULL CHECK (generation BETWEEN 1 AND ${maximumSafeInteger}),
  slug            TEXT    NOT NULL CHECK (length(slug) BETWEEN 1 AND 128),
  label           TEXT    NOT NULL CHECK (length(label) BETWEEN 1 AND 128),
  default_action  TEXT    NOT NULL CHECK (default_action IN ('allow', 'require_approval', 'block')),
  rules_json      TEXT    NOT NULL CHECK (length(rules_json) BETWEEN 2 AND 65536),
  lifecycle_state TEXT    NOT NULL CHECK (lifecycle_state IN ('active', 'tombstoned')),
  plan_id         TEXT    NOT NULL CHECK (length(plan_id) BETWEEN 1 AND 128),
  plan_digest     TEXT    NOT NULL CHECK (length(plan_digest) = 64),
  created_at      TEXT    NOT NULL,
  PRIMARY KEY (toolkit_id, generation)
) STRICT
`.trim();

/** Immutable caller-visible model route generations. Target and policy arrays
 * are one canonical, bounded document; physical attempt state belongs to
 * invocations and is intentionally not stored here. */
export const modelRouteGenerationsTable = `
CREATE TABLE model_route_generations (
  route_id              TEXT    NOT NULL CHECK (length(route_id) BETWEEN 1 AND 128),
  generation            INTEGER NOT NULL CHECK (generation BETWEEN 1 AND ${maximumSafeInteger}),
  revision              INTEGER NOT NULL CHECK (revision BETWEEN 1 AND ${maximumSafeInteger}),
  label                 TEXT    NOT NULL CHECK (length(label) BETWEEN 1 AND 128),
  model_id              TEXT    NOT NULL CHECK (length(model_id) BETWEEN 1 AND 256),
  targets_json          TEXT    NOT NULL CHECK (length(targets_json) BETWEEN 2 AND 65536),
  policy_json           TEXT    NOT NULL CHECK (length(policy_json) BETWEEN 2 AND 16384),
  lifecycle_state       TEXT    NOT NULL CHECK (lifecycle_state IN ('active', 'tombstoned')),
  plan_id               TEXT    NOT NULL CHECK (length(plan_id) BETWEEN 1 AND 128),
  plan_digest           TEXT    NOT NULL CHECK (length(plan_digest) = 64),
  created_at            TEXT    NOT NULL,
  PRIMARY KEY (route_id, generation)
) STRICT
`.trim();

/** ChannelDelivery owns only binding, bounded deduplication and provider-safe receipt facts. */
export const channelDeliveriesTable = `
CREATE TABLE channel_deliveries (
  delivery_id            TEXT    NOT NULL PRIMARY KEY CHECK (length(delivery_id) BETWEEN 1 AND 128),
  provider               TEXT    NOT NULL CHECK (provider IN ('imessage', 'telegram', 'whatsapp_business')),
  connection_id          TEXT    NOT NULL CHECK (length(connection_id) BETWEEN 1 AND 128),
  connection_generation  INTEGER NOT NULL CHECK (connection_generation BETWEEN 1 AND ${maximumSafeInteger}),
  account_id             TEXT    NOT NULL CHECK (length(account_id) BETWEEN 1 AND 512),
  conversation_id        TEXT    NOT NULL CHECK (length(conversation_id) BETWEEN 1 AND 512),
  sender_id              TEXT    NOT NULL CHECK (length(sender_id) BETWEEN 1 AND 512),
  agent_id               TEXT    NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 64),
  attachment_generation  INTEGER NOT NULL CHECK (attachment_generation BETWEEN 1 AND ${maximumSafeInteger}),
  toolkit_id             TEXT    NOT NULL CHECK (length(toolkit_id) BETWEEN 1 AND 128),
  ingress_cursor         TEXT             CHECK (ingress_cursor IS NULL OR length(ingress_cursor) BETWEEN 1 AND 2048),
  recent_event_ids_json  TEXT    NOT NULL CHECK (length(recent_event_ids_json) BETWEEN 2 AND 16384),
  receipt_json           TEXT             CHECK (receipt_json IS NULL OR length(receipt_json) BETWEEN 2 AND 16384),
  status                 TEXT    NOT NULL CHECK (status IN ('ready', 'degraded')),
  lifecycle_state        TEXT    NOT NULL CHECK (lifecycle_state IN ('active', 'revoked')),
  created_at             TEXT    NOT NULL,
  updated_at             TEXT    NOT NULL
) STRICT
`.trim();

export const productStateGenerationsTable = `CREATE TABLE product_state_generations (
  authority_id TEXT NOT NULL CHECK (length(authority_id) BETWEEN 1 AND 128),
  generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND ${maximumSafeInteger}),
  state_json TEXT NOT NULL CHECK (length(state_json) BETWEEN 2 AND 262144),
  created_at TEXT NOT NULL,
  PRIMARY KEY (authority_id, generation)
) STRICT`;

/** Exactly one row: 32 random bytes in base64url, written once when the database reaches v62. */
export const connectInstallationTable = `CREATE TABLE connect_installation (
  singleton INTEGER NOT NULL PRIMARY KEY CHECK (singleton = 1),
  installation_identity TEXT NOT NULL CHECK (length(installation_identity) = 43)
) STRICT`;

/** A row means the owner switched that model off. No row means on, so a refreshed list starts on and a switch outlives every refresh. */
export const modelsSwitchedOffTable = `CREATE TABLE models_switched_off (
  connection_id TEXT NOT NULL REFERENCES model_connections (connection_id) ON DELETE CASCADE,
  operation_key TEXT NOT NULL CHECK (length(operation_key) BETWEEN 1 AND 256),
  switched_at   TEXT NOT NULL,
  PRIMARY KEY (connection_id, operation_key)
) STRICT`;

/** Version 65 keeps the latest plan and rate limit reading each model connection's provider sent. */
export const providerLimitReadingsTable = `CREATE TABLE provider_limit_readings (
  connection_id TEXT    NOT NULL PRIMARY KEY REFERENCES model_connections (connection_id) ON DELETE CASCADE,
  generation    INTEGER NOT NULL CHECK (generation BETWEEN 1 AND ${maximumSafeInteger}),
  read_at       TEXT    NOT NULL,
  windows_json  TEXT    NOT NULL CHECK (json_valid(windows_json) AND json_type(windows_json) = 'array' AND length(windows_json) <= 4096)
) STRICT`;

export const attachmentsCredentialDetachingTable = `
CREATE TABLE attachments_v43 (
  attachment_id TEXT NOT NULL PRIMARY KEY,
  agent_id TEXT NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 64),
  generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND ${maximumSafeInteger}),
  lifecycle_state TEXT NOT NULL CHECK (lifecycle_state IN ('staging', 'attached', 'detaching', 'detached')),
  binary_path TEXT NOT NULL CHECK (length(binary_path) BETWEEN 1 AND 1024),
  binary_version TEXT NOT NULL CHECK (length(binary_version) BETWEEN 1 AND 128),
  config_path TEXT NOT NULL CHECK (length(config_path) BETWEEN 1 AND 1024),
  source_digest TEXT NOT NULL CHECK (length(source_digest) = 64),
  managed_digest TEXT NOT NULL CHECK (length(managed_digest) = 64),
  restore_digest TEXT NOT NULL CHECK (length(restore_digest) = 64),
  restore_bytes TEXT CHECK (restore_bytes IS NULL OR length(restore_bytes) <= 1048576),
  model_canary TEXT NOT NULL CHECK (model_canary IN ('pending', 'pass', 'fail', 'skipped')),
  tool_canary TEXT NOT NULL CHECK (tool_canary IN ('pending', 'pass', 'fail', 'skipped')),
  plan_id TEXT NOT NULL CHECK (length(plan_id) BETWEEN 1 AND 128),
  plan_digest TEXT NOT NULL CHECK (length(plan_digest) = 64),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  toolkit_id TEXT NOT NULL CHECK (length(toolkit_id) BETWEEN 1 AND 128),
  verifier_digest TEXT NOT NULL DEFAULT '${"0".repeat(64)}' CHECK (length(verifier_digest) = 64),
  delivery_mode TEXT NOT NULL DEFAULT 'managed_credential_file' CHECK (delivery_mode IN ('auth_command', 'key_helper', 'native_credential_store', 'managed_credential_file')),
  managed_effect_digest TEXT NOT NULL DEFAULT '${"0".repeat(64)}' CHECK (length(managed_effect_digest) = 64),
  credential_binding_digest TEXT NOT NULL DEFAULT '${"0".repeat(64)}' CHECK (length(credential_binding_digest) = 64),
  predecessor_attachment_id TEXT,
  credential_model_key TEXT CHECK (credential_model_key IS NULL OR length(credential_model_key) BETWEEN 1 AND 256),
  credential_tool_key TEXT CHECK (credential_tool_key IS NULL OR credential_tool_key = 'invoke'),
  CHECK (lifecycle_state <> 'attached' OR (model_canary IN ('pass', 'skipped') AND tool_canary IN ('pass', 'skipped')))
) STRICT`.trim();

export const attachmentsWithExternalMcpTable = attachmentsCredentialDetachingTable
  .replace("CREATE TABLE attachments_v43", "CREATE TABLE attachments_v60")
  .replace(
    "delivery_mode IN ('auth_command', 'key_helper', 'native_credential_store', 'managed_credential_file')",
    "delivery_mode IN ('auth_command', 'key_helper', 'native_credential_store', 'managed_credential_file', 'one_time_bearer')",
  );
/** Rebuilds the closed model transport constraint without losing connections or catalogue rows. */
export const modelConnectionsWithGeminiWireProfileTable = `
CREATE TABLE model_connections_v55 (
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
  revision           INTEGER NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND ${maximumSafeInteger}),
  model_key          TEXT             CHECK (model_key IS NULL OR length(model_key) BETWEEN 1 AND 256),
  eligibility_reason TEXT             CHECK (eligibility_reason IS NULL OR length(eligibility_reason) BETWEEN 1 AND 128),
  eligibility_until  TEXT,
  subscription_profile TEXT NOT NULL DEFAULT 'generic_oauth' CHECK (subscription_profile IN ('codex_subscription', 'claude_subscription', 'generic_oauth')),
  wire_profile       TEXT    NOT NULL DEFAULT 'openai_compatible' CHECK (wire_profile IN ('openai_compatible', 'anthropic_api', 'gemini_api')),
  CHECK ((credential_kind = 'none') = (credential_locator IS NULL))
) STRICT`.trim();
