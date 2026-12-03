/* Schema v45 to v60: tool canary candidates, product state, channel deliveries and the model attempts in the invocation ledger. */
import type { MigrationStep } from "./migrations.js";
import { rebuildCanaryCandidateProjection } from "./tool-connection-store.js";
import { attachmentsWithExternalMcpTable, modelConnectionsWithGeminiWireProfileTable, invocationsWithCancellationTable, invocationsWithModelRouteRequestCapacityTable, toolCanaryCandidatesTable, toolCanaryCandidatesTableWithSourceBinding, channelDeliveriesTable, productStateGenerationsTable } from "./migration-schema-definitions.js";

export const migrationsV45ToV60: readonly MigrationStep[] = [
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
    after: (db) => rebuildCanaryCandidateProjection(db),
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
];
