/* Schema v27 to v44: agent installations, Toolkits, model routes, Package trust and attachment credentials. The C1 compatibility bridges replay statements from this span. */
import type { MigrationStep } from "./migrations.js";
import { maximumSafeInteger, attachmentsCredentialDetachingTable, invocationsWithToolkitPolicyTable, invocationsWithModelRouteTable, invocationsWithModelRouteV35Table, toolConnectionsTable, toolConnectionsTableWithPackageRef, toolCatalogueTable, attachmentsMcpOnlyWithToolkitTable, packageInstallationsTrustBindingTrigger, packageInstallationPredecessorTrustTable, packageInstallationPredecessorTrustBindingTrigger, packageInstallationPredecessorTrustImmutableTrigger, packageRevisionsTrustImmutableTrigger, artifactsTrustImmutableTrigger, agentInstallationsTable, toolkitGenerationsTable, modelRouteGenerationsTable } from "./migration-schema-definitions.js";

export const migrationsV27ToV44: readonly MigrationStep[] = [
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
];
