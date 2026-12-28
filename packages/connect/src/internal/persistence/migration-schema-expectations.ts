import { DatabaseSync } from "node:sqlite";
import { maximumSafeInteger, invocationsTable, invocationsWithConductorChildrenTable, invocationsWithApprovalTable, invocationsWithToolkitPolicyTable, invocationsWithModelRouteRequestCapacityTable, invocationsWithModelRouteTable, invocationsWithModelRouteV35Table, modelConnectionsTable, modelConnectionsRevision, toolConnectionsTable, toolConnectionsTableWithPackageRef, toolCatalogueTable, toolCanaryCandidatesTable, toolCanaryCandidatesTableWithSourceBinding, modelCatalogueTable, attachmentsTable, attachmentsModelFirstTable, attachmentsMcpOnlyWithToolkitTable, artifactsTable, oauthOperationsTable, packageRevisionsTable, packageInstallationsTable, packageInstallationsTrustBindingTrigger, packageInstallationPredecessorTrustTable, packageInstallationPredecessorTrustBindingTrigger, packageInstallationPredecessorTrustImmutableTrigger, packageProjectionReceiptsTable, packageRevisionFilesTable, packageProjectionIntentsTable, packageRevisionsTrustImmutableTrigger, artifactsTrustImmutableTrigger, agentInstallationsTable, invocationsWithArtifactsTable, disconnectedRowsFreeTheirUpstream, toolkitGenerationsTable, modelRouteGenerationsTable, channelDeliveriesTable } from "./migration-schema-definitions.js";
import { workspacesColumns } from "./migration-v66-workspaces.js";
import { connectPauseColumns, heldRemovalsColumns } from "./migration-v79-pause-and-holds.js";
import { approvalRulesColumns } from "./migration-v80-approval-rules.js";
import { connectionsHoldingSendsColumns, heldCallsColumns } from "./migration-v81-held-calls.js";
import { toolScopesColumns } from "./migration-v82-tool-scopes.js";
import { builtToolEventsColumns, builtToolLiveIndexExpectation, builtToolVersionsColumns } from "./migration-v83-built-tools.js";
import { builtToolStepsColumns, builtToolStopsColumns, scheduleRunsColumns, schedulesColumns } from "./migration-v84-schedules.js";
import { builtToolVersionsColumnsV86, trialRunsColumnsV86 } from "./migration-v86-tool-folders.js";
import { eventHooksColumnsV88, harnessTokensColumns, toolEventsColumns, toolEventsIndexExpectation } from "./migration-v88-events-and-tokens.js";
import { scheduleIndexExpectations } from "./migration-v99-schedule-runs-from.js";
import { eventDeliveryIndexExpectation } from "./migration-v100-event-deliveries-due.js";
import { modelRouteAffinityColumns, modelRouteAffinityIndexExpectation } from "./migration-v102-model-route-affinity.js";
import { modelPricesColumns, pricedAttemptsColumns, pricedAttemptsInsertTrigger, pricedAttemptsUpdateTrigger } from "./migration-v103-model-prices.js";
import { memoryItemsColumns, memorySessionsColumns, memoryStateColumns, memoryTurnsColumns } from "./migration-v106-memory.js";
import { memoryBackfillColumns, memoryBackfillSourcesColumns } from "./migration-v107-memory-backfill.js";
import { modelHoldsColumns } from "./migration-v110-model-holds.js";
import { skillLibraryColumns, skillSourcesColumns } from "./migration-v113-skill-library.js";
import { modelDebugRecordsColumns, modelDebugWindowsColumns } from "./migration-v114-connection-rules.js";
import { mailboxTriggers } from "./migration-v138-mail.js";
import { brainObservedColumns, memoryChangeTriggers, memoryChangesColumns } from "./migration-v140-brain-sync.js";
import { keyUsesColumns, keyUsesTriggers } from "./migration-v141-key-uses.js";
import { brainSourceItemsColumns, brainSourceItemsKept, brainSourcesColumns } from "./migration-v142-brain-sources.js";
import { memoryReflectedColumns } from "./migration-v143-memory-reflected.js";
import { keptTurnTriggers, memoryChangesV145Columns, memoryItemsRemovedV145, memoryItemsSyncColumns, memoryItemsSyncedIndex, memoryKeptTurnsColumns } from "./migration-v145-brain-turns.js";
import { brainSourceItemsTurnIndex, brainSourceItemsV146Columns, memoryChangesV146Columns } from "./migration-v146-brain-source-ops.js";
import { brainSourceItemsV147Columns, brainSourcesV147Columns } from "./migration-v147-brain-source-progress.js";
import { projectChoicesColumns, projectScopesColumns, projectsColumns } from "./migration-v116-projects.js";
import { builtToolVersionsColumnsV117, npmPackagesColumns } from "./migration-v117-tool-packages.js";
import { agentFeedbackColumns, approvalAnswersV119Columns, pairedDevicesV119Columns, projectScopesV119Columns, setOwnerKeysColumns, skillLibraryEventsColumns, toolInputRulesColumns, toolkitAgentApprovalsColumns } from "./migration-v119-governance.js";
import { teamSsoColumns, teamSsoIdentitiesColumns, teamSsoInvitesColumns } from "./migration-v120-team-sso.js";
import { reportEventsColumns, reportSettingsColumns, reportsColumns } from "./migration-v121-reports.js";
import { lanDashboardColumns, lanDevicesColumns } from "./migration-v123-lan-dashboard.js";
import { approvalRulesEndedColumns } from "./migration-v124-approval-rules-ended.js";
import { loginChoicesColumns, loginVaultColumns } from "./migration-v125-logins.js";
import { loginGrantsColumns, loginRequestsForgetTrigger } from "./migration-v126-login-grants.js";
import { loginItemsColumns } from "./migration-v127-login-items.js";
import { harnessUpdateEventsColumns, harnessUpdatesColumns } from "./migration-v129-harness-updates.js";
import { programCodeForgetTrigger } from "./migration-v130-program-code-forget.js";
import { pairedDevicesV133Columns, phoneActionsColumns, phoneActionsNoDeleteTrigger, phoneActionsNoUpdateTrigger, phonePasskeysColumns, phoneRemoteColumns } from "./migration-v133-phone-remote.js";
import { billedAttemptsColumns, billedAttemptsInsertTrigger, billedAttemptsUpdateTrigger } from "./migration-v104-attempt-billing.js";
import { approvalAnswersColumns } from "./migration-v89-approval-answers.js";
import { oauthClientsColumns } from "./migration-v94-oauth-clients.js";
import { importedSetsColumns, pairedDevicesColumns, reachIdentityColumns } from "./migration-v115-reach.js";
import { teamApprovalAnswersColumns, teamApprovalRulesColumns, teamClientKeysColumns, teamConnectionOwnersColumns, teamMembersColumns, teamSetSeenColumns, teamSetsColumns, teamToolkitsColumns, teamTrustedOwnersColumns } from "./migration-v118-team.js";
import { webhookDeliveriesColumns, webhookRoutesColumns } from "./migration-v95-webhook-routes.js";
import { invocationRequestsColumns } from "./migration-v97-invocation-requests.js";
import { invocationAttemptsColumns, invocationAttemptsInsertTrigger, invocationAttemptsUpdateTrigger } from "./migration-v98-invocation-attempts.js";
import { connectionNotesColumns, eventDeliveriesColumns, eventHooksColumns, trialRunsColumns, trustChangesColumns, trustSettingsColumns, webhookCallsColumns } from "./migration-v85-events-and-trials.js";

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
const channelDeliveryColumnsWithRecovery: readonly string[] = [...channelDeliveryColumns, "recovery_state"];
const channelDeliveryColumnsWithRecoveryPayload: readonly string[] = [...channelDeliveryColumnsWithRecovery, "pending_outbound_json"];
const channelDeliveryColumnsWithRouting: readonly string[] = [...channelDeliveryColumnsWithRecoveryPayload, "all_fanout_limit", "quiet_hours_json"];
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
const currentIndexesWithChannelFanout: readonly IndexExpectation[] = currentIndexesWithChannels.map((index) => index.name === "channel_deliveries_binding" ? { ...index, columns: [...index.columns, "agent_id"] } : index);
const currentPackageTrustTriggers: readonly TriggerExpectation[] = [
  { name: "package_installations_trust_binding", table: "package_installations", statement: packageInstallationsTrustBindingTrigger },
  { name: "package_revisions_trust_immutable", table: "package_revisions", statement: packageRevisionsTrustImmutableTrigger },
  { name: "artifacts_trust_immutable", table: "artifacts", statement: artifactsTrustImmutableTrigger },
];
const currentPackageTrustTriggersWithPredecessor: readonly TriggerExpectation[] = [...currentPackageTrustTriggers, { name: "package_installation_predecessor_trust_binding", table: "package_installation_predecessor_trust", statement: packageInstallationPredecessorTrustBindingTrigger }, { name: "package_installation_predecessor_trust_immutable", table: "package_installation_predecessor_trust", statement: packageInstallationPredecessorTrustImmutableTrigger }];

