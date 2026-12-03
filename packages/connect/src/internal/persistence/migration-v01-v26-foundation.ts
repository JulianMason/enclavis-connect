/* Schema v1 to v26: model and tool connections, catalogues, attachments, invocations, artifacts, OAuth operations and Package files. */
import type { MigrationStep } from "./migrations.js";
import { maximumSafeInteger, invocationsTable, invocationsWithConductorChildrenTable, invocationsWithApprovalTable, modelConnectionsTable, modelConnectionsRevision, toolConnectionsTable, toolCatalogueTable, modelCatalogueTable, attachmentsTable, attachmentsModelFirstTable, artifactsTable, oauthOperationsTable, packageRevisionsTable, packageInstallationsTable, packageProjectionReceiptsTable, packageRevisionFilesTable, packageProjectionIntentsTable, invocationsWithArtifactsTable, disconnectedRowsFreeTheirUpstream } from "./migration-schema-definitions.js";

export const migrationsV01ToV26: readonly MigrationStep[] = [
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
      invocationsWithConductorChildrenTable,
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
];
