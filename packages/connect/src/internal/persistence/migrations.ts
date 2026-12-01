import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { normalizeLegacyConductorHostedProjections } from "./migration-v61-conductor-projections.js";
/** One local forward-only chain. Every step is one transaction and adds only tables its owner can prove. */
export interface MigrationStep {
  readonly version: number;
  readonly statements: readonly string[];
}
import { maximumSafeInteger, invocationsTable, invocationsWithConductorChildrenTable, invocationsWithApprovalTable, invocationsWithToolkitPolicyTable, invocationsWithCancellationTable, invocationsWithModelRouteRequestCapacityTable, invocationsWithModelRouteTable, invocationsWithModelRouteV35Table, modelConnectionsTable, modelConnectionsRevision, toolConnectionsTable, toolConnectionsTableWithPackageRef, toolCatalogueTable, toolCanaryCandidatesTable, toolCanaryCandidatesTableWithSourceBinding, modelCatalogueTable, attachmentsTable, attachmentsModelFirstTable, attachmentsMcpOnlyWithToolkitTable, artifactsTable, oauthOperationsTable, packageRevisionsTable, packageInstallationsTable, packageInstallationsTrustBindingTrigger, packageInstallationPredecessorTrustTable, packageInstallationPredecessorTrustBindingTrigger, packageInstallationPredecessorTrustImmutableTrigger, packageProjectionReceiptsTable, packageProjectionReceiptsByFolderTable, packageProjectionIntentsByFolderTable, packageRevisionFilesTable, packageProjectionIntentsTable, packageRevisionsTrustImmutableTrigger, artifactsTrustImmutableTrigger, agentInstallationsTable, invocationsWithArtifactsTable, disconnectedRowsFreeTheirUpstream, toolkitGenerationsTable, modelRouteGenerationsTable, channelDeliveriesTable, productStateGenerationsTable, connectInstallationTable, modelsSwitchedOffTable, providerLimitReadingsTable } from "./migration-schema-definitions.js";
import { workspacesTable } from "./migration-v66-workspaces.js";
import { connectPauseTable, heldRemovalsTable } from "./migration-v79-pause-and-holds.js";
import { approvalRulesTable, heldRemovalsWithRulesStatements } from "./migration-v80-approval-rules.js";
import { connectionsHoldingSendsTable, heldCallsTable } from "./migration-v81-held-calls.js";
import { toolScopesBackfill, toolScopesTable } from "./migration-v82-tool-scopes.js";
import { builtToolEventsTable, builtToolLiveIndex, builtToolVersionsTable } from "./migration-v83-built-tools.js";
import { builtToolStepsTable, builtToolStopsTable, scheduleRunsTable, schedulesTable } from "./migration-v84-schedules.js";
import { connectionNotesTable, eventDeliveriesTable, eventHooksTable, trialRunsTable, trustChangesTable, trustSettingsTable, webhookCallsTable, holdSendsIntoTrust, dropConnectionsHoldingSends } from "./migration-v85-events-and-trials.js";
import { builtToolVersionsTableV86, copyBuiltToolVersions, dropBuiltToolVersions, renameBuiltToolVersions, trialKindColumn } from "./migration-v86-tool-folders.js";
import { copyTrialRuns, dropTrialRuns, renameTrialRuns, trialRunsTableV87 } from "./migration-v87-tool-screens.js";
import { copyEventDeliveries, dropEventDeliveries, eventDeliveriesTableV88, eventHooksAgentColumn, eventHooksExpiresColumn, harnessTokensTable, renameEventDeliveries, toolEventsByTool, toolEventsTable } from "./migration-v88-events-and-tokens.js";
import { approvalAnswersTable } from "./migration-v89-approval-answers.js"; import { oauthClientsTable } from "./migration-v94-oauth-clients.js"; import { webhookDeliveriesTable, webhookRoutesTable } from "./migration-v95-webhook-routes.js"; import { webhookCallsV96 } from "./migration-v96-hosted-webhook-calls.js";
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