const v66Expectation: SchemaExpectation = { version: 66, tables: [...currentTablesWithModelAttemptFormat.map((table) => table.name === "channel_deliveries" ? { ...table, columns: channelDeliveryColumnsWithRouting } : table), { name: "connect_installation", columns: ["singleton", "installation_identity"] }, { name: "models_switched_off", columns: ["connection_id", "operation_key", "switched_at"] }, { name: "provider_limit_readings", columns: ["connection_id", "generation", "read_at", "windows_json"] }, { name: "workspaces", columns: [...workspacesColumns] }], indexes: [...currentIndexesWithChannelFanout, { name: "invocations_usage", table: "invocations", columns: ["model_attempt_format", "created_at"], unique: false, where: undefined }], triggers: currentPackageTrustTriggersWithPredecessor };
const v71Expectation: SchemaExpectation = { ...v66Expectation, version: 71, tables: v66Expectation.tables.map((table) => table.name === "attachments" ? { ...table, columns: [...table.columns, "kept_copies", "canary_stop", "canary_detail", "apply_failure", "left_changed_at"] } : table.name === "package_projection_receipts" || table.name === "package_projection_intents" ? { ...table, columns: [...table.columns, "canonical_target_id"] } : table) };
const v75Expectation: SchemaExpectation = { ...v71Expectation, version: 75, tables: [...v71Expectation.tables, { name: "connection_checks", columns: ["connection_id", "checked_at"] }, { name: "package_target_choices", columns: ["installation_id", "agent_ids_json", "updated_at"] }, { name: "attach_skill_follow_ups", columns: ["plan_id", "agent_id", "direction", "skills_json", "confirmation_context", "created_at"] }, { name: "attachment_repairs", columns: ["plan_id", "plan_digest", "attachment_id", "generation", "state", "before_json", "after_json", "source_bytes", "attempted", "result_json", "created_at", "settled_at"] }] };
const v76Expectation: SchemaExpectation = { ...v75Expectation, version: 76, tables: v75Expectation.tables.map((table) => table.name === "package_installations" ? { ...table, columns: [...table.columns, "predecessor_lifecycle_state", "predecessor_desired_state"] } : table) };
const v77Expectation: SchemaExpectation = { ...v76Expectation, version: 77, tables: v76Expectation.tables.map((table) => table.name === "package_installations" ? { ...table, columns: [...table.columns, "staged_operation"] } : table) };
const v78Expectation: SchemaExpectation = { ...v77Expectation, version: 78, tables: v77Expectation.tables.map((table) => table.name === "connection_checks" ? { ...table, columns: [...table.columns, "outcome"] } : table) };
const v79Expectation: SchemaExpectation = { ...v78Expectation, version: 79, tables: [...v78Expectation.tables, { name: "connect_pause", columns: [...connectPauseColumns] }, { name: "held_removals", columns: [...heldRemovalsColumns] }] };
const v80Expectation: SchemaExpectation = { ...v79Expectation, version: 80, tables: [...v79Expectation.tables, { name: "approval_rules", columns: [...approvalRulesColumns] }] };
const v81Expectation: SchemaExpectation = { ...v80Expectation, version: 81, tables: [...v80Expectation.tables, { name: "connections_holding_sends", columns: [...connectionsHoldingSendsColumns] }, { name: "held_calls", columns: [...heldCallsColumns] }] };
const v82Expectation: SchemaExpectation = { ...v81Expectation, version: 82, tables: [...v81Expectation.tables, { name: "tool_scopes", columns: [...toolScopesColumns] }] };
const v83Expectation: SchemaExpectation = { ...v82Expectation, version: 83, tables: [...v82Expectation.tables, { name: "built_tool_versions", columns: [...builtToolVersionsColumns] }, { name: "built_tool_events", columns: [...builtToolEventsColumns] }], indexes: [...v82Expectation.indexes, { ...builtToolLiveIndexExpectation, columns: [...builtToolLiveIndexExpectation.columns] }] };
const v84Expectation: SchemaExpectation = { ...v83Expectation, version: 84, tables: [...v83Expectation.tables, { name: "schedules", columns: [...schedulesColumns] }, { name: "schedule_runs", columns: [...scheduleRunsColumns] }, { name: "built_tool_steps", columns: [...builtToolStepsColumns] }, { name: "built_tool_stops", columns: [...builtToolStopsColumns] }] };
const v85Expectation: SchemaExpectation = { ...v84Expectation, version: 85, tables: [...v84Expectation.tables.filter((table) => table.name !== "connections_holding_sends"), { name: "trial_runs", columns: [...trialRunsColumns] }, { name: "webhook_calls", columns: [...webhookCallsColumns] }, { name: "event_hooks", columns: [...eventHooksColumns] }, { name: "event_deliveries", columns: [...eventDeliveriesColumns] }, { name: "connection_notes", columns: [...connectionNotesColumns] }, { name: "trust_settings", columns: [...trustSettingsColumns] }, { name: "trust_changes", columns: [...trustChangesColumns] }] };
const v86Expectation: SchemaExpectation = { ...v85Expectation, version: 86, tables: v85Expectation.tables.map((table) => table.name === "built_tool_versions" ? { name: table.name, columns: [...builtToolVersionsColumnsV86] } : table.name === "trial_runs" ? { name: table.name, columns: [...trialRunsColumnsV86] } : table) };
const v87Expectation: SchemaExpectation = { ...v86Expectation, version: 87 };
const v88Expectation: SchemaExpectation = { ...v87Expectation, version: 88, tables: [...v87Expectation.tables.map((table) => table.name === "event_hooks" ? { name: table.name, columns: [...eventHooksColumnsV88] } : table), { name: "tool_events", columns: [...toolEventsColumns] }, { name: "harness_tokens", columns: [...harnessTokensColumns] }], indexes: [...v87Expectation.indexes, { ...toolEventsIndexExpectation, columns: [...toolEventsIndexExpectation.columns] }] };
const v89Expectation: SchemaExpectation = { ...v88Expectation, version: 89, tables: [...v88Expectation.tables, { name: "approval_answers", columns: [...approvalAnswersColumns] }] };
const v90Expectation: SchemaExpectation = { ...v89Expectation, version: 90 };
const v91Expectation: SchemaExpectation = { ...v90Expectation, version: 91, tables: v90Expectation.tables.map((table) => table.name === "invocations" ? { ...table, columns: [...table.columns, "connection_check"] } : table) };
const v92Expectation: SchemaExpectation = { ...v91Expectation, version: 92, tables: v91Expectation.tables.map((table) => table.name === "invocations" ? { ...table, columns: [...table.columns, "upstream_ms"] } : table) };
const v93Expectation: SchemaExpectation = { ...v92Expectation, version: 93, tables: v92Expectation.tables.map((table) => table.name === "schedules" ? { ...table, columns: [...table.columns, "action_name"] } : table) };
const v94Expectation: SchemaExpectation = { ...v93Expectation, version: 94, tables: [...v93Expectation.tables, { name: "oauth_clients", columns: [...oauthClientsColumns] }] };
const v95Expectation: SchemaExpectation = { ...v94Expectation, version: 95, tables: [...v94Expectation.tables, { name: "webhook_routes", columns: [...webhookRoutesColumns] }, { name: "webhook_deliveries", columns: [...webhookDeliveriesColumns] }] };
const v96Expectation: SchemaExpectation = { ...v95Expectation, version: 96 };
const v97Expectation: SchemaExpectation = { ...v96Expectation, version: 97, tables: [...v96Expectation.tables.map((table) => table.name === "invocations" ? { ...table, columns: table.columns.filter((column) => column !== "request_inline") } : table), { name: "invocation_requests", columns: [...invocationRequestsColumns] }] };
const v98Expectation: SchemaExpectation = { ...v97Expectation, version: 98, tables: [...v97Expectation.tables, { name: "invocation_attempts", columns: [...invocationAttemptsColumns] }, { name: "invocation_attempts_unreadable", columns: ["invocation_id"] }], triggers: [...(v97Expectation.triggers ?? []), { name: "invocation_attempts_insert", table: "invocations", statement: invocationAttemptsInsertTrigger }, { name: "invocation_attempts_update", table: "invocations", statement: invocationAttemptsUpdateTrigger }] };
const v99Expectation: SchemaExpectation = { ...v98Expectation, version: 99, tables: v98Expectation.tables.map((table) => table.name === "schedules" ? { ...table, columns: [...table.columns, "runs_from"] } : table), indexes: [...v98Expectation.indexes, ...scheduleIndexExpectations.map((index) => ({ ...index, columns: [...index.columns] }))] };
const v100Expectation: SchemaExpectation = { ...v99Expectation, version: 100, indexes: [...v99Expectation.indexes, { ...eventDeliveryIndexExpectation, columns: [...eventDeliveryIndexExpectation.columns] }] };
const v101Expectation: SchemaExpectation = { ...v100Expectation, version: 101, tables: v100Expectation.tables.map((table) => table.name === "model_connections" ? { ...table, columns: [...table.columns, "outbound_proxy"] } : table) };
const v102Expectation: SchemaExpectation = { ...v101Expectation, version: 102, tables: [...v101Expectation.tables, { name: "model_route_affinity", columns: [...modelRouteAffinityColumns] }], indexes: [...v101Expectation.indexes, { ...modelRouteAffinityIndexExpectation, columns: [...modelRouteAffinityIndexExpectation.columns] }] };
const v103Expectation: SchemaExpectation = { ...v102Expectation, version: 103, tables: [...v102Expectation.tables.map((table) => table.name === "invocation_attempts" ? { ...table, columns: [...pricedAttemptsColumns] } : table), { name: "model_prices", columns: [...modelPricesColumns] }], triggers: [...(v102Expectation.triggers ?? []).filter((trigger) => trigger.name !== "invocation_attempts_insert" && trigger.name !== "invocation_attempts_update"), { name: "invocation_attempts_insert", table: "invocations", statement: pricedAttemptsInsertTrigger }, { name: "invocation_attempts_update", table: "invocations", statement: pricedAttemptsUpdateTrigger }] };
const v104Expectation: SchemaExpectation = { ...v103Expectation, version: 104, tables: v103Expectation.tables.map((table) => table.name === "invocation_attempts" ? { ...table, columns: [...billedAttemptsColumns] } : table), triggers: [...(v103Expectation.triggers ?? []).filter((trigger) => trigger.name !== "invocation_attempts_insert" && trigger.name !== "invocation_attempts_update"), { name: "invocation_attempts_insert", table: "invocations", statement: billedAttemptsInsertTrigger }, { name: "invocation_attempts_update", table: "invocations", statement: billedAttemptsUpdateTrigger }] };
const v105Expectation: SchemaExpectation = { ...v104Expectation, version: 105, tables: v104Expectation.tables.map((table) => table.name === "provider_limit_readings" ? { ...table, columns: [...table.columns, "source", "plan"] } : table) };
const v106Expectation: SchemaExpectation = { ...v105Expectation, version: 106, tables: [...v105Expectation.tables, { name: "memory_turns", columns: [...memoryTurnsColumns] }, { name: "memory_items", columns: [...memoryItemsColumns] }, { name: "memory_sessions", columns: [...memorySessionsColumns] }, { name: "memory_state", columns: [...memoryStateColumns] }] };
const v107Expectation: SchemaExpectation = { ...v106Expectation, version: 107, tables: [...v106Expectation.tables.map((table) => table.name === "memory_sessions" ? { ...table, columns: [...table.columns, "first_seen_at"] } : table), { name: "memory_backfill", columns: [...memoryBackfillColumns] }, { name: "memory_backfill_sources", columns: [...memoryBackfillSourcesColumns] }] };
const v108Expectation: SchemaExpectation = { ...v107Expectation, version: 108, tables: v107Expectation.tables.map((table) => table.name === "memory_backfill_sources" ? { ...table, columns: [...table.columns, "in_run"] } : table) };
const v109Expectation: SchemaExpectation = { ...v108Expectation, version: 109 };
const v110Expectation: SchemaExpectation = { ...v109Expectation, version: 110, tables: [...v109Expectation.tables, { name: "model_holds", columns: [...modelHoldsColumns] }] };
const v111Expectation: SchemaExpectation = { ...v110Expectation, version: 111, tables: v110Expectation.tables.map((table) => table.name === "tool_connections" ? { ...table, columns: [...table.columns, "server"] } : table) };
const v112Expectation: SchemaExpectation = { ...v111Expectation, version: 112 };
const v113Expectation: SchemaExpectation = { ...v112Expectation, version: 113, tables: [...v112Expectation.tables, { name: "skill_sources", columns: [...skillSourcesColumns] }, { name: "skill_library", columns: [...skillLibraryColumns] }] };
const v114Expectation: SchemaExpectation = { ...v113Expectation, version: 114, tables: [...v113Expectation.tables.map((table) => table.name === "model_connections" ? { ...table, columns: [...table.columns, "connection_rules"] } : table), { name: "model_debug_windows", columns: [...modelDebugWindowsColumns] }, { name: "model_debug_records", columns: [...modelDebugRecordsColumns] }], indexes: [...v113Expectation.indexes, { name: "model_debug_records_connection", table: "model_debug_records", columns: ["connection_id", "record_id"], unique: false, where: undefined }] };
const v115Expectation: SchemaExpectation = { ...v114Expectation, version: 115, tables: [...v114Expectation.tables, { name: "paired_devices", columns: [...pairedDevicesColumns] }, { name: "reach_identity", columns: [...reachIdentityColumns] }, { name: "imported_sets", columns: [...importedSetsColumns] }] };
const v116Expectation: SchemaExpectation = { ...v115Expectation, version: 116, tables: [...v115Expectation.tables, { name: "projects", columns: [...projectsColumns] }, { name: "project_scopes", columns: [...projectScopesColumns] }, { name: "project_connection_choices", columns: [...projectChoicesColumns] }] };
const v117Expectation: SchemaExpectation = { ...v116Expectation, version: 117, tables: [...v116Expectation.tables.map((table) => table.name === "built_tool_versions" ? { name: table.name, columns: [...builtToolVersionsColumnsV117] } : table), { name: "npm_packages", columns: [...npmPackagesColumns] }] };
const v118Expectation: SchemaExpectation = { ...v117Expectation, version: 118, tables: [...v117Expectation.tables, ...([["team_members", teamMembersColumns], ["team_connection_owners", teamConnectionOwnersColumns], ["team_client_keys", teamClientKeysColumns], ["team_toolkits", teamToolkitsColumns], ["team_approval_rules", teamApprovalRulesColumns], ["team_approval_answers", teamApprovalAnswersColumns], ["team_trusted_owners", teamTrustedOwnersColumns], ["team_sets", teamSetsColumns], ["team_set_seen", teamSetSeenColumns]] as const).map(([name, columns]) => ({ name, columns: [...columns] }))] };
const v119Replaced: Record<string, readonly string[]> = { paired_devices: pairedDevicesV119Columns, approval_answers: approvalAnswersV119Columns, project_scopes: projectScopesV119Columns };
const v119Expectation: SchemaExpectation = { ...v118Expectation, version: 119, tables: [...v118Expectation.tables.map((table) => v119Replaced[table.name] === undefined ? table : { name: table.name, columns: [...v119Replaced[table.name]] }), { name: "tool_input_rules", columns: [...toolInputRulesColumns] }, { name: "toolkit_agent_approvals", columns: [...toolkitAgentApprovalsColumns] }, { name: "agent_feedback", columns: [...agentFeedbackColumns] }, { name: "skill_library_events", columns: [...skillLibraryEventsColumns] }, { name: "set_owner_keys", columns: [...setOwnerKeysColumns] }] };
const v120Expectation: SchemaExpectation = { ...v119Expectation, version: 120, tables: [...v119Expectation.tables, { name: "team_sso", columns: [...teamSsoColumns] }, { name: "team_sso_identities", columns: [...teamSsoIdentitiesColumns] }, { name: "team_sso_invites", columns: [...teamSsoInvitesColumns] }] };
const v121Expectation: SchemaExpectation = { ...v120Expectation, version: 121, tables: [...v120Expectation.tables, { name: "reports", columns: [...reportsColumns] }, { name: "report_events", columns: [...reportEventsColumns] }, { name: "report_settings", columns: [...reportSettingsColumns] }] };
const v122Expectation: SchemaExpectation = { ...v121Expectation, version: 122, tables: v121Expectation.tables.map((table) => table.name === "schedules" ? { ...table, columns: [...table.columns, "script_code", "script_tools", "state_json", "wake_folder", "wake_writes"] } : table.name === "schedule_runs" ? { ...table, columns: [...table.columns, "outcome"] } : table) };
const v123Expectation: SchemaExpectation = { ...v122Expectation, version: 123, tables: [...v122Expectation.tables, { name: "lan_dashboard", columns: [...lanDashboardColumns] }, { name: "lan_devices", columns: [...lanDevicesColumns] }] };
const v124Expectation: SchemaExpectation = { ...v123Expectation, version: 124, tables: [...v123Expectation.tables, { name: "approval_rules_ended", columns: [...approvalRulesEndedColumns] }] };
const v125Expectation: SchemaExpectation = { ...v124Expectation, version: 125, tables: [...v124Expectation.tables, { name: "login_vault", columns: [...loginVaultColumns] }, { name: "login_choices", columns: [...loginChoicesColumns] }] };
const v126Expectation: SchemaExpectation = { ...v125Expectation, version: 126, tables: [...v125Expectation.tables.filter((table) => table.name !== "login_choices"), { name: "login_grants", columns: [...loginGrantsColumns] }], triggers: [...(v125Expectation.triggers ?? []), { name: "login_requests_forget", table: "invocations", statement: loginRequestsForgetTrigger }] };
const v127Expectation: SchemaExpectation = { ...v126Expectation, version: 127, tables: [...v126Expectation.tables, { name: "login_items", columns: [...loginItemsColumns] }] };
const v128Expectation: SchemaExpectation = { ...v127Expectation, version: 128, tables: [...v127Expectation.tables, { name: "session_projects", columns: ["project"] }, { name: "session_reads", columns: ["seq", "at", "attachment", "agent", "action", "label", "refused"] }] };
const v129Expectation: SchemaExpectation = { ...v128Expectation, version: 129, tables: [...v128Expectation.tables, { name: "harness_updates", columns: [...harnessUpdatesColumns] }, { name: "harness_update_events", columns: [...harnessUpdateEventsColumns] }] };
const v130Expectation: SchemaExpectation = { ...v129Expectation, version: 130, triggers: [...(v129Expectation.triggers ?? []), { name: "program_code_forget", table: "invocations", statement: programCodeForgetTrigger }] };
const v131Expectation: SchemaExpectation = { ...v130Expectation, version: 131, tables: v130Expectation.tables.map((table) => table.name === "harness_tokens" ? { ...table, columns: [...table.columns, "models_json"] } : table) };
// v132 rebuilds approval_answers and webhook_routes with the same columns, so only the version moves.
const v132Expectation: SchemaExpectation = { ...v131Expectation, version: 132 };
const v133Expectation: SchemaExpectation = { ...v132Expectation, version: 133, tables: [...v132Expectation.tables.map((table) => table.name === "paired_devices" ? { name: table.name, columns: [...pairedDevicesV133Columns] } : table), { name: "phone_remote", columns: [...phoneRemoteColumns] }, { name: "phone_actions", columns: [...phoneActionsColumns] }, { name: "phone_passkeys", columns: [...phonePasskeysColumns] }], triggers: [...(v132Expectation.triggers ?? []), { name: "phone_actions_no_update", table: "phone_actions", statement: phoneActionsNoUpdateTrigger }, { name: "phone_actions_no_delete", table: "phone_actions", statement: phoneActionsNoDeleteTrigger }] };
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
  { version: 55, tables: currentTablesWithModelAttemptFormat, indexes: currentIndexesWithChannels, triggers: currentPackageTrustTriggersWithPredecessor },
  { version: 56, tables: currentTablesWithModelAttemptFormat.map((table) => table.name === "channel_deliveries" ? { ...table, columns: channelDeliveryColumnsWithRecovery } : table), indexes: currentIndexesWithChannels, triggers: currentPackageTrustTriggersWithPredecessor },
  { version: 57, tables: currentTablesWithModelAttemptFormat.map((table) => table.name === "channel_deliveries" ? { ...table, columns: channelDeliveryColumnsWithRecoveryPayload } : table), indexes: currentIndexesWithChannels, triggers: currentPackageTrustTriggersWithPredecessor },
  { version: 58, tables: currentTablesWithModelAttemptFormat.map((table) => table.name === "channel_deliveries" ? { ...table, columns: channelDeliveryColumnsWithRecoveryPayload } : table), indexes: currentIndexesWithChannels, triggers: currentPackageTrustTriggersWithPredecessor },
  { version: 59, tables: currentTablesWithModelAttemptFormat.map((table) => table.name === "channel_deliveries" ? { ...table, columns: channelDeliveryColumnsWithRouting } : table), indexes: currentIndexesWithChannelFanout, triggers: currentPackageTrustTriggersWithPredecessor },
  { version: 60, tables: currentTablesWithModelAttemptFormat.map((table) => table.name === "channel_deliveries" ? { ...table, columns: channelDeliveryColumnsWithRouting } : table), indexes: currentIndexesWithChannelFanout, triggers: currentPackageTrustTriggersWithPredecessor },
  { version: 61, tables: currentTablesWithModelAttemptFormat.map((table) => table.name === "channel_deliveries" ? { ...table, columns: channelDeliveryColumnsWithRouting } : table), indexes: currentIndexesWithChannelFanout, triggers: currentPackageTrustTriggersWithPredecessor },
  { version: 62, tables: [...currentTablesWithModelAttemptFormat.map((table) => table.name === "channel_deliveries" ? { ...table, columns: channelDeliveryColumnsWithRouting } : table), { name: "connect_installation", columns: ["singleton", "installation_identity"] }], indexes: currentIndexesWithChannelFanout, triggers: currentPackageTrustTriggersWithPredecessor },
  { version: 63, tables: [...currentTablesWithModelAttemptFormat.map((table) => table.name === "channel_deliveries" ? { ...table, columns: channelDeliveryColumnsWithRouting } : table), { name: "connect_installation", columns: ["singleton", "installation_identity"] }, { name: "models_switched_off", columns: ["connection_id", "operation_key", "switched_at"] }], indexes: currentIndexesWithChannelFanout, triggers: currentPackageTrustTriggersWithPredecessor },
  { version: 64, tables: [...currentTablesWithModelAttemptFormat.map((table) => table.name === "channel_deliveries" ? { ...table, columns: channelDeliveryColumnsWithRouting } : table), { name: "connect_installation", columns: ["singleton", "installation_identity"] }, { name: "models_switched_off", columns: ["connection_id", "operation_key", "switched_at"] }], indexes: [...currentIndexesWithChannelFanout, { name: "invocations_usage", table: "invocations", columns: ["model_attempt_format", "created_at"], unique: false, where: undefined }], triggers: currentPackageTrustTriggersWithPredecessor },
  { version: 65, tables: [...currentTablesWithModelAttemptFormat.map((table) => table.name === "channel_deliveries" ? { ...table, columns: channelDeliveryColumnsWithRouting } : table), { name: "connect_installation", columns: ["singleton", "installation_identity"] }, { name: "models_switched_off", columns: ["connection_id", "operation_key", "switched_at"] }, { name: "provider_limit_readings", columns: ["connection_id", "generation", "read_at", "windows_json"] }], indexes: [...currentIndexesWithChannelFanout, { name: "invocations_usage", table: "invocations", columns: ["model_attempt_format", "created_at"], unique: false, where: undefined }], triggers: currentPackageTrustTriggersWithPredecessor },
  v66Expectation,
  { ...v66Expectation, version: 67, tables: v66Expectation.tables.map((table) => table.name === "attachments" ? { ...table, columns: [...table.columns, "kept_copies"] } : table) },
  { ...v66Expectation, version: 68, tables: v66Expectation.tables.map((table) => table.name === "attachments" ? { ...table, columns: [...table.columns, "kept_copies", "canary_stop", "canary_detail"] } : table) },
  { ...v66Expectation, version: 69, tables: v66Expectation.tables.map((table) => table.name === "attachments" ? { ...table, columns: [...table.columns, "kept_copies", "canary_stop", "canary_detail", "apply_failure"] } : table) },
  { ...v66Expectation, version: 70, tables: v66Expectation.tables.map((table) => table.name === "attachments" ? { ...table, columns: [...table.columns, "kept_copies", "canary_stop", "canary_detail", "apply_failure", "left_changed_at"] } : table) },
  v71Expectation,
  { ...v71Expectation, version: 72, tables: [...v71Expectation.tables, { name: "connection_checks", columns: ["connection_id", "checked_at"] }] },
  { ...v71Expectation, version: 73, tables: [...v71Expectation.tables, { name: "connection_checks", columns: ["connection_id", "checked_at"] }, { name: "package_target_choices", columns: ["installation_id", "agent_ids_json", "updated_at"] }] },
  { ...v71Expectation, version: 74, tables: [...v71Expectation.tables, { name: "connection_checks", columns: ["connection_id", "checked_at"] }, { name: "package_target_choices", columns: ["installation_id", "agent_ids_json", "updated_at"] }, { name: "attach_skill_follow_ups", columns: ["plan_id", "agent_id", "direction", "skills_json", "confirmation_context", "created_at"] }] },
  v75Expectation,
  v76Expectation,
  v77Expectation,
  v78Expectation,
  v79Expectation,
  v80Expectation,
  v81Expectation,
  v82Expectation,
  v83Expectation,
  v84Expectation,
  v85Expectation,
  v86Expectation,
  v87Expectation,
  v88Expectation,
  v89Expectation,
  v90Expectation,
  v91Expectation,
  v92Expectation,
  v93Expectation,
  v94Expectation,
  v95Expectation,
  v96Expectation,
  v97Expectation,
  v98Expectation,
  v99Expectation,
  v100Expectation,
  v101Expectation,
  v102Expectation,
  v103Expectation,
  v104Expectation,
  v105Expectation,
  v106Expectation,
  v107Expectation,
  v108Expectation,
  v109Expectation,
  v110Expectation,
  v111Expectation,
  v112Expectation,
  v113Expectation,
  v114Expectation,
  v115Expectation,
  v116Expectation,
  v117Expectation,
  v118Expectation,
  v119Expectation,
  v120Expectation,
  v121Expectation,
  v122Expectation,
  v123Expectation,
  v124Expectation,
  v125Expectation,
  v126Expectation,
  v127Expectation,
  v128Expectation,
  v129Expectation,
  v130Expectation,
  v131Expectation,
  v132Expectation,
  v133Expectation,
  // v134 rebuilds approval_answers with the same columns, so only the version moves.
  { ...v133Expectation, version: 134 },
  ...[135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146, 147, 148].map((version) => ({ ...v133Expectation, version,
    triggers: [...(v133Expectation.triggers ?? []), ...(version >= 138 ? mailboxTriggers : []), ...(version >= 140 ? memoryChangeTriggers.map((trigger) => version >= 145 && trigger.name === memoryItemsRemovedV145.name ? memoryItemsRemovedV145 : trigger) : []), ...(version >= 141 ? keyUsesTriggers : []), ...(version >= 142 ? [brainSourceItemsKept] : []), ...(version >= 145 ? keptTurnTriggers : [])], tables: [
    ...v133Expectation.tables.map((table) => version >= 139 && table.name === "memory_state" ? { name: table.name, columns: [...table.columns, "chosen_observer", "chosen_reflector"] } : version >= 144 && table.name === "paired_devices" ? { name: table.name, columns: [...table.columns, "linked_at"] } : version >= 145 && table.name === "memory_items" ? { name: table.name, columns: [...table.columns, ...memoryItemsSyncColumns] } : table),
    { name: "project_claims", columns: ["project_id", "grant_key", "attachment", "run_id", "task", "files", "expires_at"] },
    { name: "project_handoffs", columns: ["seq", "project_id", "grant_key", "recipient", "sender", "message", "at", ...(version >= 136 ? ["recipient_run"] : [])] },
    ...(version < 138 ? [] : [
      { name: "private_boxes", columns: ["address", "proof", "installation", "project_id", "folder", "grant_key", "agent", "attachment", "generation", "toolkit", "expires"] },
      { name: "private_messages", columns: ["sender", "request_id", "recipient", "digest", "message", "sent"] },
    ]),
    ...(version < 140 ? [] : [{ name: "memory_changes", columns: version >= 146 ? [...memoryChangesV146Columns] : version >= 145 ? [...memoryChangesV145Columns] : [...memoryChangesColumns] }, { name: "brain_observed", columns: [...brainObservedColumns] }]),
    ...(version < 141 ? [] : [{ name: "key_uses", columns: [...keyUsesColumns] }]),
    ...(version < 142 ? [] : [{ name: "brain_sources", columns: version >= 147 ? [...brainSourcesV147Columns] : [...brainSourcesColumns] }, { name: "brain_source_items", columns: version >= 147 ? [...brainSourceItemsV147Columns] : version >= 146 ? [...brainSourceItemsV146Columns] : [...brainSourceItemsColumns] }]),
    ...(version < 143 ? [] : [{ name: "memory_reflected", columns: [...memoryReflectedColumns] }]),
    ...(version < 145 ? [] : [{ name: "memory_kept_turns", columns: [...memoryKeptTurnsColumns] }]),
    ...(version < 137 ? [] : [
      { name: "shared_sources", columns: ["conversation", "project", "folder", "agent", "session"] },
      { name: "shared_events", columns: ["conversation", "sequence", "agent", "digest"] },
    ]),
    // v148 gives each Brain turn and item its scope.
  ].map((table) => version >= 148 && ["memory_turns", "memory_items", "memory_kept_turns"].includes(table.name) ? { name: table.name, columns: [...table.columns, "scope"] } : table), indexes: [...v133Expectation.indexes, { name: "project_inbox", table: "project_handoffs", columns: ["project_id", "recipient", "seq"], unique: false, where: undefined }, ...(version >= 145 ? [memoryItemsSyncedIndex] : []), ...(version >= 146 ? [brainSourceItemsTurnIndex] : [])] })),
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
