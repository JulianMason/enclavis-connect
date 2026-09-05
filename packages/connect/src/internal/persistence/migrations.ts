import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
/** One local forward-only chain. Every step is one transaction and adds only tables its owner can prove. */
export interface MigrationStep {
  readonly version: number;
  readonly statements: readonly string[];
}
import { maximumSafeInteger, invocationsTable, invocationsWithConductorChildrenTable, invocationsWithApprovalTable, invocationsWithToolkitPolicyTable, invocationsWithModelRouteRequestCapacityTable, invocationsWithModelRouteTable, invocationsWithModelRouteV35Table, modelConnectionsTable, modelConnectionsRevision, toolConnectionsTable, toolConnectionsTableWithPackageRef, toolCatalogueTable, toolCanaryCandidatesTable, toolCanaryCandidatesTableWithSourceBinding, modelCatalogueTable, attachmentsTable, attachmentsModelFirstTable, attachmentsMcpOnlyWithToolkitTable, artifactsTable, oauthOperationsTable, packageRevisionsTable, packageInstallationsTable, packageInstallationsTrustBindingTrigger, packageInstallationPredecessorTrustTable, packageInstallationPredecessorTrustBindingTrigger, packageInstallationPredecessorTrustImmutableTrigger, packageProjectionReceiptsTable, packageRevisionFilesTable, packageProjectionIntentsTable, packageRevisionsTrustImmutableTrigger, artifactsTrustImmutableTrigger, agentInstallationsTable, invocationsWithArtifactsTable, disconnectedRowsFreeTheirUpstream, toolkitGenerationsTable, modelRouteGenerationsTable, channelDeliveriesTable } from "./migration-schema-definitions.js";
import { rebuildCanaryCandidateProjection } from "./tool-connection-store.js";