const attachmentsWithExternalMcpTable = attachmentsCredentialDetachingTable
  .replace("CREATE TABLE attachments_v43", "CREATE TABLE attachments_v60")
  .replace(
    "delivery_mode IN ('auth_command', 'key_helper', 'native_credential_store', 'managed_credential_file')",
    "delivery_mode IN ('auth_command', 'key_helper', 'native_credential_store', 'managed_credential_file', 'one_time_bearer')",
  );
/** Rebuilds the closed model transport constraint without losing connections or catalogue rows. */
const modelConnectionsWithGeminiWireProfileTable = `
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
  {
    version: 55,
    statements: [
      "CREATE TEMP TABLE model_catalogue_v55 AS SELECT connection_id, connection_generation, operation_key, label, description, created_at FROM model_catalogue",
      modelConnectionsWithGeminiWireProfileTable,
      "INSERT INTO model_connections_v55 (connection_id, authority_id, provider, endpoint, label, enabled, generation, lifecycle_state, credential_kind, credential_locator, account_label, plan_id, plan_digest, created_at, updated_at, revision, model_key, eligibility_reason, eligibility_until, subscription_profile, wire_profile) SELECT connection_id, authority_id, provider, endpoint, label, enabled, generation, lifecycle_state, credential_kind, credential_locator, account_label, plan_id, plan_digest, created_at, updated_at, revision, model_key, eligibility_reason, eligibility_until, subscription_profile, wire_profile FROM model_connections",
      "DROP TABLE model_connections",
      "ALTER TABLE model_connections_v55 RENAME TO model_connections",
      "CREATE INDEX model_connections_endpoint ON model_connections (endpoint) WHERE lifecycle_state <> 'disconnected'",
      "CREATE UNIQUE INDEX model_connections_plan ON model_connections (plan_id)",
      "CREATE UNIQUE INDEX model_connections_locator ON model_connections (credential_locator) WHERE credential_locator IS NOT NULL",
      "CREATE UNIQUE INDEX model_connections_revision ON model_connections (revision) WHERE revision > 0",
      "CREATE INDEX model_connections_eligibility ON model_connections (eligibility_until) WHERE eligibility_until IS NOT NULL",
      "INSERT INTO model_catalogue (connection_id, connection_generation, operation_key, label, description, created_at) SELECT connection_id, connection_generation, operation_key, label, description, created_at FROM model_catalogue_v55",
      "DROP TABLE model_catalogue_v55",
    ],
  },
  {
    // Retain an honest recovery condition without retaining prompts, replies,
    // provider tokens, or another invocation ledger.
    version: 56,
    statements: ["ALTER TABLE channel_deliveries ADD COLUMN recovery_state TEXT NOT NULL DEFAULT 'idle' CHECK (recovery_state IN ('idle', 'provider_unavailable', 'inbound_invocation_uncertain', 'inbound_invocation_failed', 'outbound_delivery_uncertain', 'outbound_delivery_failed'))"],
  },
  {
    // This is a short-lived delivery retry payload, not another session or
    // transcript. It is cleared as soon as the provider has accepted it.
    version: 57,
    statements: ["ALTER TABLE channel_deliveries ADD COLUMN pending_outbound_json TEXT CHECK (pending_outbound_json IS NULL OR length(pending_outbound_json) BETWEEN 2 AND 16384)"],
  },
  {
    // Pending approval cancellation is a durable terminal fact, distinct from
    // denial and unavailable once any source effect can have begun.
    version: 58,
    statements: [
      invocationsWithCancellationTable,
      "INSERT INTO invocations_v58 (invocation_id, attachment_id, client_request_id, resource_address, catalogue_revision, input_digest, route_id, route_generation, selected_connection_id, selected_connection_generation, selected_upstream_model_id, model_attempts_json, request_inline, policy_context, parent_invocation_id, child_ordinal, lifecycle_state, continuation_id, continuation_kind, continuation_digest, continuation_prompt, approval_decision, result_inline, result_artifact_id, result_sha256, result_media_type, result_size, failure_reason, failure_message, reconciliation_id, effect_reason, created_at, updated_at, provider_effect_context, model_attempt_format) SELECT invocation_id, attachment_id, client_request_id, resource_address, catalogue_revision, input_digest, route_id, route_generation, selected_connection_id, selected_connection_generation, selected_upstream_model_id, model_attempts_json, request_inline, policy_context, parent_invocation_id, child_ordinal, lifecycle_state, continuation_id, continuation_kind, continuation_digest, continuation_prompt, approval_decision, result_inline, result_artifact_id, result_sha256, result_media_type, result_size, failure_reason, failure_message, reconciliation_id, effect_reason, created_at, updated_at, provider_effect_context, model_attempt_format FROM invocations",
      "DROP TABLE invocations",
      "ALTER TABLE invocations_v58 RENAME TO invocations",
      "CREATE INDEX invocations_state ON invocations (lifecycle_state)",
      "CREATE UNIQUE INDEX invocations_parent_ordinal ON invocations (parent_invocation_id, child_ordinal) WHERE parent_invocation_id IS NOT NULL",
      "CREATE UNIQUE INDEX invocations_continuation ON invocations (continuation_id) WHERE continuation_id IS NOT NULL",
    ],
  },
  {
    // Fan-out stays bounded per binding and quiet-hours policy remains a small
    // routing fact. Neither field stores a message, transcript or invocation.
    version: 59,
    statements: [
      "ALTER TABLE channel_deliveries ADD COLUMN all_fanout_limit INTEGER NOT NULL DEFAULT 5 CHECK (all_fanout_limit BETWEEN 1 AND 10)",
      "ALTER TABLE channel_deliveries ADD COLUMN quiet_hours_json TEXT NOT NULL DEFAULT '{\"status\":\"disabled\"}' CHECK (length(quiet_hours_json) BETWEEN 21 AND 512)",
      "DROP INDEX channel_deliveries_binding",
      "CREATE UNIQUE INDEX channel_deliveries_binding ON channel_deliveries (provider, connection_id, connection_generation, account_id, conversation_id, sender_id, agent_id) WHERE lifecycle_state = 'active'",
    ],
  },
  {
    // External MCP clients reuse the attachment generation and credential
    // lifecycle, with a one-time bearer returned only by the attach result.
    version: 60,
    statements: [
      attachmentsWithExternalMcpTable,
      "INSERT INTO attachments_v60 (attachment_id, agent_id, generation, lifecycle_state, binary_path, binary_version, config_path, source_digest, managed_digest, restore_digest, restore_bytes, model_canary, tool_canary, plan_id, plan_digest, created_at, updated_at, toolkit_id, verifier_digest, delivery_mode, managed_effect_digest, credential_binding_digest, predecessor_attachment_id, credential_model_key, credential_tool_key) SELECT attachment_id, agent_id, generation, lifecycle_state, binary_path, binary_version, config_path, source_digest, managed_digest, restore_digest, restore_bytes, model_canary, tool_canary, plan_id, plan_digest, created_at, updated_at, toolkit_id, verifier_digest, delivery_mode, managed_effect_digest, credential_binding_digest, predecessor_attachment_id, credential_model_key, credential_tool_key FROM attachments",
      "DROP TABLE attachments",
      "ALTER TABLE attachments_v60 RENAME TO attachments",
      "CREATE UNIQUE INDEX attachments_generation ON attachments (agent_id, generation)",
      "CREATE UNIQUE INDEX attachments_plan ON attachments (plan_id)",
      "CREATE UNIQUE INDEX attachments_live ON attachments (agent_id) WHERE lifecycle_state <> 'detached'",
    ],
  },
  {
    // Existing Conductor rows may have retained a federated catalogue page.
    // v61 has no schema DDL; its transaction replaces only those remote facts
    // with the same bounded receipt used by the current invocation owner.
    version: 61,
    statements: [],
  },
  // One random identity names this Connect installation to Enclavis, with no path or machine detail.
  { version: 62, statements: [connectInstallationTable] },
  { version: 63, statements: [modelsSwitchedOffTable] },
  // Usage reads model attempts and tool calls by ledger format and creation time.
  { version: 64, statements: ["CREATE INDEX invocations_usage ON invocations (model_attempt_format, created_at)"] },
  // The latest plan use and rate limits a provider reported, one reading per model connection.
  { version: 65, statements: [providerLimitReadingsTable] },
  // The workspaces the owner opened in the Harness Orchestration Pane, newest 30.
  { version: 66, statements: [workspacesTable] },
  // The copies an attach kept of the owner's files, so a refused rollback still says where they are after a restart.
  { version: 67, statements: ["ALTER TABLE attachments ADD COLUMN kept_copies TEXT CHECK (kept_copies IS NULL OR (json_valid(kept_copies) AND json_type(kept_copies) = 'array'))"] },
  // What stopped a rolled back attach test before the model was called, so a replayed answer says the same as the live one.
  { version: 68, statements: ["ALTER TABLE attachments ADD COLUMN canary_stop TEXT CHECK (canary_stop IS NULL OR (length(canary_stop) <= 128 AND json_valid(canary_stop) AND json_type(canary_stop) = 'object'))", "ALTER TABLE attachments ADD COLUMN canary_detail TEXT CHECK (canary_detail IS NULL OR (length(canary_detail) <= 262144 AND json_valid(canary_detail) AND json_type(canary_detail) = 'object'))"] },
  // Why an attempt ended before any test ran, so a replayed answer says the same as the live one.
  { version: 69, statements: ["ALTER TABLE attachments ADD COLUMN apply_failure TEXT CHECK (apply_failure IS NULL OR (length(apply_failure) <= 32768 AND json_valid(apply_failure) AND json_type(apply_failure) = 'object'))"] },
  // When Connect answered that the file changed while it checked and left it, so a replay after the file is back can say so.
  { version: 70, statements: ["ALTER TABLE attachments ADD COLUMN left_changed_at TEXT CHECK (left_changed_at IS NULL OR length(left_changed_at) <= 64)"] },
  // One record per Skill folder, so a copy can leave a folder an agent no longer writes to while its new copy lands in the one it does.
  { version: 71, statements: [
    packageProjectionReceiptsByFolderTable,
    packageProjectionIntentsByFolderTable,
    "INSERT INTO package_projection_receipts_v71 SELECT r.*, COALESCE((SELECT CASE WHEN length(json_extract(i.canonical_target_json, '$.canonicalTargetId')) = 64 THEN json_extract(i.canonical_target_json, '$.canonicalTargetId') END FROM package_projection_intents i WHERE i.installation_id = r.installation_id AND i.target_id = r.target_id AND i.contribution_id = r.contribution_id), '0000000000000000000000000000000000000000000000000000000000000000') FROM package_projection_receipts r",
    "INSERT INTO package_projection_intents_v71 SELECT i.*, COALESCE(CASE WHEN length(json_extract(i.canonical_target_json, '$.canonicalTargetId')) = 64 THEN json_extract(i.canonical_target_json, '$.canonicalTargetId') END, '0000000000000000000000000000000000000000000000000000000000000000') FROM package_projection_intents i",
    "DROP TABLE package_projection_receipts", "ALTER TABLE package_projection_receipts_v71 RENAME TO package_projection_receipts", "CREATE INDEX package_receipts_installation ON package_projection_receipts (installation_id)",
    "DROP TABLE package_projection_intents", "ALTER TABLE package_projection_intents_v71 RENAME TO package_projection_intents", "CREATE INDEX package_projection_intents_installation ON package_projection_intents (installation_id)",
  ] },
  // When Connect last asked each connection's upstream, so the owner can see how fresh a connection's state is.
  { version: 72, statements: ["CREATE TABLE connection_checks (connection_id TEXT NOT NULL PRIMARY KEY CHECK (length(connection_id) BETWEEN 1 AND 128), checked_at TEXT NOT NULL CHECK (length(checked_at) <= 64)) STRICT"] },
  // The harnesses an enabled Package had copies for when the owner turned it off, so turning it on again writes to those and no others.
  { version: 73, statements: ["CREATE TABLE package_target_choices (installation_id TEXT NOT NULL PRIMARY KEY REFERENCES package_installations (installation_id) ON DELETE CASCADE, agent_ids_json TEXT NOT NULL CHECK (length(agent_ids_json) BETWEEN 2 AND 65536), updated_at TEXT NOT NULL CHECK (length(updated_at) <= 64)) STRICT"] },
  // The Skills an approved attach still owes its harness, so a stop between the attach and the Skills does not lose them.
  { version: 74, statements: ["CREATE TABLE attach_skill_follow_ups (plan_id TEXT NOT NULL PRIMARY KEY CHECK (length(plan_id) BETWEEN 1 AND 128), agent_id TEXT NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 128), direction TEXT NOT NULL CHECK (direction IN ('add', 'remove')), skills_json TEXT NOT NULL CHECK (length(skills_json) <= 262144 AND json_valid(skills_json) AND json_type(skills_json) = 'array'), confirmation_context TEXT NOT NULL CHECK (length(confirmation_context) <= 512), created_at TEXT NOT NULL CHECK (length(created_at) <= 64)) STRICT"] },
  // A repair made at an attachment's own generation, recorded before the row or the file moves, with its answer once it ends.
  { version: 75, statements: ["CREATE TABLE attachment_repairs (plan_id TEXT NOT NULL PRIMARY KEY CHECK (length(plan_id) BETWEEN 1 AND 128), plan_digest TEXT NOT NULL CHECK (length(plan_digest) = 64), attachment_id TEXT NOT NULL CHECK (length(attachment_id) BETWEEN 1 AND 128), generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991), state TEXT NOT NULL CHECK (state IN ('staged', 'settled', 'repair_required')), before_json TEXT NOT NULL CHECK (length(before_json) <= 4194304 AND json_valid(before_json)), after_json TEXT NOT NULL CHECK (length(after_json) <= 4194304 AND json_valid(after_json)), source_bytes TEXT CHECK (source_bytes IS NULL OR length(source_bytes) <= 1048576), attempted INTEGER NOT NULL CHECK (attempted IN (0, 1)), result_json TEXT CHECK (result_json IS NULL OR (length(result_json) <= 65536 AND json_valid(result_json))), created_at TEXT NOT NULL CHECK (length(created_at) <= 64), settled_at TEXT CHECK (settled_at IS NULL OR length(settled_at) <= 64), CHECK ((state = 'staged') = (result_json IS NULL))) STRICT"] },
  // The state a Package was in before its staged change, so a rollback puts back that state and not a guess.
  { version: 76, statements: ["ALTER TABLE package_installations ADD COLUMN predecessor_lifecycle_state TEXT CHECK (predecessor_lifecycle_state IS NULL OR predecessor_lifecycle_state IN ('enabled', 'disabled', 'failed'))", "ALTER TABLE package_installations ADD COLUMN predecessor_desired_state TEXT CHECK (predecessor_desired_state IS NULL OR predecessor_desired_state IN ('enabled', 'disabled'))"] },
  // The kind of change a Package row staged, so recovery tells an uninstall from a disable or a change of harnesses.
  { version: 77, statements: ["ALTER TABLE package_installations ADD COLUMN staged_operation TEXT CHECK (staged_operation IS NULL OR staged_operation IN ('update', 'retarget', 'set_targets', 'enable', 'disable', 'uninstall'))"] },
  // How a connection's last check ended, so a provider that stopped answering does not read as ready.
  { version: 78, statements: ["ALTER TABLE connection_checks ADD COLUMN outcome TEXT CHECK (outcome IS NULL OR outcome IN ('answered', 'no_answer', 'credential_rejected'))"] },  // Whether the owner paused Connect, and the removals held for the undo window, so both hold across a restart.
  { version: 79, statements: [connectPauseTable, heldRemovalsTable] },
  // The calls the owner chose to always allow, and an Undo window for forgetting one.
  { version: 80, statements: [approvalRulesTable, ...heldRemovalsWithRulesStatements] },
  // The connections whose sends wait for an Undo, and the calls waiting now, so a hold survives a restart.
  { version: 81, statements: [connectionsHoldingSendsTable, heldCallsTable] },
  // Which tools of each connection a harness may use, and when it last used one, so an idle grant ends.
  { version: 82, statements: [toolScopesTable, toolScopesBackfill] },
  // Tools a harness built for itself, each version kept, and what happened to them; none runs until the owner makes it live.
  { version: 83, statements: [builtToolVersionsTable, builtToolLiveIndex, builtToolEventsTable] },
  // Built tools that run on a timetable, their runs, and the saved steps that let a stopped run go on without sending twice.
  { version: 84, statements: [schedulesTable, scheduleRunsTable, builtToolStepsTable, builtToolStopsTable] },
  // Trial runs from the review sheet, webhook calls that start a schedule, and addresses that receive signed events.
  { version: 85, statements: [trialRunsTable, webhookCallsTable, eventHooksTable, eventDeliveriesTable, connectionNotesTable, trustSettingsTable, trustChangesTable, holdSendsIntoTrust, dropConnectionsHoldingSends] },
  // A built tool becomes a folder with a message on each saved version, and a run by hand is marked as one.
  { version: 86, statements: [builtToolVersionsTableV86, copyBuiltToolVersions, dropBuiltToolVersions, renameBuiltToolVersions, builtToolLiveIndex, trialKindColumn] },
  // A run a tool's own screen started is marked as one.
  { version: 87, statements: [trialRunsTableV87, copyTrialRuns, dropTrialRuns, renameTrialRuns] },
  // Events a built tool sends, harness subscriptions to signed events, and named tokens for one harness.
  { version: 88, statements: [toolEventsTable, toolEventsByTool, eventHooksAgentColumn, eventHooksExpiresColumn, eventDeliveriesTableV88, copyEventDeliveries, dropEventDeliveries, renameEventDeliveries, harnessTokensTable] },
  { version: 89, statements: [approvalAnswersTable] },
  // "A yes needs your own click or key" is off unless the person turns it on; a yes kept from when it was on by default goes.
  { version: 90, statements: ["DELETE FROM trust_settings WHERE scope = 'home' AND key = 'press_for_yes' AND value_json = 'true'"] },
  { version: 91, statements: ["ALTER TABLE invocations ADD COLUMN connection_check INTEGER NOT NULL DEFAULT 0 CHECK (connection_check IN (0, 1))"] },
  { version: 92, statements: ["ALTER TABLE invocations ADD COLUMN upstream_ms INTEGER CHECK (upstream_ms IS NULL OR upstream_ms >= 0)"] },
  { version: 93, statements: ["ALTER TABLE schedules ADD COLUMN action_name TEXT CHECK (action_name IS NULL OR length(action_name) BETWEEN 1 AND 64)"] },
  { version: 94, statements: [oauthClientsTable] }, { version: 95, statements: [webhookRoutesTable, webhookDeliveriesTable] }, { version: 96, statements: [...webhookCallsV96] },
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
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const statement of step.statements) db.exec(statement);
      if (step.version === 47) rebuildCanaryCandidateProjection(db);
      if (step.version === 61) normalizeLegacyConductorHostedProjections(db);
      if (step.version === 62) db.prepare("INSERT INTO connect_installation (singleton, installation_identity) VALUES (1, ?)").run(randomBytes(32).toString("base64url"));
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