const attachmentsCredentialDetachingTable = `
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

const productStateGenerationsTable = `CREATE TABLE product_state_generations (
  authority_id TEXT NOT NULL CHECK (length(authority_id) BETWEEN 1 AND 128),
  generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND ${maximumSafeInteger}),
  state_json TEXT NOT NULL CHECK (length(state_json) BETWEEN 2 AND 262144),
  created_at TEXT NOT NULL,
  PRIMARY KEY (authority_id, generation)
) STRICT`;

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
  { version: 27, statements: [agentInstallationsTable, "CREATE UNIQUE INDEX agent_installations_current ON agent_installations (agent_id) WHERE lifecycle_state NOT IN ('removed', 'failed')", "CREATE INDEX agent_installations_state ON agent_installations (lifecycle_state)"] },
  { version: 28, statements: ["DROP INDEX agent_installations_current", "CREATE UNIQUE INDEX agent_installations_current ON agent_installations (agent_id) WHERE lifecycle_state NOT IN ('removed', 'failed', 'update_pending')"] },
  { version: 29, statements: [toolkitGenerationsTable, "CREATE UNIQUE INDEX toolkit_generations_plan ON toolkit_generations (plan_id)", "CREATE INDEX toolkit_generations_current ON toolkit_generations (toolkit_id, generation)"] },
  { version: 30, statements: ["ALTER TABLE attachments ADD COLUMN toolkit_id TEXT NOT NULL DEFAULT 'default' CHECK (length(toolkit_id) BETWEEN 1 AND 128)"] },
  { version: 31, statements: [
    invocationsWithToolkitPolicyTable,
    "INSERT INTO invocations_v31 (invocation_id, attachment_id, client_request_id, resource_address, catalogue_revision, input_digest, request_inline, policy_context, parent_invocation_id, child_ordinal, lifecycle_state, continuation_id, continuation_kind, continuation_digest, continuation_prompt, approval_decision, result_inline, result_artifact_id, result_sha256, result_media_type, result_size, failure_reason, failure_message, reconciliation_id, effect_reason, created_at, updated_at) SELECT invocation_id, attachment_id, client_request_id, resource_address, catalogue_revision, input_digest, request_inline, '{\"schema\":\"InvocationPolicyContextV1\",\"version\":\"no_toolkit\",\"action\":\"require_approval\",\"sourceMinimum\":\"require_approval\",\"policyDigest\":\"dcee38fa2112e5b92d57c611a0ee82ef35de4c19731f1ac2bfc8bd4c605e0f3a\"}', parent_invocation_id, child_ordinal, lifecycle_state, continuation_id, continuation_kind, continuation_digest, continuation_prompt, approval_decision, result_inline, result_artifact_id, result_sha256, result_media_type, result_size, failure_reason, failure_message, reconciliation_id, effect_reason, created_at, updated_at FROM invocations",
    "DROP TABLE invocations", "ALTER TABLE invocations_v31 RENAME TO invocations",
    "CREATE INDEX invocations_state ON invocations (lifecycle_state)",
    "CREATE UNIQUE INDEX invocations_parent_ordinal ON invocations (parent_invocation_id, child_ordinal) WHERE parent_invocation_id IS NOT NULL",
    "CREATE UNIQUE INDEX invocations_continuation ON invocations (continuation_id) WHERE continuation_id IS NOT NULL",
  ] },
  { version: 32, statements: [attachmentsMcpOnlyWithToolkitTable, "INSERT INTO attachments_v32 (attachment_id, agent_id, generation, lifecycle_state, binary_path, binary_version, config_path, source_digest, managed_digest, restore_digest, restore_bytes, model_canary, tool_canary, plan_id, plan_digest, toolkit_id, created_at, updated_at) SELECT attachment_id, agent_id, generation, lifecycle_state, binary_path, binary_version, config_path, source_digest, managed_digest, restore_digest, restore_bytes, model_canary, tool_canary, plan_id, plan_digest, toolkit_id, created_at, updated_at FROM attachments", "DROP TABLE attachments", "ALTER TABLE attachments_v32 RENAME TO attachments", "CREATE UNIQUE INDEX attachments_generation ON attachments (agent_id, generation)", "CREATE UNIQUE INDEX attachments_plan ON attachments (plan_id)", "CREATE UNIQUE INDEX attachments_live ON attachments (agent_id) WHERE lifecycle_state <> 'detached'"] },
  // Owner-selected route; its attachment canary, not a stale catalogue, proves the call.
  { version: 33, statements: ["ALTER TABLE model_connections ADD COLUMN model_key TEXT CHECK (model_key IS NULL OR length(model_key) BETWEEN 1 AND 256)"] },
  {
    // C1 model routes are append-only generations. A tombstone is retained so
    // an old route address cannot be silently resurrected after deletion.
    version: 34,
    statements: [
      modelRouteGenerationsTable,
      "CREATE UNIQUE INDEX model_route_generations_plan ON model_route_generations (plan_id)",
    ],
  },
  {
    // Model admission extends the one invocation ledger; it does not create an
    // attempts table or a mutable scheduler cursor.
    version: 35,
    statements: [
      invocationsWithModelRouteV35Table,
      "INSERT INTO invocations_v35 (invocation_id, attachment_id, client_request_id, resource_address, catalogue_revision, input_digest, route_id, route_generation, selected_connection_id, selected_connection_generation, selected_upstream_model_id, model_attempts_json, request_inline, policy_context, parent_invocation_id, child_ordinal, lifecycle_state, continuation_id, continuation_kind, continuation_digest, continuation_prompt, approval_decision, result_inline, result_artifact_id, result_sha256, result_media_type, result_size, failure_reason, failure_message, reconciliation_id, effect_reason, created_at, updated_at) SELECT invocation_id, attachment_id, client_request_id, resource_address, catalogue_revision, input_digest, NULL, NULL, NULL, NULL, NULL, '[]', request_inline, policy_context, parent_invocation_id, child_ordinal, lifecycle_state, continuation_id, continuation_kind, continuation_digest, continuation_prompt, approval_decision, result_inline, result_artifact_id, result_sha256, result_media_type, result_size, failure_reason, failure_message, reconciliation_id, effect_reason, created_at, updated_at FROM invocations",
      "DROP TABLE invocations", "ALTER TABLE invocations_v35 RENAME TO invocations",
      "CREATE INDEX invocations_state ON invocations (lifecycle_state)",
      "CREATE UNIQUE INDEX invocations_parent_ordinal ON invocations (parent_invocation_id, child_ordinal) WHERE parent_invocation_id IS NOT NULL",
      "CREATE UNIQUE INDEX invocations_continuation ON invocations (continuation_id) WHERE continuation_id IS NOT NULL",
    ],
  },
  {
    // Rebuild the route-aware invocation table to close the temporary
    // model-success-without-result admission loophole.
    version: 36,
    statements: [
      invocationsWithModelRouteTable,
      "UPDATE invocations SET lifecycle_state = 'effect_unknown', model_attempts_json = CASE WHEN json_valid(model_attempts_json) THEN json_set(model_attempts_json, '$[0].status', 'settled', '$[0].terminalClass', 'effect_unknown') ELSE model_attempts_json END, reconciliation_id = invocation_id, effect_reason = 'process_crash' WHERE lifecycle_state = 'succeeded' AND (result_sha256 IS NULL OR result_media_type IS NULL OR result_size IS NULL)",
      "INSERT INTO invocations_v36 SELECT * FROM invocations",
      "DROP TABLE invocations", "ALTER TABLE invocations_v36 RENAME TO invocations",
      "CREATE INDEX invocations_state ON invocations (lifecycle_state)",
      "CREATE UNIQUE INDEX invocations_parent_ordinal ON invocations (parent_invocation_id, child_ordinal) WHERE parent_invocation_id IS NOT NULL",
      "CREATE UNIQUE INDEX invocations_continuation ON invocations (continuation_id) WHERE continuation_id IS NOT NULL",
    ],
  },
  {
    // Connections owns transient provider-derived eligibility.  The signal is
    // durable so a restart cannot immediately send work back to a cooling
    // account, while expiry remains deterministic and self-healing.
    version: 37,
    statements: [
      "ALTER TABLE model_connections ADD COLUMN eligibility_reason TEXT CHECK (eligibility_reason IS NULL OR length(eligibility_reason) BETWEEN 1 AND 128)",
      "ALTER TABLE model_connections ADD COLUMN eligibility_until TEXT",
      "CREATE INDEX model_connections_eligibility ON model_connections (eligibility_until) WHERE eligibility_until IS NOT NULL",
    ],
  },
  {
    // C2 preserves pre-existing revisions and installations. Trust belongs to
    // one installation, so disable/uninstall can revoke it by deleting that
    // owner row rather than retaining a parallel lifecycle/audit table.
    version: 38,
    statements: [
      "ALTER TABLE package_revisions ADD COLUMN root_artifact_id TEXT REFERENCES artifacts (artifact_id) ON DELETE RESTRICT",
      "ALTER TABLE package_installations ADD COLUMN trust_document_json TEXT CHECK (trust_document_json IS NULL OR length(trust_document_json) BETWEEN 2 AND 65536)",
      "ALTER TABLE package_installations ADD COLUMN trust_digest TEXT CHECK (trust_digest IS NULL OR length(trust_digest) = 64)",
      `ALTER TABLE package_installations ADD COLUMN trust_package_revision INTEGER CHECK (trust_package_revision IS NULL OR trust_package_revision BETWEEN 1 AND ${maximumSafeInteger})`,
      "ALTER TABLE package_installations ADD COLUMN trust_root_artifact_id TEXT REFERENCES artifacts (artifact_id) ON DELETE RESTRICT",
      "ALTER TABLE package_installations ADD COLUMN trust_content_sha256 TEXT CHECK (trust_content_sha256 IS NULL OR length(trust_content_sha256) = 64)",
      "ALTER TABLE package_installations ADD COLUMN trust_created_at TEXT CHECK ((trust_document_json IS NULL AND trust_digest IS NULL AND trust_package_revision IS NULL AND trust_root_artifact_id IS NULL AND trust_content_sha256 IS NULL AND trust_created_at IS NULL) OR (trust_document_json IS NOT NULL AND trust_digest IS NOT NULL AND trust_package_revision = revision AND trust_root_artifact_id IS NOT NULL AND trust_content_sha256 IS NOT NULL AND trust_created_at IS NOT NULL))",
      packageInstallationsTrustBindingTrigger,
      packageRevisionsTrustImmutableTrigger,
      artifactsTrustImmutableTrigger,
    ],
  },
  {
    // C2 executable integrations use the same durable tool-source lifecycle.
    // Rebuild both dependent tables so existing databases gain the closed
    // protocol value without dropping catalogue rows.
    version: 39,
    statements: [
      toolConnectionsTable.replace("CREATE TABLE tool_connections (", "CREATE TABLE tool_connections_v39 ("),
      "INSERT INTO tool_connections_v39 SELECT * FROM tool_connections",
      toolCatalogueTable.replace("CREATE TABLE tool_catalogue (", "CREATE TABLE tool_catalogue_v39 (").replace("REFERENCES tool_connections ", "REFERENCES tool_connections_v39 "),
      "ALTER TABLE tool_catalogue_v39 ADD COLUMN delivery_recipe TEXT NOT NULL DEFAULT '{}' CHECK (length(delivery_recipe) BETWEEN 2 AND 65536)",
      "ALTER TABLE tool_catalogue_v39 ADD COLUMN app_artifact_id TEXT REFERENCES artifacts (artifact_id) ON DELETE RESTRICT",
      "INSERT INTO tool_catalogue_v39 (connection_id, connection_generation, operation_key, label, description, input_schema, created_at, delivery_recipe, app_artifact_id) SELECT connection_id, connection_generation, operation_key, label, description, input_schema, created_at, delivery_recipe, app_artifact_id FROM tool_catalogue",
      "DROP TABLE tool_catalogue",
      "DROP TABLE tool_connections",
      "ALTER TABLE tool_connections_v39 RENAME TO tool_connections",
      "ALTER TABLE tool_catalogue_v39 RENAME TO tool_catalogue",
      "CREATE INDEX tool_connections_source ON tool_connections (source)",
      "CREATE UNIQUE INDEX tool_connections_plan ON tool_connections (plan_id)",
      "CREATE UNIQUE INDEX tool_connections_locator ON tool_connections (credential_locator) WHERE credential_locator IS NOT NULL",
      "CREATE UNIQUE INDEX tool_connections_revision ON tool_connections (revision) WHERE revision > 0",
    ],
  },
  {
    // Executable connections retain the exact Package authority they use.
    // Rebuild the two dependent tables so existing aliases and non-ready
    // connection states survive unchanged, while legacy rows remain unbound.
    version: 40,
    statements: [
      toolConnectionsTableWithPackageRef.replace("CREATE TABLE tool_connections (", "CREATE TABLE tool_connections_v40 ("),
      "INSERT INTO tool_connections_v40 (connection_id, authority_id, protocol, source, label, enabled, generation, revision, lifecycle_state, credential_kind, credential_locator, account_label, plan_id, plan_digest, package_id, package_revision, trust_grant_digest, created_at, updated_at) SELECT connection_id, authority_id, protocol, source, label, enabled, generation, revision, lifecycle_state, credential_kind, credential_locator, account_label, plan_id, plan_digest, NULL, NULL, NULL, created_at, updated_at FROM tool_connections",
      toolCatalogueTable.replace("CREATE TABLE tool_catalogue (", "CREATE TABLE tool_catalogue_v40 (").replace("REFERENCES tool_connections ", "REFERENCES tool_connections_v40 "),
      "ALTER TABLE tool_catalogue_v40 ADD COLUMN delivery_recipe TEXT NOT NULL DEFAULT '{}' CHECK (length(delivery_recipe) BETWEEN 2 AND 65536)",
      "ALTER TABLE tool_catalogue_v40 ADD COLUMN app_artifact_id TEXT REFERENCES artifacts (artifact_id) ON DELETE RESTRICT",
      "INSERT INTO tool_catalogue_v40 (connection_id, connection_generation, operation_key, label, description, input_schema, created_at, delivery_recipe, app_artifact_id) SELECT connection_id, connection_generation, operation_key, label, description, input_schema, created_at, delivery_recipe, app_artifact_id FROM tool_catalogue",
      "DROP TABLE tool_catalogue",
      "DROP TABLE tool_connections",
      "ALTER TABLE tool_connections_v40 RENAME TO tool_connections",
      "ALTER TABLE tool_catalogue_v40 RENAME TO tool_catalogue",
      "CREATE INDEX tool_connections_source ON tool_connections (source)",
      "CREATE UNIQUE INDEX tool_connections_plan ON tool_connections (plan_id)",
      "CREATE UNIQUE INDEX tool_connections_locator ON tool_connections (credential_locator) WHERE credential_locator IS NOT NULL",
      "CREATE UNIQUE INDEX tool_connections_revision ON tool_connections (revision) WHERE revision > 0",
      "CREATE INDEX tool_connections_package_ref ON tool_connections (package_id, package_revision, trust_grant_digest) WHERE package_id IS NOT NULL",
    ],
  },
  {
    // An update clears the serving trust columns while the replacement is
    // validated. Preserve the exact predecessor in a generation-bound,
    // immutable recovery record so a daemon restart cannot lose eligibility.
    version: 41,
    statements: [packageInstallationPredecessorTrustTable, packageInstallationPredecessorTrustBindingTrigger, packageInstallationPredecessorTrustImmutableTrigger],
  },
  {
    // Attachment credentials deepen the existing generation row. Rebuilding
    // keeps this migration valid for legacy databases without adding a table.
    version: 42,
    statements: [
      "ALTER TABLE attachments ADD COLUMN verifier_digest TEXT NOT NULL DEFAULT '0000000000000000000000000000000000000000000000000000000000000000' CHECK (length(verifier_digest) = 64)",
      "ALTER TABLE attachments ADD COLUMN delivery_mode TEXT NOT NULL DEFAULT 'managed_credential_file' CHECK (delivery_mode IN ('auth_command', 'key_helper', 'native_credential_store', 'managed_credential_file'))",
      "ALTER TABLE attachments ADD COLUMN managed_effect_digest TEXT NOT NULL DEFAULT '0000000000000000000000000000000000000000000000000000000000000000' CHECK (length(managed_effect_digest) = 64)",
      "ALTER TABLE attachments ADD COLUMN credential_binding_digest TEXT NOT NULL DEFAULT '0000000000000000000000000000000000000000000000000000000000000000' CHECK (length(credential_binding_digest) = 64)",
      "ALTER TABLE attachments ADD COLUMN predecessor_attachment_id TEXT",
      "ALTER TABLE attachments ADD COLUMN credential_model_key TEXT CHECK (credential_model_key IS NULL OR length(credential_model_key) BETWEEN 1 AND 256)",
      "ALTER TABLE attachments ADD COLUMN credential_tool_key TEXT CHECK (credential_tool_key IS NULL OR credential_tool_key = 'invoke')",
      // v41 had no native credential material. Keep those rows visibly staged
      // for owner recovery, so migration never claims a managed config is
      // detached before its exact legacy fragment has been removed/restored.
      "UPDATE attachments SET lifecycle_state = 'staging', model_canary = 'fail', tool_canary = 'fail' WHERE lifecycle_state = 'attached' AND verifier_digest = '0000000000000000000000000000000000000000000000000000000000000000'",
    ],
  },
  {
    // Rebuild the attachment owner once so old v42 databases gain the durable
    // revoke-first state without introducing another credential store.
    version: 43,
    statements: [
      attachmentsCredentialDetachingTable,
      "INSERT INTO attachments_v43 (attachment_id, agent_id, generation, lifecycle_state, binary_path, binary_version, config_path, source_digest, managed_digest, restore_digest, restore_bytes, model_canary, tool_canary, plan_id, plan_digest, created_at, updated_at, toolkit_id, verifier_digest, delivery_mode, managed_effect_digest, credential_binding_digest, predecessor_attachment_id, credential_model_key, credential_tool_key) SELECT attachment_id, agent_id, generation, lifecycle_state, binary_path, binary_version, config_path, source_digest, managed_digest, restore_digest, restore_bytes, model_canary, tool_canary, plan_id, plan_digest, created_at, updated_at, toolkit_id, verifier_digest, delivery_mode, managed_effect_digest, credential_binding_digest, predecessor_attachment_id, credential_model_key, credential_tool_key FROM attachments",
      "DROP TABLE attachments",
      "ALTER TABLE attachments_v43 RENAME TO attachments",
      "CREATE UNIQUE INDEX attachments_generation ON attachments (agent_id, generation)",
      "CREATE UNIQUE INDEX attachments_plan ON attachments (plan_id)",
      "CREATE UNIQUE INDEX attachments_live ON attachments (agent_id) WHERE lifecycle_state <> 'detached'",
    ],
  },
  {
    // C1 records the subscription dialect and wire protocol on the model
    // connection itself. Legacy rows remain generic and OpenAI-compatible;
    // new OAuth operations inherit the same safe generic profile by default.
    version: 44,
    statements: [
      "ALTER TABLE model_connections ADD COLUMN subscription_profile TEXT NOT NULL DEFAULT 'generic_oauth' CHECK (subscription_profile IN ('codex_subscription', 'claude_subscription', 'generic_oauth'))",
      "ALTER TABLE model_connections ADD COLUMN wire_profile TEXT NOT NULL DEFAULT 'openai_compatible' CHECK (wire_profile IN ('openai_compatible', 'anthropic_api'))",
      "ALTER TABLE oauth_operations ADD COLUMN subscription_profile TEXT NOT NULL DEFAULT 'generic_oauth' CHECK (subscription_profile IN ('codex_subscription', 'claude_subscription', 'generic_oauth'))",
    ],
  },
  { version: 45, statements: [
    "UPDATE model_connections SET subscription_profile = 'codex_subscription' WHERE account_label = 'oauth:openai-codex-subscription' AND endpoint = 'https://chatgpt.com/backend-api/codex' AND credential_kind = 'api_key' AND credential_locator IS NOT NULL AND subscription_profile = 'generic_oauth'",
    "UPDATE oauth_operations SET subscription_profile = 'codex_subscription' WHERE provider = 'openai-codex-subscription' AND subscription_profile = 'generic_oauth' AND connection_id IN (SELECT connection_id FROM model_connections WHERE account_label = 'oauth:openai-codex-subscription' AND endpoint = 'https://chatgpt.com/backend-api/codex' AND credential_kind = 'api_key' AND credential_locator IS NOT NULL)"
  ] },
  {
    // Materialize the one safe attachment probe per source generation. v47
    // binds and rebuilds this projection against the publishing source row.
    version: 46,
    statements: [
      toolCanaryCandidatesTable,
      "CREATE INDEX tool_canary_candidates_selection ON tool_canary_candidates (candidate_priority, connection_id, connection_generation, operation_key)",
    ],
  },
  {
    // Bind the projection to the source identity and revision that published it.
    version: 47,
    statements: [
      toolCanaryCandidatesTableWithSourceBinding.replaceAll("tool_canary_candidates", "tool_canary_candidates_v47"),
      "DROP TABLE tool_canary_candidates",
      "ALTER TABLE tool_canary_candidates_v47 RENAME TO tool_canary_candidates",
      "CREATE INDEX tool_canary_candidates_selection ON tool_canary_candidates (candidate_priority, connection_id, connection_generation, operation_key)",
    ],
  },
  { version: 48, statements: [productStateGenerationsTable] },
  { version: 49, statements: [
    "DROP INDEX model_connections_endpoint",
    "CREATE INDEX model_connections_endpoint ON model_connections (endpoint) WHERE lifecycle_state <> 'disconnected'",
  ] },
  { version: 50, statements: [
    channelDeliveriesTable,
    "CREATE UNIQUE INDEX channel_deliveries_binding ON channel_deliveries (provider, connection_id, connection_generation, account_id, conversation_id, sender_id) WHERE lifecycle_state = 'active'",
    "CREATE INDEX channel_deliveries_agent ON channel_deliveries (agent_id, attachment_generation) WHERE lifecycle_state = 'active'",
  ] },
  {
    // Capability grants belong to a Toolkit generation, never a source or agent.
    version: 51,
    statements: ["ALTER TABLE toolkit_generations ADD COLUMN capabilities_json TEXT NOT NULL DEFAULT '[]' CHECK (length(capabilities_json) BETWEEN 2 AND 1024)"],
  },
  {
    // A trusted hosted-provider receipt belongs to the one invocation it may
    // later reconcile; generic MCP output never enters this column.
    version: 52,
    statements: ["ALTER TABLE invocations ADD COLUMN provider_effect_context TEXT NOT NULL DEFAULT '{\"kind\":\"none\"}' CHECK (length(provider_effect_context) BETWEEN 2 AND 2048)"],
  },
  {
    // Model requests are retained exactly for recovery. The endpoint already
    // bounds their UTF-8 bytes at one MiB, so the ledger must accept the same.
    version: 53,
    statements: [
      invocationsWithModelRouteRequestCapacityTable,
      "INSERT INTO invocations_v53 SELECT * FROM invocations",
      "DROP TABLE invocations",
      "ALTER TABLE invocations_v53 RENAME TO invocations",
      "CREATE INDEX invocations_state ON invocations (lifecycle_state)",
      "CREATE UNIQUE INDEX invocations_parent_ordinal ON invocations (parent_invocation_id, child_ordinal) WHERE parent_invocation_id IS NOT NULL",
      "CREATE UNIQUE INDEX invocations_continuation ON invocations (continuation_id) WHERE continuation_id IS NOT NULL",
    ],
  },
  {
    // Historical invocation rows keep their exact attempt bytes. Only model
    // admission can promote an accepted, empty row to the lease format.
    version: 54,
    statements: [
      "ALTER TABLE invocations ADD COLUMN model_attempt_format TEXT NOT NULL DEFAULT 'legacy' CHECK (model_attempt_format IN ('legacy', 'lease_v1'))",
    ],
  },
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
interface TriggerExpectation {
  readonly name: string;
  readonly table: string;
  readonly statement: string;
}

interface SchemaExpectation {
  readonly version: number;
  readonly tables: readonly TableExpectation[];
  readonly indexes: readonly IndexExpectation[];
  readonly triggers?: readonly TriggerExpectation[];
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
const toolConnectionColumnsWithPackageRef: readonly string[] = [
  ...toolConnectionColumns.slice(0, -2), "package_id", "package_revision", "trust_grant_digest", "created_at", "updated_at",
];

const toolCatalogueColumns: readonly string[] = [
  "connection_id", "connection_generation", "operation_key", "label", "description", "input_schema", "created_at",
];
const toolCatalogueRecipeColumns: readonly string[] = [
  "connection_id", "connection_generation", "operation_key", "label", "description", "input_schema", "created_at", "delivery_recipe",
];
const toolCatalogueAppColumns: readonly string[] = [...toolCatalogueRecipeColumns, "app_artifact_id"];
const toolCanaryCandidateColumns: readonly string[] = ["connection_id", "connection_generation", "operation_key", "candidate_priority", "input_json", "retry_safe", "candidate_digest"];
const toolCanaryCandidateColumnsWithSourceBinding: readonly string[] = ["connection_id", "connection_generation", "operation_key", "source", "source_revision", "candidate_priority", "input_json", "retry_safe", "candidate_digest"];

const modelCatalogueColumns: readonly string[] = [
  "connection_id", "connection_generation", "operation_key", "label", "description", "created_at",
];

const attachmentColumns: readonly string[] = [
  "attachment_id", "agent_id", "generation", "lifecycle_state", "binary_path", "binary_version",
  "config_path", "source_digest", "managed_digest", "restore_digest", "restore_bytes",
  "model_canary", "tool_canary", "plan_id", "plan_digest", "created_at", "updated_at",
];
const attachmentColumnsWithToolkit: readonly string[] = [...attachmentColumns, "toolkit_id"];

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
const invocationToolkitPolicyColumns: readonly string[] = [
  "invocation_id", "attachment_id", "client_request_id", "resource_address", "catalogue_revision", "input_digest", "request_inline", "policy_context", "parent_invocation_id", "child_ordinal", "lifecycle_state",
  "continuation_id", "continuation_kind", "continuation_digest", "continuation_prompt", "approval_decision", "result_inline", "result_artifact_id", "result_sha256", "result_media_type", "result_size", "failure_reason", "failure_message", "reconciliation_id", "effect_reason", "created_at", "updated_at",
];
const artifactColumns: readonly string[] = ["artifact_id", "lineage_id", "version", "prior_artifact_id", "lifecycle_state", "label", "sha256", "media_type", "size", "created_at"];
const oauthOperationColumns: readonly string[] = ["operation_id", "connection_id", "operation_kind", "provider", "lifecycle_state", "operation_locator", "grant_locator", "state_sha256", "request_digest", "expires_at", "failure_code", "created_at", "updated_at"];
const packageRevisionColumns: readonly string[] = ["package_id", "revision", "manifest_json", "root_sha256", "source_locator", "license", "created_at"];
const packageRevisionColumnsWithArtifact: readonly string[] = [...packageRevisionColumns, "root_artifact_id"];
const packageInstallationColumns: readonly string[] = ["installation_id", "package_id", "revision", "generation", "desired_state", "lifecycle_state", "current_revision", "created_at", "updated_at"];
const packageInstallationColumnsWithTrust: readonly string[] = [...packageInstallationColumns, "trust_document_json", "trust_digest", "trust_package_revision", "trust_root_artifact_id", "trust_content_sha256", "trust_created_at"];
const packageInstallationPredecessorTrustColumns: readonly string[] = ["installation_id", "update_generation", "package_id", "package_revision", "trust_document_json", "trust_digest", "trust_root_artifact_id", "trust_content_sha256", "trust_created_at"];
const packageReceiptColumns: readonly string[] = ["installation_id", "package_id", "package_revision", "installation_generation", "target_id", "contribution_id", "attachment_generation", "status", "before_digest", "after_digest", "rollback_digest", "receipt_digest", "updated_at"];
const packageRevisionFileColumns: readonly string[] = ["package_id", "revision", "path", "bytes", "sha256", "size", "created_at"];
const packageRevisionFileColumnsWithExecutable: readonly string[] = [...packageRevisionFileColumns, "executable"];
const packageRevisionFileColumnsWithContribution: readonly string[] = ["package_id", "revision", "contribution_id", "path", "bytes", "sha256", "size", "executable", "created_at"];
const packageProjectionIntentColumns: readonly string[] = ["installation_id", "package_id", "package_revision", "installation_generation", "target_id", "contribution_id", "ownership_marker", "desired_state", "expected_digest", "inspection_state", "updated_at", "canonical_target_json", "effect_identity", "preimage_digest", "preimage_state", "desired_digest", "rollback_reference", "consumer_generations_json", "rollback_artifact_json"];
const agentInstallationColumns: readonly string[] = ["installation_id", "agent_id", "generation", "lifecycle_state", "source_manifest", "publisher", "version", "artifact_sha256", "ownership_marker", "receipt_json", "recovery_state", "removal_state", "last_error", "created_at", "updated_at"];
const toolkitGenerationColumns: readonly string[] = ["toolkit_id", "generation", "slug", "label", "default_action", "rules_json", "lifecycle_state", "plan_id", "plan_digest", "created_at"];
const toolkitGenerationColumnsWithCapabilities: readonly string[] = [...toolkitGenerationColumns, "capabilities_json"];
const modelRouteGenerationColumns: readonly string[] = ["route_id", "generation", "revision", "label", "model_id", "targets_json", "policy_json", "lifecycle_state", "plan_id", "plan_digest", "created_at"];
const channelDeliveryColumns: readonly string[] = ["delivery_id", "provider", "connection_id", "connection_generation", "account_id", "conversation_id", "sender_id", "agent_id", "attachment_generation", "toolkit_id", "ingress_cursor", "recent_event_ids_json", "receipt_json", "status", "lifecycle_state", "created_at", "updated_at"];
const currentTables: readonly TableExpectation[] = [
  { name: "model_connections", columns: [...modelConnectionColumns, "revision"] }, { name: "tool_connections", columns: toolConnectionColumns },
  { name: "tool_catalogue", columns: toolCatalogueAppColumns }, { name: "model_catalogue", columns: modelCatalogueColumns },
  { name: "attachments", columns: attachmentColumns }, { name: "agent_installations", columns: agentInstallationColumns }, { name: "invocations", columns: invocationToolkitPolicyColumns },
  { name: "artifacts", columns: artifactColumns }, { name: "oauth_operations", columns: oauthOperationColumns }, { name: "package_revisions", columns: packageRevisionColumns }, { name: "package_installations", columns: packageInstallationColumns }, { name: "package_projection_receipts", columns: packageReceiptColumns }, { name: "package_revision_files", columns: packageRevisionFileColumns }, { name: "package_projection_intents", columns: packageProjectionIntentColumns },
];
const currentTablesWithContribution: readonly TableExpectation[] = currentTables.map((table) => table.name === "package_revision_files" ? { ...table, columns: packageRevisionFileColumnsWithContribution } : table);
const currentTablesWithToolkits: readonly TableExpectation[] = [...currentTablesWithContribution, { name: "toolkit_generations", columns: toolkitGenerationColumns }];
const currentTablesWithAttachmentToolkits: readonly TableExpectation[] = currentTablesWithToolkits.map((table) => table.name === "attachments" ? { ...table, columns: attachmentColumnsWithToolkit } : table);
const currentTablesWithInvocationToolkitPolicy: readonly TableExpectation[] = currentTablesWithAttachmentToolkits; const currentTablesWithModelKey: readonly TableExpectation[] = currentTablesWithInvocationToolkitPolicy.map((table) => table.name === "model_connections" ? { ...table, columns: [...table.columns, "model_key"] } : table);
const currentTablesWithModelRoutes: readonly TableExpectation[] = [...currentTablesWithModelKey, { name: "model_route_generations", columns: modelRouteGenerationColumns }];
const invocationModelRouteColumns: readonly string[] = [
  ...invocationToolkitPolicyColumns.slice(0, 6),
  "route_id", "route_generation", "selected_connection_id", "selected_connection_generation", "selected_upstream_model_id", "model_attempts_json",
  ...invocationToolkitPolicyColumns.slice(6),
];
const currentTablesWithModelRouteInvocations: readonly TableExpectation[] = currentTablesWithModelRoutes.map((table) => table.name === "invocations" ? { ...table, columns: invocationModelRouteColumns } : table);
const currentTablesWithEligibility: readonly TableExpectation[] = currentTablesWithModelRouteInvocations.map((table) => table.name === "model_connections" ? { ...table, columns: [...table.columns, "eligibility_reason", "eligibility_until"] } : table);
const currentTablesWithPackageArtifacts: readonly TableExpectation[] = currentTablesWithEligibility.map((table) => table.name === "package_revisions"
  ? { ...table, columns: packageRevisionColumnsWithArtifact }
  : table.name === "package_installations" ? { ...table, columns: packageInstallationColumnsWithTrust } : table);
const currentTablesWithToolPackageRef: readonly TableExpectation[] = currentTablesWithPackageArtifacts.map((table) => table.name === "tool_connections" ? { ...table, columns: toolConnectionColumnsWithPackageRef } : table);
const currentTablesWithPredecessorTrust: readonly TableExpectation[] = [...currentTablesWithToolPackageRef, { name: "package_installation_predecessor_trust", columns: packageInstallationPredecessorTrustColumns }];
const currentTablesWithAttachmentCredentials: readonly TableExpectation[] = currentTablesWithPredecessorTrust.map((table) => table.name === "attachments" ? { ...table, columns: [...table.columns, "verifier_digest", "delivery_mode", "managed_effect_digest", "credential_binding_digest", "predecessor_attachment_id", "credential_model_key", "credential_tool_key"] } : table);
const currentTablesWithC1Profiles: readonly TableExpectation[] = currentTablesWithAttachmentCredentials.map((table) => table.name === "model_connections" ? { ...table, columns: [...table.columns, "subscription_profile", "wire_profile"] } : table.name === "oauth_operations" ? { ...table, columns: [...table.columns, "subscription_profile"] } : table);
const currentTablesWithCanaryCandidates: readonly TableExpectation[] = [...currentTablesWithC1Profiles, { name: "tool_canary_candidates", columns: toolCanaryCandidateColumns }];
const currentTablesWithCanaryCandidatesSourceBinding: readonly TableExpectation[] = [...currentTablesWithC1Profiles, { name: "tool_canary_candidates", columns: toolCanaryCandidateColumnsWithSourceBinding }];
const currentTablesWithC1V37RecoveredProfiles: readonly TableExpectation[] = currentTablesWithAttachmentCredentials.map((table) => table.name === "model_connections"
  ? { ...table, columns: [...modelConnectionColumns, "revision", "model_key", "model_config_json", "subscription_profile", "wire_profile", "eligibility_reason", "eligibility_until"] }
  : table.name === "oauth_operations" ? { ...table, columns: [...oauthOperationColumns, "subscription_profile"] } : table);
const currentTablesWithC1V37FinalProfiles: readonly TableExpectation[] = currentTablesWithAttachmentCredentials.map((table) => table.name === "model_connections"
  ? { ...table, columns: [...modelConnectionColumns, "revision", "model_key", "model_config_json", "eligibility_reason", "eligibility_until", "subscription_profile", "wire_profile"] }
  : table.name === "oauth_operations" ? { ...table, columns: [...oauthOperationColumns, "subscription_profile"] } : table);
const currentTablesWithC1V31HistoricalProfiles: readonly TableExpectation[] = currentTablesWithC1Profiles;
const currentTablesBeforeAgentInstallations: readonly TableExpectation[] = currentTables.filter((table) => table.name !== "agent_installations");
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
/** Schema versions 12–17 predate Conductor invocation lineage. */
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
const currentIndexesWithToolkits: readonly IndexExpectation[] = [
  ...refreshIndexes,
  { name: "oauth_operations_state", table: "oauth_operations", columns: ["state_sha256"], unique: true, where: "state_sha256 IS NOT NULL" },
  { name: "package_installations_state", table: "package_installations", columns: ["lifecycle_state"], unique: false, where: undefined },
  { name: "package_receipts_installation", table: "package_projection_receipts", columns: ["installation_id"], unique: false, where: undefined },
  { name: "package_revision_files_revision", table: "package_revision_files", columns: ["package_id", "revision"], unique: false, where: undefined },
  { name: "package_projection_intents_installation", table: "package_projection_intents", columns: ["installation_id"], unique: false, where: undefined },
  { name: "agent_installations_current", table: "agent_installations", columns: ["agent_id"], unique: true, where: "lifecycle_state NOT IN ('removed', 'failed', 'update_pending')" },
  { name: "agent_installations_state", table: "agent_installations", columns: ["lifecycle_state"], unique: false, where: undefined },
  { name: "toolkit_generations_plan", table: "toolkit_generations", columns: ["plan_id"], unique: true, where: undefined },
  { name: "toolkit_generations_current", table: "toolkit_generations", columns: ["toolkit_id", "generation"], unique: false, where: undefined },
];
const currentIndexesWithModelRoutes: readonly IndexExpectation[] = [
  ...currentIndexesWithToolkits,
  { name: "model_route_generations_plan", table: "model_route_generations", columns: ["plan_id"], unique: true, where: undefined },
];
const currentIndexesWithEligibility: readonly IndexExpectation[] = [
  ...currentIndexesWithModelRoutes,
  { name: "model_connections_eligibility", table: "model_connections", columns: ["eligibility_until"], unique: false, where: "eligibility_until IS NOT NULL" },
];
const currentIndexesWithPackageArtifacts: readonly IndexExpectation[] = currentIndexesWithEligibility;
const currentIndexesWithCanaryCandidates: readonly IndexExpectation[] = [
  ...currentIndexesWithPackageArtifacts,
  { name: "tool_connections_package_ref", table: "tool_connections", columns: ["package_id", "package_revision", "trust_grant_digest"], unique: false, where: "package_id IS NOT NULL" },
  { name: "tool_canary_candidates_selection", table: "tool_canary_candidates", columns: ["candidate_priority", "connection_id", "connection_generation", "operation_key"], unique: false, where: undefined },
];
const currentIndexesWithPooledModels: readonly IndexExpectation[] = currentIndexesWithCanaryCandidates.map((index) => index.name === "model_connections_endpoint" ? { ...index, unique: false } : index);
const currentTablesWithChannels: readonly TableExpectation[] = [...currentTablesWithCanaryCandidatesSourceBinding, { name: "product_state_generations", columns: ["authority_id", "generation", "state_json", "created_at"] }, { name: "channel_deliveries", columns: channelDeliveryColumns }];
const currentTablesWithFinancialToolkits: readonly TableExpectation[] = currentTablesWithChannels.map((table) => table.name === "toolkit_generations" ? { ...table, columns: toolkitGenerationColumnsWithCapabilities } : table);
const currentTablesWithProviderEffects: readonly TableExpectation[] = currentTablesWithFinancialToolkits.map((table) => table.name === "invocations" ? { ...table, columns: [...table.columns, "provider_effect_context"] } : table);
const currentTablesWithModelAttemptFormat: readonly TableExpectation[] = currentTablesWithProviderEffects.map((table) => table.name === "invocations" ? { ...table, columns: [...table.columns, "model_attempt_format"] } : table);
const currentIndexesWithChannels: readonly IndexExpectation[] = [...currentIndexesWithPooledModels, { name: "channel_deliveries_binding", table: "channel_deliveries", columns: ["provider", "connection_id", "connection_generation", "account_id", "conversation_id", "sender_id"], unique: true, where: "lifecycle_state = 'active'" }, { name: "channel_deliveries_agent", table: "channel_deliveries", columns: ["agent_id", "attachment_generation"], unique: false, where: "lifecycle_state = 'active'" }];
const currentPackageTrustTriggers: readonly TriggerExpectation[] = [
  { name: "package_installations_trust_binding", table: "package_installations", statement: packageInstallationsTrustBindingTrigger },
  { name: "package_revisions_trust_immutable", table: "package_revisions", statement: packageRevisionsTrustImmutableTrigger },
  { name: "artifacts_trust_immutable", table: "artifacts", statement: artifactsTrustImmutableTrigger },
];
const currentPackageTrustTriggersWithPredecessor: readonly TriggerExpectation[] = [...currentPackageTrustTriggers, { name: "package_installation_predecessor_trust_binding", table: "package_installation_predecessor_trust", statement: packageInstallationPredecessorTrustBindingTrigger }, { name: "package_installation_predecessor_trust_immutable", table: "package_installation_predecessor_trust", statement: packageInstallationPredecessorTrustImmutableTrigger }];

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
  { version: 24, tables: currentTablesBeforeAgentInstallations, indexes: [...refreshIndexes, { name: "oauth_operations_state", table: "oauth_operations", columns: ["state_sha256"], unique: true, where: "state_sha256 IS NOT NULL" }, { name: "package_installations_state", table: "package_installations", columns: ["lifecycle_state"], unique: false, where: undefined }, { name: "package_receipts_installation", table: "package_projection_receipts", columns: ["installation_id"], unique: false, where: undefined }, { name: "package_revision_files_revision", table: "package_revision_files", columns: ["package_id", "revision"], unique: false, where: undefined }, { name: "package_projection_intents_installation", table: "package_projection_intents", columns: ["installation_id"], unique: false, where: undefined }] },
  { version: 25, tables: currentTablesBeforeAgentInstallations.map((table) => table.name === "package_revision_files" ? { ...table, columns: packageRevisionFileColumnsWithExecutable } : table), indexes: [...refreshIndexes, { name: "oauth_operations_state", table: "oauth_operations", columns: ["state_sha256"], unique: true, where: "state_sha256 IS NOT NULL" }, { name: "package_installations_state", table: "package_installations", columns: ["lifecycle_state"], unique: false, where: undefined }, { name: "package_receipts_installation", table: "package_projection_receipts", columns: ["installation_id"], unique: false, where: undefined }, { name: "package_revision_files_revision", table: "package_revision_files", columns: ["package_id", "revision"], unique: false, where: undefined }, { name: "package_projection_intents_installation", table: "package_projection_intents", columns: ["installation_id"], unique: false, where: undefined }] },
  { version: 26, tables: currentTablesBeforeAgentInstallations.map((table) => table.name === "package_revision_files" ? { ...table, columns: packageRevisionFileColumnsWithContribution } : table), indexes: [...refreshIndexes, { name: "oauth_operations_state", table: "oauth_operations", columns: ["state_sha256"], unique: true, where: "state_sha256 IS NOT NULL" }, { name: "package_installations_state", table: "package_installations", columns: ["lifecycle_state"], unique: false, where: undefined }, { name: "package_receipts_installation", table: "package_projection_receipts", columns: ["installation_id"], unique: false, where: undefined }, { name: "package_revision_files_revision", table: "package_revision_files", columns: ["package_id", "revision"], unique: false, where: undefined }, { name: "package_projection_intents_installation", table: "package_projection_intents", columns: ["installation_id"], unique: false, where: undefined }] },
  { version: 27, tables: currentTablesWithContribution, indexes: [...refreshIndexes, { name: "oauth_operations_state", table: "oauth_operations", columns: ["state_sha256"], unique: true, where: "state_sha256 IS NOT NULL" }, { name: "package_installations_state", table: "package_installations", columns: ["lifecycle_state"], unique: false, where: undefined }, { name: "package_receipts_installation", table: "package_projection_receipts", columns: ["installation_id"], unique: false, where: undefined }, { name: "package_revision_files_revision", table: "package_revision_files", columns: ["package_id", "revision"], unique: false, where: undefined }, { name: "package_projection_intents_installation", table: "package_projection_intents", columns: ["installation_id"], unique: false, where: undefined }, { name: "agent_installations_current", table: "agent_installations", columns: ["agent_id"], unique: true, where: "lifecycle_state NOT IN ('removed', 'failed')" }, { name: "agent_installations_state", table: "agent_installations", columns: ["lifecycle_state"], unique: false, where: undefined }] },
  { version: 28, tables: currentTablesWithContribution, indexes: [...refreshIndexes, { name: "oauth_operations_state", table: "oauth_operations", columns: ["state_sha256"], unique: true, where: "state_sha256 IS NOT NULL" }, { name: "package_installations_state", table: "package_installations", columns: ["lifecycle_state"], unique: false, where: undefined }, { name: "package_receipts_installation", table: "package_projection_receipts", columns: ["installation_id"], unique: false, where: undefined }, { name: "package_revision_files_revision", table: "package_revision_files", columns: ["package_id", "revision"], unique: false, where: undefined }, { name: "package_projection_intents_installation", table: "package_projection_intents", columns: ["installation_id"], unique: false, where: undefined }, { name: "agent_installations_current", table: "agent_installations", columns: ["agent_id"], unique: true, where: "lifecycle_state NOT IN ('removed', 'failed', 'update_pending')" }, { name: "agent_installations_state", table: "agent_installations", columns: ["lifecycle_state"], unique: false, where: undefined }] },
  { version: 29, tables: currentTablesWithToolkits, indexes: currentIndexesWithToolkits },
  { version: 30, tables: currentTablesWithAttachmentToolkits, indexes: currentIndexesWithToolkits },
  { version: 31, tables: currentTablesWithInvocationToolkitPolicy, indexes: currentIndexesWithToolkits },
  { version: 32, tables: currentTablesWithInvocationToolkitPolicy, indexes: currentIndexesWithToolkits },
  { version: 33, tables: currentTablesWithModelKey, indexes: currentIndexesWithToolkits },
  { version: 34, tables: currentTablesWithModelRoutes, indexes: currentIndexesWithModelRoutes },
  { version: 35, tables: currentTablesWithModelRouteInvocations, indexes: currentIndexesWithModelRoutes },
  { version: 36, tables: currentTablesWithModelRouteInvocations, indexes: currentIndexesWithModelRoutes },
  { version: 37, tables: currentTablesWithEligibility, indexes: [...currentIndexesWithModelRoutes, { name: "model_connections_eligibility", table: "model_connections", columns: ["eligibility_until"], unique: false, where: "eligibility_until IS NOT NULL" }] },
  { version: 38, tables: currentTablesWithPackageArtifacts, indexes: currentIndexesWithPackageArtifacts, triggers: currentPackageTrustTriggers },
  { version: 39, tables: currentTablesWithPackageArtifacts, indexes: currentIndexesWithPackageArtifacts, triggers: currentPackageTrustTriggers },
  { version: 40, tables: currentTablesWithToolPackageRef, indexes: [...currentIndexesWithPackageArtifacts, { name: "tool_connections_package_ref", table: "tool_connections", columns: ["package_id", "package_revision", "trust_grant_digest"], unique: false, where: "package_id IS NOT NULL" }], triggers: currentPackageTrustTriggers },
  { version: 41, tables: currentTablesWithPredecessorTrust, indexes: [...currentIndexesWithPackageArtifacts, { name: "tool_connections_package_ref", table: "tool_connections", columns: ["package_id", "package_revision", "trust_grant_digest"], unique: false, where: "package_id IS NOT NULL" }], triggers: currentPackageTrustTriggersWithPredecessor },
  { version: 42, tables: currentTablesWithAttachmentCredentials, indexes: [...currentIndexesWithPackageArtifacts, { name: "tool_connections_package_ref", table: "tool_connections", columns: ["package_id", "package_revision", "trust_grant_digest"], unique: false, where: "package_id IS NOT NULL" }], triggers: currentPackageTrustTriggersWithPredecessor },
  { version: 43, tables: currentTablesWithAttachmentCredentials, indexes: [...currentIndexesWithPackageArtifacts, { name: "tool_connections_package_ref", table: "tool_connections", columns: ["package_id", "package_revision", "trust_grant_digest"], unique: false, where: "package_id IS NOT NULL" }], triggers: currentPackageTrustTriggersWithPredecessor },
  { version: 44, tables: currentTablesWithC1Profiles, indexes: [...currentIndexesWithPackageArtifacts, { name: "tool_connections_package_ref", table: "tool_connections", columns: ["package_id", "package_revision", "trust_grant_digest"], unique: false, where: "package_id IS NOT NULL" }], triggers: currentPackageTrustTriggersWithPredecessor },
  { version: 45, tables: currentTablesWithC1Profiles, indexes: [...currentIndexesWithPackageArtifacts, { name: "tool_connections_package_ref", table: "tool_connections", columns: ["package_id", "package_revision", "trust_grant_digest"], unique: false, where: "package_id IS NOT NULL" }], triggers: currentPackageTrustTriggersWithPredecessor },
  { version: 46, tables: currentTablesWithCanaryCandidates, indexes: [...currentIndexesWithCanaryCandidates], triggers: currentPackageTrustTriggersWithPredecessor },
  { version: 47, tables: currentTablesWithCanaryCandidatesSourceBinding, indexes: [...currentIndexesWithCanaryCandidates], triggers: currentPackageTrustTriggersWithPredecessor },
  { version: 48, tables: [...currentTablesWithCanaryCandidatesSourceBinding, { name: "product_state_generations", columns: ["authority_id", "generation", "state_json", "created_at"] }], indexes: [...currentIndexesWithCanaryCandidates], triggers: currentPackageTrustTriggersWithPredecessor },
  { version: 49, tables: [...currentTablesWithCanaryCandidatesSourceBinding, { name: "product_state_generations", columns: ["authority_id", "generation", "state_json", "created_at"] }], indexes: [...currentIndexesWithPooledModels], triggers: currentPackageTrustTriggersWithPredecessor },
  { version: 50, tables: currentTablesWithChannels, indexes: currentIndexesWithChannels, triggers: currentPackageTrustTriggersWithPredecessor },
  { version: 51, tables: currentTablesWithFinancialToolkits, indexes: currentIndexesWithChannels, triggers: currentPackageTrustTriggersWithPredecessor },
  { version: 52, tables: currentTablesWithProviderEffects, indexes: currentIndexesWithChannels, triggers: currentPackageTrustTriggersWithPredecessor },
  { version: 53, tables: currentTablesWithProviderEffects, indexes: currentIndexesWithChannels, triggers: currentPackageTrustTriggersWithPredecessor },
  { version: 54, tables: currentTablesWithModelAttemptFormat, indexes: currentIndexesWithChannels, triggers: currentPackageTrustTriggersWithPredecessor },
];
export const verifyOwnerSchema = (db: DatabaseSync, version: number): void => {
  const standardExpectation = SCHEMA_EXPECTATIONS.find((candidate) => candidate.version === version);
  // The C1 bridge preserves the physical order of its already-created model
  // profile columns. Names and constraints are identical; only this historical
  // append order differs from a fresh C2 v44 database.
  const c1V37RecoveredModelColumns = currentTablesWithC1V37RecoveredProfiles.find((table) => table.name === "model_connections")?.columns.join(",");
  const historicalV31ModelColumns = currentTablesWithC1V31HistoricalProfiles.find((table) => table.name === "model_connections")?.columns.join(",");
  const c1V37FinalModelColumns = currentTablesWithC1V37FinalProfiles.find((table) => table.name === "model_connections")?.columns.join(",");
  const actualModelColumns = (version === 44 || version === 45)
    ? (db.prepare("PRAGMA table_info(model_connections)").all() as Array<{ name: string }>).map((column) => String(column.name)).join(",")
    : undefined;
  const expectation = (version === 44 || version === 45) && actualModelColumns === historicalV31ModelColumns
    ? { version, tables: currentTablesWithC1V31HistoricalProfiles, indexes: standardExpectation?.indexes ?? [], triggers: standardExpectation?.triggers }
    : (version === 44 || version === 45) && actualModelColumns === c1V37FinalModelColumns
    ? { version, tables: currentTablesWithC1V37FinalProfiles, indexes: (standardExpectation?.indexes ?? []).map((index) => index.name === "model_connections_endpoint" ? { ...index, unique: false } : index), triggers: standardExpectation?.triggers }
    : (version === 44 || version === 45) && actualModelColumns === c1V37RecoveredModelColumns
    ? { version, tables: currentTablesWithC1V37RecoveredProfiles, indexes: (standardExpectation?.indexes ?? []).map((index) => index.name === "model_connections_endpoint" ? { ...index, unique: false } : index), triggers: standardExpectation?.triggers }
    : standardExpectation;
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
  // A trigger or view can change every write below. Version 38 deliberately
  // owns three trust invariants, so compare their complete statements rather
  // than merely allowing their names; any view remains foreign.
  // SAFETY: this query selects the fixed sqlite_master programmable-object shape.
  const programmable = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('trigger', 'view') ORDER BY name").all() as Array<{ type: string; name: string; tbl_name: string; sql: string | null }>;
  const expectedTriggers = new Map((expectation.triggers ?? []).map((trigger) => [trigger.name, trigger]));
  const foreign = programmable.filter((entry) => entry.type !== "trigger" || !expectedTriggers.has(entry.name));
  if (foreign.length !== 0) throw new Error(`connectd database carries triggers or views it did not create: ${foreign.map((entry) => entry.name).join(", ")}`);
  for (const trigger of expectation.triggers ?? []) {
    const stored = programmable.find((entry) => entry.name === trigger.name);
    if (stored === undefined || stored.tbl_name !== trigger.table || stored.sql === null || stored.sql.replace(/\s+/g, " ").trim() !== trigger.statement.replace(/\s+/g, " ").trim()) throw new Error(`connectd database trigger ${trigger.name} does not match its schema invariant`);
  }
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
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const statement of step.statements) db.exec(statement);
      if (step.version === 47) rebuildCanaryCandidateProjection(db);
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
