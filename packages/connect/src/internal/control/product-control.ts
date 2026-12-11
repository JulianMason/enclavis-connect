import * as AjvModule from "ajv/dist/2020.js";
import { createHash } from "node:crypto";
import { connectProductControlCompatibilityV1 } from "@enclavis/connect-sdk";
import { canonicalJson } from "../canonical-json.js";
import type { AgentCommandV1, AgentSnapshotV1, ChannelDeliverySnapshotV1, ConnectionCommandV1, ConnectionCredentialInputV1, ConnectionQueryV1, ConnectionSnapshotV1, EnclavisAccountSnapshotV1, InvocationInspectRequestV1, OwnerDecisionV1, PackageCommandV1, PackageSnapshotV1, ToolkitCommandV1, ToolkitSnapshotV1, WorkbenchSnapshotV1 } from "../../contracts/types.js";
import type { UsageQueryV1, UsageSnapshotV1 } from "../../contracts/usage-types.js";
import type { ToolCallLogQueryV1 } from "../../contracts/tool-call-types.js";
import type { BuiltToolSourceChangeV1, EventHookChangeV1, ScheduleChangeV1 } from "../../contracts/built-tool-types.js";
import type { TrustChangeV1 } from "./trust-commands.js";
import type { MemoryBackfillChoicesV1, MemoryChangeV1 } from "../../contracts/memory-types.js";
import { parseBackfillChange, parseBackfillQuery } from "./memory-backfill-input.js";
import type { SkillChangeV1, SkillReadQueryV1 } from "../../contracts/package-types.js";
import { parseSkillChange, parseSkillRead } from "./skill-commands.js";
import { parseToolSource } from "./built-tool-source-commands.js";
import { type ProjectChangeV1, parseProjectChange } from "./project-commands.js";
import type { ChannelDelivery } from "../../channels/index.js";
import type { ChannelBindingCommandV1 } from "../../channels/index.js";
import type { AgentAccess } from "../../agent-access/index.js";
import type { Catalogue } from "../../catalogue/index.js";
import type { Connections } from "../../connections/index.js";
import type { Packages } from "../../packages/index.js";
import type { Toolkits } from "../../toolkits/index.js";
import type { HerdrHost } from "../host/herdr-host.js";
import { parseAgentCommand } from "./agent-commands.js";
import { parseConnectionCommand, type CommandResponse } from "./connection-commands.js";
import { parseChannelCommand } from "./channel-commands.js";
import { parsePackageCommand, parsePackageSourceSearch } from "./package-commands.js";
import type { PackageSourceSearchV1 } from "../../packages/index.js";
import { parsePackageRecipeReference } from "./package-recipe-commands.js";
import { parseToolkitCommand } from "./toolkit-commands.js";
import { parseWorkspaceAction, type WorkspaceActionV1 } from "./workspace-commands.js";
import { parseReachAction, REACH_ACTIONS, type ReachActionV1 } from "./reach-commands.js";
import { GOVERNANCE_ACTIONS, governanceOperation, parseGovernanceAction, type GovernanceActionV1 } from "./governance-commands.js";
import { REPORT_ACTIONS, reportOperation, parseReportAction, type ReportActionV1 } from "./report-commands.js";
import { parseRoomWakeChange, type RoomWakeChangeV1 } from "../adapters/enclavis/room-wake-project.js";
import { parseProductState, ProductStateConflictError, ProductStateValidationError, type ProductState, type ProductStateV1, type ProductStateSnapshotV1, type ProductStateDraftPolicyV1, type ProductStateDraftValidatorV1 } from "./product-state.js";
import type { WireObject, WireValue } from "../agents/wire-value.js";
import { isWireObject, isWireText } from "../agents/wire-value.js";
import type { CommunityChangeV1, FeedbackNoteV1 } from "../../contracts/hosted-types.js";
import { parseCommunityChange, parseFeedbackNote } from "./hosted-commands.js";
import { parseUsageQuery } from "./usage-query-input.js";
import { createApprovalResume } from "../../contracts/validation.js";
import type { SurfaceCallerV1, SurfacePresentationActionV1, SurfacePresentationResultV1 } from "./surface-session-authority.js";
import { parseOutboundProxySetting, type OutboundProxySettingV1 } from "../upstream/outbound-proxy.js"; import type { ModelSwitchV1 } from "../persistence/model-switch-store.js"; import { HELD_REMOVAL_KINDS, type HeldRemovalRequestV1 } from "./held-removals.js"; import type { HeldRemovalKindV1 } from "../../contracts/types.js";
import { parsePolicyExplanationQuery, type PolicyExplanationQueryV1, type PolicyExplanationV1 } from "../../catalogue/policy-explanation.js";
import type { ProductChangeAfterV1 } from "../persistence/projection-changes.js";
import { parseCatalogueSearchQuery, type CatalogueSearchQueryV1 } from "../../catalogue/search-query.js";
import { publicChangeValid } from "../../catalogue/webhook-public.js";
import { commitGivesPower, notePreparedPlan, reachGivesPower } from "./plan-authority.js";
import type { LanDashboardChangeV1 } from "./lan-dashboard.js";

export type ProductControlEffectV1 = "owner.query" | "owner.command" | "presentation.intent";
export type ProductControlOperationV1 = "discover" | "describe" | "query" | "validate" | "prepare" | "commit" | "inspect" | "resume" | "cancel" | "retry" | "present";
export type DraftPersistenceClassV1 = "safe" | "memory_only" | "credential_reference" | "forbidden";
export type DraftPersistenceSchemaV1 = Readonly<{ classification: DraftPersistenceClassV1; fields: readonly string[]; credentialReferences?: readonly string[] }>;
export type ProductControlDescriptorV1 = { readonly actionId: string; readonly version: 1; readonly effect: ProductControlEffectV1; readonly owner: string; readonly legalOperations: readonly ProductControlOperationV1[]; readonly inputContract: string; readonly privacy: "public" | "sensitive"; readonly readiness: "required" | "optional"; readonly draftPersistence: DraftPersistenceSchemaV1; readonly path?: string; readonly internal?: boolean };
export type ProductControlDiagnosticV1 = Readonly<{ code: string; message: string }>;
export type ProductControlPrerequisiteV1 = Readonly<{ owner: string; status: "ready" | "empty" | "degraded" | "unavailable" | "not_found" | "not_evaluated"; reason?: string; count?: number; generation?: number }>;
export type ProductControlOwnerValidationV1 = (owner: string, action: ProductControlActionV1) => Promise<{ readonly diagnostics: readonly ProductControlDiagnosticV1[]; readonly prerequisites: readonly ProductControlPrerequisiteV1[] }>;
export type ProductControlEnvelopeV1 = { readonly schema: "connect.control.v1"; readonly operation: ProductControlOperationV1; readonly actionId?: string; readonly input?: ProductControlActionV1 };
export const PRODUCT_CONTROL_QUERY_ACTIONS = {
  connections: "connections.snapshot",
  catalogueModels: "catalogue.models",
  catalogueTools: "catalogue.tools",
  agents: "agent_access.snapshot",
  packages: "packages.snapshot",
  workbench: "workbench.snapshot",
  toolkits: "toolkits.snapshot",
  channels: "channels.snapshot",
  productState: "product_state.get",
  policyExplanation: "catalogue.explain_policy",
  catalogueSearch: "catalogue.search",
  enclavisAccount: "enclavis.account",
  usage: "invocations.usage",
} as const;
export type ProductControlQueryActionV1 = typeof PRODUCT_CONTROL_QUERY_ACTIONS[keyof typeof PRODUCT_CONTROL_QUERY_ACTIONS];
export type ProductControlCatalogueSearchPageV1 = Awaited<ReturnType<Catalogue["search"]>>;
export interface ProductControlQuery {
  query(action: typeof PRODUCT_CONTROL_QUERY_ACTIONS.connections, input?: ConnectionQueryV1): Promise<ConnectionSnapshotV1>;
  query(action: typeof PRODUCT_CONTROL_QUERY_ACTIONS.catalogueModels | typeof PRODUCT_CONTROL_QUERY_ACTIONS.catalogueTools): Promise<ProductControlCatalogueSearchPageV1>;
  query(action: typeof PRODUCT_CONTROL_QUERY_ACTIONS.agents): Promise<AgentSnapshotV1>;
  query(action: typeof PRODUCT_CONTROL_QUERY_ACTIONS.packages): Promise<PackageSnapshotV1>;
  query(action: typeof PRODUCT_CONTROL_QUERY_ACTIONS.workbench): Promise<WorkbenchSnapshotV1>;
  query(action: typeof PRODUCT_CONTROL_QUERY_ACTIONS.toolkits): Promise<ToolkitSnapshotV1>;
  query(action: typeof PRODUCT_CONTROL_QUERY_ACTIONS.channels): Promise<ChannelDeliverySnapshotV1>;
  query(action: typeof PRODUCT_CONTROL_QUERY_ACTIONS.productState): Promise<ProductStateSnapshotV1>;
  query(action: typeof PRODUCT_CONTROL_QUERY_ACTIONS.policyExplanation, input: PolicyExplanationQueryV1): Promise<PolicyExplanationV1>;
  query(action: typeof PRODUCT_CONTROL_QUERY_ACTIONS.catalogueSearch, input: CatalogueSearchQueryV1): Promise<ProductControlCatalogueSearchPageV1>;
  query(action: typeof PRODUCT_CONTROL_QUERY_ACTIONS.enclavisAccount): Promise<EnclavisAccountSnapshotV1>;
  query(action: typeof PRODUCT_CONTROL_QUERY_ACTIONS.usage): Promise<UsageSnapshotV1>;
}
export type ProductControlQueryOwners = Readonly<{ connections: Connections; catalogue: Catalogue; agents: AgentAccess; packages: Packages; herdr: HerdrHost; toolkits: Toolkits; channels: ChannelDelivery; productState: ProductState; enclavisAccount: () => EnclavisAccountSnapshotV1; usage: () => Promise<UsageSnapshotV1> }>;
export type ProductControlContinuationOwner = Pick<Catalogue, "inspect" | "resume" | "cancel" | "retry" | "search" | "explainPolicy">;
type ProductStateReadV1 = { kind: "product_state_get"; authority?: string };
type ProductStatePatchV1 = { kind: "product_state_patch"; state: ProductStateV1; authority?: string; expectedGeneration?: number };
type ProductStateClearV1 = { kind: "product_state_clear"; authority?: string; expectedGeneration?: number };
type ProductStateWriteV1 = ProductStatePatchV1 | ProductStateClearV1;
type InvocationResumeV1 = { readonly kind: "invocation_resume"; readonly authorityId?: "local" | "enclavis"; readonly invocationId: string; readonly continuationId: string; readonly decision: "approve" | "deny"; readonly remember?: true | "session"; readonly via?: "notification" };
type InvocationInspectV1 = InvocationInspectRequestV1 & { readonly kind: "invocation_inspect" };
type InvocationCancelV1 = InvocationInspectRequestV1 & { readonly kind: "invocation_cancel"; readonly invocationId: string; readonly continuationId: string };
type InvocationRetryV1 = InvocationInspectRequestV1 & { readonly kind: "invocation_retry"; readonly invocationId: string; readonly continuationId: string };
type McpAppOpenV1 = { readonly kind: "mcp_app_open"; readonly artifactId: string; readonly authorityId?: "local" | "enclavis"; readonly sha256?: string; readonly mediaType?: string; readonly size?: number; readonly mcpApp?: boolean; readonly declaredArtifactIds?: readonly string[] };
type McpAppReadV1 = { readonly kind: "mcp_app_read"; readonly bridgeToken: string; readonly artifactId: string };
type LifecycleV1 = { readonly kind: "lifecycle"; readonly action: "stop" | "uninstall-preserve" | "uninstall-remove" };
type HoldActionV1 = { readonly kind: "connect_pause"; readonly paused: boolean } | { readonly kind: "connect_paused" } | { readonly kind: "harness_updates"; readonly on?: boolean } | { readonly kind: "removal_hold"; readonly hold: HeldRemovalRequestV1 } | { readonly kind: "removal_undo"; readonly holdId: string } | { readonly kind: "call_undo"; readonly invocationId: string } | { readonly kind: "tool_scope"; readonly agentId: string; readonly connectionId: string; readonly scope: "all" | "read" | "selected"; readonly names: readonly string[]; readonly always?: readonly string[] };
type ProductStatusV1 = { readonly kind: "product_status" } | { readonly kind: "notices_read" } | { readonly kind: "product_changes"; readonly after?: ProductChangeAfterV1 } | { readonly kind: "repair_progress"; readonly planId: string; readonly after?: number };
type OutboundProxyActionV1 = { readonly kind: "network_proxy_status" } | { readonly kind: "network_proxy_set"; readonly setting: OutboundProxySettingV1 | null } | { readonly kind: "network_port_set"; readonly port: number } | { readonly kind: "models_switch"; readonly switch: ModelSwitchV1 } | { readonly kind: "telemetry_status" | "telemetry_test" } | { readonly kind: "telemetry_set"; readonly setting: { readonly endpoint: string; readonly headers?: string } | null } | { readonly kind: "api_status" } | { readonly kind: "api_change"; readonly op: "on" | "replace" | "off" } | { readonly kind: "lan_status" } | { readonly kind: "lan_change"; readonly change: LanDashboardChangeV1 };
type CommandLineActionV1 = { readonly kind: "command_line" } | { readonly kind: "command_line_change"; readonly op: "link" | "shell" | "remove" };
type WorkbenchOpenV1 = { readonly kind: "workbench_open"; readonly agentKind: string; readonly folderHandle: string };
type AgentTerminalStartRequestV1 = { readonly kind: "agent_terminal_start"; readonly agentId: string };
type ConnectionRecheckRequestV1 = { readonly kind: "connection_recheck"; readonly connectionId: string } | { readonly kind: "skill_copies_inspect" };
type ModelDebugLogRequestV1 = { readonly kind: "model_debug_log"; readonly connectionId: string; readonly minutes?: number };
type WorkbenchUpdateV1 = { readonly kind: "workbench_update" };
type ProductUpdateV1 = { readonly kind: "product_update" } | { readonly kind: "product_update_kept" };
type PolicyExplanationActionV1 = { readonly kind: "catalogue_explain_policy"; readonly query: PolicyExplanationQueryV1 };
type CatalogueSearchActionV1 = { readonly kind: "catalogue_search"; readonly query: CatalogueSearchQueryV1 };
type PackageSourceSearchActionV1 = { readonly kind: "package_source_search"; readonly query: PackageSourceSearchV1 };
type UsageQueryActionV1 = { readonly kind: "usage_query"; readonly query: UsageQueryV1 } | { readonly kind: "tool_call_log"; readonly query: ToolCallLogQueryV1 } | { readonly kind: "plan_limits" };
type BrowserActionV1 = { readonly kind: "browser_status" | "browser_store" | "browser_remove" } | { readonly kind: "browser_setup"; readonly browser: string };
type AgentImportActionV1 = { readonly kind: "agent_import_preview" } | { readonly kind: "agent_import"; readonly itemIds: readonly string[] };
type EnclavisAccountActionV1 = { readonly kind: "enclavis_account_snapshot" | "enclavis_sign_in" | "enclavis_cancel_sign_in" | "enclavis_sign_out" | "enclavis_retry" | "enclavis_allow" } | { readonly kind: "enclavis_room_wake"; readonly change: RoomWakeChangeV1 };
type OwnerConfirmationV1 = { readonly kind: "confirmation"; readonly planId: string; readonly planDigest: string; readonly decision: OwnerDecisionV1; recoveryChoice?: "complete_original_generation" | "rollback_original_generation" };
type TrustActionV1 = { readonly kind: "projects_read" } | { readonly kind: "projects_change"; readonly change: ProjectChangeV1 } | { readonly kind: "skills_read"; readonly query: SkillReadQueryV1 } | { readonly kind: "skills_change"; readonly change: SkillChangeV1 } | { readonly kind: "trust_read" } | { readonly kind: "trust_preview" | "trust_change"; readonly change: TrustChangeV1 } | { readonly kind: "memory_read"; readonly search?: string; readonly backfill?: MemoryBackfillChoicesV1 } | { readonly kind: "memory_change"; readonly change: Exclude<MemoryChangeV1, { readonly op: "spend" }> };
type BuiltToolActionV1 = TrustActionV1 | { readonly kind: "built_tools_data"; readonly name: string; readonly table?: string } | { readonly kind: "built_tools_data_change"; readonly name: string; readonly change: "export" | "clear" } | { readonly kind: "built_tools_screen"; readonly name: string } | { readonly kind: "schedules_change"; readonly change: ScheduleChangeV1 } | { readonly kind: "built_tools_read"; readonly start?: number; readonly show?: string } | { readonly kind: "built_tools_files"; readonly name: string; readonly version: number; readonly texts?: "all" | "skills" | readonly string[]; readonly against?: number } | { readonly kind: "built_tools_rename"; readonly name: string; readonly to: string } | { readonly kind: "built_tools_add"; readonly copy?: { readonly name: string; readonly version: number; readonly to: string }; readonly file?: { readonly text: string; readonly agentId: string } } | { readonly kind: "connection_rename"; readonly connectionId: string; readonly label: string; readonly description: string } | { readonly kind: "events_read" } | { readonly kind: "tokens_read"; readonly agentId: string } | { readonly kind: "tokens_change"; readonly change: { readonly op: "make" | "delegate" | "revoke" | "rotate" | "link_command" | "allow_sign_in" | "deny_sign_in"; readonly agentId: string; readonly name?: string; readonly lifetimeMs?: number | null; readonly tokenId?: string; readonly overlapMs?: number; readonly requestId?: string; readonly models?: readonly string[] } } | { readonly kind: "events_change"; readonly change: EventHookChangeV1 } | { readonly kind: "built_tools_trial"; readonly name: string; readonly version: number; readonly action?: string; readonly input: Readonly<Record<string, unknown>> } | { readonly kind: "built_tools_run"; readonly name: string; readonly action?: string; readonly input: Readonly<Record<string, unknown>> } | { readonly kind: "built_tools_restore"; readonly name: string; readonly version: number } | { readonly kind: "built_tools_skill"; readonly name: string; readonly version: number; readonly skill: string; readonly text?: string } | { readonly kind: "built_tools_source"; readonly change: BuiltToolSourceChangeV1 } | { readonly kind: "built_tools_decide"; readonly name: string; readonly version: number; readonly decision: "make_live" | "decline" | "rollback" | "retire"; readonly packages?: readonly string[] };
type HostedActionV1 = { readonly kind: "community_read"; readonly q?: string; readonly offset?: number } | { readonly kind: "community_change"; readonly change: CommunityChangeV1 } | { readonly kind: "feedback_preview"; readonly text?: string } | { readonly kind: "feedback_send"; readonly note: FeedbackNoteV1 };
export type ProductControlActionV1 = BuiltToolActionV1 | HostedActionV1 | ConnectionCommandV1 | ChannelBindingCommandV1 | AgentCommandV1 | ToolkitCommandV1 | PackageCommandV1 | WorkbenchOpenV1 | AgentTerminalStartRequestV1 | ConnectionRecheckRequestV1 | WorkspaceActionV1 | WorkbenchUpdateV1 | ProductUpdateV1 | { readonly kind: "package_recipe"; readonly packageId: string; readonly revision: number; readonly contributionId: string; readonly credential: ConnectionCredentialInputV1 } | ProductStateReadV1 | ProductStateWriteV1 | OwnerConfirmationV1 | InvocationResumeV1 | InvocationInspectV1 | InvocationCancelV1 | InvocationRetryV1 | McpAppOpenV1 | McpAppReadV1 | LifecycleV1 | HoldActionV1 | ProductStatusV1 | OutboundProxyActionV1 | CommandLineActionV1 | PolicyExplanationActionV1 | CatalogueSearchActionV1 | PackageSourceSearchActionV1 | UsageQueryActionV1 | EnclavisAccountActionV1 | AgentImportActionV1 | BrowserActionV1 | ReachActionV1 | GovernanceActionV1 | ReportActionV1 | SurfacePresentationActionV1 | ModelDebugLogRequestV1;

const noDraft = { classification: "forbidden", fields: [] } as const;
const descriptors: readonly ProductControlDescriptorV1[] = ([
  { actionId: PRODUCT_CONTROL_QUERY_ACTIONS.connections, version: 1, effect: "owner.query", owner: "Connections", legalOperations: ["query"], inputContract: "ConnectionSnapshotQueryV1", privacy: "public", readiness: "required", draftPersistence: noDraft, internal: true },
  { actionId: PRODUCT_CONTROL_QUERY_ACTIONS.enclavisAccount, version: 1, effect: "owner.query", owner: "EnclavisAuthorityAdapter", legalOperations: ["query"], inputContract: "EnclavisAccountQueryV1", privacy: "public", readiness: "optional", draftPersistence: noDraft },
  { actionId: PRODUCT_CONTROL_QUERY_ACTIONS.usage, version: 1, effect: "owner.query", owner: "InvocationLedger", legalOperations: ["query"], inputContract: "UsageQueryV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/usage" },
  { actionId: "built_tools.read", version: 1, effect: "owner.query", owner: "BuiltTools", legalOperations: ["query"], inputContract: "BuiltToolsQueryV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/built-tools" },
  { actionId: "built_tools.files", version: 1, effect: "owner.query", owner: "BuiltTools", legalOperations: ["query"], inputContract: "BuiltToolFilesQueryV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/built-tools" },
  { actionId: "built_tools.decide", version: 1, effect: "owner.command", owner: "BuiltTools", legalOperations: ["commit"], inputContract: "BuiltToolDecisionV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/built-tools" },
  { actionId: "built_tools.rename", version: 1, effect: "owner.command", owner: "BuiltTools", legalOperations: ["commit"], inputContract: "BuiltToolRenameV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/built-tools" },
  { actionId: "built_tools.add", version: 1, effect: "owner.command", owner: "BuiltTools", legalOperations: ["commit"], inputContract: "BuiltToolAddV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/built-tools" },
  { actionId: "connections.rename", version: 1, effect: "owner.command", owner: "Connections", legalOperations: ["commit"], inputContract: "ConnectionRenameV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/connections/rename" },
  { actionId: "built_tools.trial", version: 1, effect: "owner.command", owner: "BuiltTools", legalOperations: ["commit"], inputContract: "BuiltToolTrialV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/built-tools" },
  { actionId: "built_tools.run", version: 1, effect: "owner.command", owner: "BuiltTools", legalOperations: ["commit"], inputContract: "BuiltToolRunRequestV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/built-tools" },
  { actionId: "built_tools.source", version: 1, effect: "owner.command", owner: "BuiltTools", legalOperations: ["commit"], inputContract: "BuiltToolSourceChangeV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/built-tools" },
  { actionId: "built_tools.restore", version: 1, effect: "owner.command", owner: "BuiltTools", legalOperations: ["commit"], inputContract: "BuiltToolRestoreV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/built-tools" },
  { actionId: "built_tools.data", version: 1, effect: "owner.query", owner: "BuiltTools", legalOperations: ["query"], inputContract: "BuiltToolDataQueryV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/built-tools" },
  { actionId: "built_tools.data_change", version: 1, effect: "owner.command", owner: "BuiltTools", legalOperations: ["commit"], inputContract: "BuiltToolDataChangeV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/built-tools" },
  { actionId: "built_tools.screen", version: 1, effect: "owner.command", owner: "BuiltTools", legalOperations: ["commit"], inputContract: "BuiltToolScreenOpenV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/built-tools" },
  { actionId: "built_tools.skill", version: 1, effect: "owner.command", owner: "BuiltTools", legalOperations: ["commit"], inputContract: "BuiltToolSkillChangeV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/built-tools" },
  { actionId: "trust.read", version: 1, effect: "owner.query", owner: "Trust", legalOperations: ["query"], inputContract: "TrustQueryV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/trust" },
  { actionId: "trust.preview", version: 1, effect: "owner.query", owner: "Trust", legalOperations: ["query"], inputContract: "TrustChangeV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/trust" },
  { actionId: "trust.change", version: 1, effect: "owner.command", owner: "Trust", legalOperations: ["commit"], inputContract: "TrustChangeV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/trust" },
  { actionId: "memory.read", version: 1, effect: "owner.query", owner: "Trust", legalOperations: ["query"], inputContract: "MemoryReadQueryV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/memory" },
  { actionId: "memory.change", version: 1, effect: "owner.command", owner: "Trust", legalOperations: ["commit"], inputContract: "MemoryChangeV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/memory" },
  { actionId: "projects.read", version: 1, effect: "owner.query", owner: "Packages", legalOperations: ["query"], inputContract: "ProjectsQueryV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/projects" },
  { actionId: "projects.change", version: 1, effect: "owner.command", owner: "Packages", legalOperations: ["commit"], inputContract: "ProjectChangeV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/projects" },
  { actionId: "skills.read", version: 1, effect: "owner.query", owner: "Packages", legalOperations: ["query"], inputContract: "SkillReadQueryV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/packages" },
  { actionId: "skills.change", version: 1, effect: "owner.command", owner: "Packages", legalOperations: ["commit"], inputContract: "SkillChangeV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/packages" },
  { actionId: "events.read", version: 1, effect: "owner.query", owner: "BuiltTools", legalOperations: ["query"], inputContract: "EventHooksQueryV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/built-tools" },
  { actionId: "events.change", version: 1, effect: "owner.command", owner: "BuiltTools", legalOperations: ["commit"], inputContract: "EventHookChangeV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/built-tools" },
  { actionId: "tokens.read", version: 1, effect: "owner.query", owner: "BuiltTools", legalOperations: ["query"], inputContract: "HarnessTokensQueryV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/tokens" },
  { actionId: "tokens.change", version: 1, effect: "owner.command", owner: "BuiltTools", legalOperations: ["commit"], inputContract: "HarnessTokenChangeV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/tokens" },
  { actionId: "schedules.change", version: 1, effect: "owner.command", owner: "BuiltTools", legalOperations: ["commit"], inputContract: "ScheduleChangeV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/built-tools" },
  { actionId: "invocations.plan_limits", version: 1, effect: "owner.query", owner: "InvocationLedger", legalOperations: ["query"], inputContract: "PlanLimitsQueryV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/usage" },
  { actionId: "invocations.tool_calls", version: 1, effect: "owner.query", owner: "InvocationLedger", legalOperations: ["query"], inputContract: "ToolCallLogQueryV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/tool-calls" },
  { actionId: "enclavis.sign_in", version: 1, effect: "owner.command", owner: "EnclavisAuthorityAdapter", legalOperations: ["commit"], inputContract: "EnclavisSignInV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/enclavis/sign-in" },
  { actionId: "enclavis.cancel_sign_in", version: 1, effect: "owner.command", owner: "EnclavisAuthorityAdapter", legalOperations: ["commit"], inputContract: "EnclavisCancelSignInV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/enclavis/cancel-sign-in" },
  { actionId: "enclavis.sign_out", version: 1, effect: "owner.command", owner: "EnclavisAuthorityAdapter", legalOperations: ["commit"], inputContract: "EnclavisSignOutV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/enclavis/sign-out" },
  { actionId: "enclavis.retry", version: 1, effect: "owner.command", owner: "EnclavisAuthorityAdapter", legalOperations: ["commit"], inputContract: "EnclavisRetryV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/enclavis/retry" },
  { actionId: "enclavis.allow", version: 1, effect: "owner.command", owner: "EnclavisAuthorityAdapter", legalOperations: ["commit"], inputContract: "EnclavisAllowV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/enclavis/allow" },
  { actionId: "community.read", version: 1, effect: "owner.query", owner: "EnclavisAuthorityAdapter", legalOperations: ["query"], inputContract: "CommunityQueryV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/hosted" },
  { actionId: "community.change", version: 1, effect: "owner.command", owner: "EnclavisAuthorityAdapter", legalOperations: ["commit"], inputContract: "CommunityChangeV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/hosted" },
  { actionId: "feedback.preview", version: 1, effect: "owner.query", owner: "EnclavisAuthorityAdapter", legalOperations: ["query"], inputContract: "FeedbackPreviewQueryV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/hosted" },
  { actionId: "feedback.send", version: 1, effect: "owner.command", owner: "EnclavisAuthorityAdapter", legalOperations: ["commit"], inputContract: "FeedbackNoteV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/hosted" },
  { actionId: "enclavis.room_wake", version: 1, effect: "owner.command", owner: "EnclavisAuthorityAdapter", legalOperations: ["commit"], inputContract: "EnclavisRoomWakeV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/enclavis/room-wake" },
  { actionId: PRODUCT_CONTROL_QUERY_ACTIONS.catalogueModels, version: 1, effect: "owner.query", owner: "Catalogue", legalOperations: ["query"], inputContract: "CatalogueModelsQueryV1", privacy: "public", readiness: "required", draftPersistence: noDraft, internal: true },
  { actionId: PRODUCT_CONTROL_QUERY_ACTIONS.catalogueTools, version: 1, effect: "owner.query", owner: "Catalogue", legalOperations: ["query"], inputContract: "CatalogueToolsQueryV1", privacy: "public", readiness: "required", draftPersistence: noDraft, internal: true },
  { actionId: PRODUCT_CONTROL_QUERY_ACTIONS.policyExplanation, version: 1, effect: "owner.query", owner: "Catalogue", legalOperations: ["query"], inputContract: "PolicyExplanationQueryV1", privacy: "public", readiness: "required", draftPersistence: noDraft },
  { actionId: PRODUCT_CONTROL_QUERY_ACTIONS.catalogueSearch, version: 1, effect: "owner.query", owner: "Catalogue", legalOperations: ["query"], inputContract: "CatalogueSearchQueryV1", privacy: "public", readiness: "required", draftPersistence: noDraft },
  { actionId: PRODUCT_CONTROL_QUERY_ACTIONS.agents, version: 1, effect: "owner.query", owner: "AgentAccess", legalOperations: ["query"], inputContract: "AgentAccessSnapshotQueryV1", privacy: "public", readiness: "required", draftPersistence: noDraft, internal: true },
  { actionId: PRODUCT_CONTROL_QUERY_ACTIONS.packages, version: 1, effect: "owner.query", owner: "Packages", legalOperations: ["query"], inputContract: "PackageSnapshotQueryV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, internal: true },
  { actionId: PRODUCT_CONTROL_QUERY_ACTIONS.workbench, version: 1, effect: "owner.query", owner: "Herdr", legalOperations: ["query"], inputContract: "WorkbenchSnapshotQueryV1", privacy: "public", readiness: "required", draftPersistence: noDraft, internal: true },
  { actionId: PRODUCT_CONTROL_QUERY_ACTIONS.toolkits, version: 1, effect: "owner.query", owner: "Toolkits", legalOperations: ["query"], inputContract: "ToolkitSnapshotQueryV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, internal: true },
  { actionId: PRODUCT_CONTROL_QUERY_ACTIONS.channels, version: 1, effect: "owner.query", owner: "ChannelDelivery", legalOperations: ["query"], inputContract: "ChannelDeliverySnapshotQueryV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, internal: true },
  { actionId: "channels.configure", version: 1, effect: "owner.command", owner: "ChannelDelivery", legalOperations: ["prepare", "commit"], inputContract: "ChannelBindingCommandV1|OwnerConfirmationV1", privacy: "sensitive", readiness: "optional", draftPersistence: noDraft, path: "/channels" },
  { actionId: PRODUCT_CONTROL_QUERY_ACTIONS.productState, version: 1, effect: "owner.query", owner: "ProductState", legalOperations: ["query"], inputContract: "ProductStateQueryV1", privacy: "public", readiness: "required", draftPersistence: noDraft },
  { actionId: "product_state.patch", version: 1, effect: "owner.command", owner: "ProductState", legalOperations: ["commit"], inputContract: "ProductStatePatchV1", privacy: "public", readiness: "required", draftPersistence: noDraft },
  { actionId: "product_state.clear", version: 1, effect: "owner.command", owner: "ProductState", legalOperations: ["commit"], inputContract: "ProductStateClearV1", privacy: "public", readiness: "required", draftPersistence: noDraft },
  { actionId: "connections.add", version: 1, effect: "owner.command", owner: "Connections", legalOperations: ["prepare", "commit"], inputContract: "ConnectionCommandV1|OwnerConfirmationV1", privacy: "sensitive", readiness: "required", draftPersistence: noDraft, path: "/connections" },
  { actionId: "connections.reauthorize", version: 1, effect: "owner.command", owner: "Connections", legalOperations: ["prepare", "commit"], inputContract: "ConnectionCommandV1|OwnerConfirmationV1", privacy: "sensitive", readiness: "required", draftPersistence: noDraft, path: "/connections" },
  { actionId: "connections.edit", version: 1, effect: "owner.command", owner: "Connections", legalOperations: ["prepare", "commit"], inputContract: "ConnectionCommandV1|OwnerConfirmationV1", privacy: "sensitive", readiness: "required", draftPersistence: noDraft, path: "/connections" },
  { actionId: "connections.add_tool_source", version: 1, effect: "owner.command", owner: "Connections", legalOperations: ["prepare", "commit"], inputContract: "ConnectionCommandV1|OwnerConfirmationV1", privacy: "sensitive", readiness: "required", draftPersistence: noDraft, path: "/connections" },
  { actionId: "connections.add_agentcard", version: 1, effect: "owner.command", owner: "Connections", legalOperations: ["prepare", "commit"], inputContract: "ConnectionCommandV1|OwnerConfirmationV1", privacy: "sensitive", readiness: "required", draftPersistence: noDraft, path: "/connections" },
  { actionId: "connections.disconnect", version: 1, effect: "owner.command", owner: "Connections", legalOperations: ["prepare", "commit"], inputContract: "ConnectionCommandV1|OwnerConfirmationV1", privacy: "sensitive", readiness: "required", draftPersistence: noDraft, path: "/connections" },
  { actionId: "connections.select_model", version: 1, effect: "owner.command", owner: "Connections", legalOperations: ["prepare", "commit"], inputContract: "ConnectionCommandV1|OwnerConfirmationV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/connections" },
  { actionId: "connections.configure_model_route", version: 1, effect: "owner.command", owner: "Connections", legalOperations: ["prepare", "commit"], inputContract: "ConnectionCommandV1|OwnerConfirmationV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/connections" },
  { actionId: "agents.attach", version: 1, effect: "owner.command", owner: "AgentAccess", legalOperations: ["prepare", "commit"], inputContract: "AgentCommandV1|OwnerConfirmationV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/agents" },
  { actionId: "agents.update", version: 1, effect: "owner.command", owner: "AgentAccess", legalOperations: ["prepare", "commit"], inputContract: "AgentCommandV1|OwnerConfirmationV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/agents" },
  { actionId: "agents.import_preview", version: 1, effect: "owner.query", owner: "AgentAccess", legalOperations: ["query"], inputContract: "AgentImportPreviewQueryV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/agent-imports" },
  { actionId: "agents.import", version: 1, effect: "owner.command", owner: "Connections", legalOperations: ["commit"], inputContract: "AgentImportV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/agent-imports" },
  { actionId: "browser.status", version: 1, effect: "owner.query", owner: "Connections", legalOperations: ["query"], inputContract: "BrowserStatusQueryV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/browser" },
  { actionId: "browser.setup", version: 1, effect: "owner.command", owner: "Connections", legalOperations: ["commit"], inputContract: "BrowserSetupV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/browser" },
  { actionId: "browser.open_store", version: 1, effect: "owner.command", owner: "Connections", legalOperations: ["commit"], inputContract: "BrowserOpenStoreV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/browser" },
  { actionId: "browser.remove", version: 1, effect: "owner.command", owner: "Connections", legalOperations: ["commit"], inputContract: "BrowserRemoveV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/browser" },
  { actionId: "toolkits.configure", version: 1, effect: "owner.command", owner: "Toolkits", legalOperations: ["prepare", "commit"], inputContract: "ToolkitCommandV1|OwnerConfirmationV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/toolkits" },
  { actionId: "packages.install", version: 1, effect: "owner.command", owner: "Packages", legalOperations: ["prepare", "commit"], inputContract: "PackageCommandV1|OwnerConfirmationV1", privacy: "sensitive", readiness: "optional", draftPersistence: noDraft, path: "/packages" },
  { actionId: "packages.inspect_copies", version: 1, effect: "owner.query", owner: "Packages", legalOperations: ["query"], inputContract: "SkillCopiesInspectQueryV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/packages/inspect-copies" },
  { actionId: "packages.sources", version: 1, effect: "owner.query", owner: "Packages", legalOperations: ["query"], inputContract: "PackageSourceSearchV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/package-sources" },
  { actionId: "packages.recipe", version: 1, effect: "owner.command", owner: "Packages", legalOperations: ["prepare"], inputContract: "PackageRecipeReferenceV1", privacy: "sensitive", readiness: "optional", draftPersistence: noDraft, path: "/package-recipes" },
  { actionId: "invocations.inspect", version: 1, effect: "owner.query", owner: "Catalogue", legalOperations: ["inspect"], inputContract: "InvocationInspectRequestV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/invocations" },
  { actionId: "invocations.resume", version: 1, effect: "owner.command", owner: "Catalogue", legalOperations: ["resume"], inputContract: "ResumeRequestV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/invocations" },
  { actionId: "invocations.cancel", version: 1, effect: "owner.command", owner: "Catalogue", legalOperations: ["cancel"], inputContract: "InvocationInspectRequestV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/invocations" },
  { actionId: "invocations.retry", version: 1, effect: "owner.command", owner: "Catalogue", legalOperations: ["retry"], inputContract: "InvocationInspectRequestV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/invocations" },
  { actionId: "mcp_apps.open", version: 1, effect: "presentation.intent", owner: "McpApps", legalOperations: ["present"], inputContract: "McpAppOpenV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/apps" },
  { actionId: "mcp_apps.read", version: 1, effect: "owner.query", owner: "Artifacts", legalOperations: ["query"], inputContract: "McpAppReadV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/apps" },
  { actionId: "product.pause", version: 1, effect: "owner.command", owner: "Lifecycle", legalOperations: ["commit", "query"], inputContract: "ConnectPauseV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/pause" },
  { actionId: "product.harness_updates", version: 1, effect: "owner.command", owner: "Lifecycle", legalOperations: ["query", "commit"], inputContract: "HarnessUpdatesV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/harness-updates" },
  { actionId: "removals.hold", version: 1, effect: "owner.command", owner: "Lifecycle", legalOperations: ["commit"], inputContract: "HeldRemovalRequestV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/removals/hold" },
  { actionId: "removals.undo", version: 1, effect: "owner.command", owner: "Lifecycle", legalOperations: ["commit"], inputContract: "HeldRemovalUndoV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/removals/undo" },
  { actionId: "calls.undo", version: 1, effect: "owner.command", owner: "Catalogue", legalOperations: ["commit"], inputContract: "HeldCallUndoV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/calls/undo" },
  { actionId: "connections.hold_sends", version: 1, effect: "owner.command", owner: "Connections", legalOperations: ["commit"], inputContract: "HoldSendsV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/connections/hold-sends" },
  { actionId: "connections.debug_log", version: 1, effect: "owner.command", owner: "Connections", legalOperations: ["query", "commit"], inputContract: "ModelDebugLogRequestV1", privacy: "sensitive", readiness: "optional", draftPersistence: noDraft, path: "/connections/debug-log" },
  { actionId: "connections.tool_scope", version: 1, effect: "owner.command", owner: "Connections", legalOperations: ["commit"], inputContract: "ToolScopeV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/connections/tool-scope" },
  { actionId: "product.lifecycle", version: 1, effect: "owner.command", owner: "Lifecycle", legalOperations: ["commit"], inputContract: "LifecycleV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/lifecycle" },
  { actionId: "models.set_enabled", version: 1, effect: "owner.command", owner: "Connections", legalOperations: ["commit"], inputContract: "ModelSwitchV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/models/switch" },
  { actionId: "product.network", version: 1, effect: "owner.command", owner: "Network", legalOperations: ["query", "commit"], inputContract: "OutboundProxySettingV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/network" },
  { actionId: "product.api", version: 1, effect: "owner.command", owner: "Network", legalOperations: ["query", "commit"], inputContract: "ControlApiChangeV1", privacy: "sensitive", readiness: "optional", draftPersistence: noDraft, path: "/api" },
  { actionId: "product.lan", version: 1, effect: "owner.command", owner: "Network", legalOperations: ["query", "commit"], inputContract: "LanDashboardChangeV1", privacy: "sensitive", readiness: "optional", draftPersistence: noDraft, path: "/lan" },
  { actionId: "product.telemetry", version: 1, effect: "owner.command", owner: "Network", legalOperations: ["query", "commit"], inputContract: "TelemetrySettingV1", privacy: "sensitive", readiness: "optional", draftPersistence: noDraft, path: "/telemetry" },
  { actionId: "product.command_line", version: 1, effect: "owner.command", owner: "Lifecycle", legalOperations: ["query", "commit"], inputContract: "CommandLineChangeV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/command-line" },
  { actionId: "product.update", version: 1, effect: "owner.command", owner: "Updater", legalOperations: ["query", "prepare", "commit"], inputContract: "ProductUpdateV1|OwnerConfirmationV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/update" },
  { actionId: "product.status", version: 1, effect: "owner.query", owner: "ProductProjection", legalOperations: ["query"], inputContract: "ProductStatusV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/status" },
  { actionId: "notices.read", version: 1, effect: "owner.query", owner: "ProductProjection", legalOperations: ["query"], inputContract: "NoticesQueryV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/notices" },
  { actionId: "agents.progress", version: 1, effect: "owner.query", owner: "AgentAccess", legalOperations: ["query"], inputContract: "RepairProgressQueryV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/agents/progress" },
  { actionId: "product.changes", version: 1, effect: "owner.query", owner: "ProductProjection", legalOperations: ["query"], inputContract: "ProductChangesQueryV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/changes" },
  { actionId: "workbench.open", version: 1, effect: "owner.command", owner: "Herdr", legalOperations: ["commit"], inputContract: "WorkbenchOpenV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/workbench/open" },
  { actionId: "connections.recheck", version: 1, effect: "owner.command", owner: "Connections", legalOperations: ["commit"], inputContract: "ConnectionRecheckRequestV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/connections/recheck" },
  { actionId: "agents.start_in_terminal", version: 1, effect: "owner.command", owner: "AgentAccess", legalOperations: ["commit"], inputContract: "AgentTerminalStartRequestV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/agents/start-in-terminal" },
  { actionId: "workbench.update", version: 1, effect: "owner.command", owner: "Herdr", legalOperations: ["prepare", "commit"], inputContract: "WorkbenchUpdateV1|OwnerConfirmationV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/workbench/update" },
  { actionId: "workspaces.list", version: 1, effect: "owner.query", owner: "Herdr", legalOperations: ["query"], inputContract: "WorkspaceListQueryV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/workspaces/list" },
  { actionId: "workspaces.open", version: 1, effect: "owner.command", owner: "Herdr", legalOperations: ["commit"], inputContract: "WorkspaceOpenV1", privacy: "public", readiness: "required", draftPersistence: noDraft, path: "/workspaces/open" },
  { actionId: "workspaces.rename", version: 1, effect: "owner.command", owner: "Herdr", legalOperations: ["commit"], inputContract: "WorkspaceRenameV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/workspaces/rename" },
  { actionId: "workspaces.remove", version: 1, effect: "owner.command", owner: "Herdr", legalOperations: ["commit"], inputContract: "WorkspaceRemoveV1", privacy: "public", readiness: "optional", draftPersistence: noDraft, path: "/workspaces/remove" },
  ...REACH_ACTIONS.map((actionId) => ({ actionId, version: 1 as const, effect: actionId.endsWith(".read") || actionId === "sets.preview" ? "owner.query" as const : "owner.command" as const, owner: actionId.startsWith("sets.") ? "SharedSets" : "Reach", legalOperations: [actionId.endsWith(".read") || actionId === "sets.preview" ? "query" as const : "commit" as const], inputContract: "ReachActionV1", privacy: "public" as const, readiness: "optional" as const, draftPersistence: noDraft, path: `/${actionId.replace(".", "/")}` })),
  ...GOVERNANCE_ACTIONS.map((actionId) => ({ actionId, version: 1 as const, effect: governanceOperation(actionId) === "query" ? "owner.query" as const : "owner.command" as const, owner: "Trust", legalOperations: [governanceOperation(actionId)], inputContract: "GovernanceActionV1", privacy: "public" as const, readiness: "optional" as const, draftPersistence: noDraft, path: `/governance/${actionId.replace(".", "/")}` })),
  ...REPORT_ACTIONS.map((actionId) => ({ actionId, version: 1 as const, effect: reportOperation(actionId) === "query" ? "owner.query" as const : "owner.command" as const, owner: "Trust", legalOperations: [reportOperation(actionId)], inputContract: "ReportActionV1", privacy: "public" as const, readiness: "optional" as const, draftPersistence: noDraft, path: `/${actionId.replace(".", "/")}` })),
  { actionId: "presentation.share_surface", version: 1, effect: "presentation.intent", owner: "SurfaceSessionAuthority", legalOperations: ["present"], inputContract: "PresentationShareSurfaceV1", privacy: "public", readiness: "required", draftPersistence: noDraft },
  { actionId: "presentation.revoke_surface", version: 1, effect: "presentation.intent", owner: "SurfaceSessionAuthority", legalOperations: ["present"], inputContract: "PresentationRevokeSurfaceV1", privacy: "public", readiness: "required", draftPersistence: noDraft },
  { actionId: "presentation.reveal", version: 1, effect: "presentation.intent", owner: "SurfaceSessionAuthority", legalOperations: ["present"], inputContract: "PresentationRevealV1", privacy: "public", readiness: "required", draftPersistence: noDraft },
  { actionId: "presentation.receive", version: 1, effect: "presentation.intent", owner: "SurfaceSessionAuthority", legalOperations: ["present"], inputContract: "PresentationReceiveV1", privacy: "public", readiness: "required", draftPersistence: noDraft, internal: true },
] as const);
export const PRODUCT_CONTROL_DESCRIPTORS = descriptors;
const workbenchSnapshot = (herdr: HerdrHost): Promise<WorkbenchSnapshotV1> => herdr.snapshot();
/** The sole Product Control read boundary for the projection's owner facts. */
export const createProductControlQueryDispatcher = (parts: ProductControlQueryOwners): ProductControlQuery["query"] => {
  function query(action: typeof PRODUCT_CONTROL_QUERY_ACTIONS.connections, input?: ConnectionQueryV1): Promise<ConnectionSnapshotV1>;
  function query(action: typeof PRODUCT_CONTROL_QUERY_ACTIONS.catalogueModels | typeof PRODUCT_CONTROL_QUERY_ACTIONS.catalogueTools): Promise<ProductControlCatalogueSearchPageV1>;
  function query(action: typeof PRODUCT_CONTROL_QUERY_ACTIONS.agents): Promise<AgentSnapshotV1>;
  function query(action: typeof PRODUCT_CONTROL_QUERY_ACTIONS.packages): Promise<PackageSnapshotV1>;
  function query(action: typeof PRODUCT_CONTROL_QUERY_ACTIONS.workbench): Promise<WorkbenchSnapshotV1>;
  function query(action: typeof PRODUCT_CONTROL_QUERY_ACTIONS.toolkits): Promise<ToolkitSnapshotV1>;
  function query(action: typeof PRODUCT_CONTROL_QUERY_ACTIONS.channels): Promise<ChannelDeliverySnapshotV1>;
  function query(action: typeof PRODUCT_CONTROL_QUERY_ACTIONS.productState): Promise<ProductStateSnapshotV1>;
  function query(action: typeof PRODUCT_CONTROL_QUERY_ACTIONS.policyExplanation, input: PolicyExplanationQueryV1): Promise<PolicyExplanationV1>;
  function query(action: typeof PRODUCT_CONTROL_QUERY_ACTIONS.catalogueSearch, input: CatalogueSearchQueryV1): Promise<ProductControlCatalogueSearchPageV1>;
  function query(action: typeof PRODUCT_CONTROL_QUERY_ACTIONS.enclavisAccount): Promise<EnclavisAccountSnapshotV1>;
  function query(action: typeof PRODUCT_CONTROL_QUERY_ACTIONS.usage): Promise<UsageSnapshotV1>;
  async function query(action: ProductControlQueryActionV1, input?: PolicyExplanationQueryV1 | CatalogueSearchQueryV1 | ConnectionQueryV1): Promise<ConnectionSnapshotV1 | ProductControlCatalogueSearchPageV1 | AgentSnapshotV1 | PackageSnapshotV1 | WorkbenchSnapshotV1 | ToolkitSnapshotV1 | ChannelDeliverySnapshotV1 | ProductStateSnapshotV1 | PolicyExplanationV1 | EnclavisAccountSnapshotV1 | UsageSnapshotV1> {
    if (action === PRODUCT_CONTROL_QUERY_ACTIONS.connections) return parts.connections.snapshot((input as ConnectionQueryV1 | undefined) ?? { authorityId: "local" });
    if (action === PRODUCT_CONTROL_QUERY_ACTIONS.enclavisAccount) return parts.enclavisAccount();
    if (action === PRODUCT_CONTROL_QUERY_ACTIONS.usage) return parts.usage();
    if (action === PRODUCT_CONTROL_QUERY_ACTIONS.catalogueModels) return parts.catalogue.search({ resourceKind: "model" });
    if (action === PRODUCT_CONTROL_QUERY_ACTIONS.catalogueTools) return parts.catalogue.search({ resourceKind: "tool" });
    if (action === PRODUCT_CONTROL_QUERY_ACTIONS.agents) return parts.agents.snapshot({});
    if (action === PRODUCT_CONTROL_QUERY_ACTIONS.packages) return parts.packages.snapshot();
    if (action === PRODUCT_CONTROL_QUERY_ACTIONS.workbench) return workbenchSnapshot(parts.herdr);
    if (action === PRODUCT_CONTROL_QUERY_ACTIONS.toolkits) return parts.toolkits.snapshot({});
    if (action === PRODUCT_CONTROL_QUERY_ACTIONS.channels) return parts.channels.snapshot();
    if (action === PRODUCT_CONTROL_QUERY_ACTIONS.policyExplanation) {
      if (input === undefined) throw new Error("Catalogue policy explanation requires input");
      // SAFETY: the overload binds this action to PolicyExplanationQueryV1.
      return parts.catalogue.explainPolicy(input as PolicyExplanationQueryV1);
    }
    if (action === PRODUCT_CONTROL_QUERY_ACTIONS.catalogueSearch) {
      if (input === undefined) throw new Error("Catalogue search requires input");
      // SAFETY: the overload binds this action to CatalogueSearchQueryV1.
      return parts.catalogue.search(input as CatalogueSearchQueryV1);
    }
    return parts.productState.get();
  }
  return query;
};
export const createProductControlQuery = (parts: ProductControlQueryOwners): ProductControlQuery => ({ query: createProductControlQueryDispatcher(parts) });
type ControlWire = { readonly schema?: WireValue; readonly operation?: WireValue; readonly actionId?: WireValue; readonly input?: WireValue };
type AjvSchema = { readonly type?: string; readonly required?: readonly string[]; readonly additionalProperties?: boolean; readonly properties?: Readonly<{ [key: string]: AjvSchema }>; readonly const?: string; readonly enum?: readonly string[]; readonly pattern?: string };
type AjvValidator = (value: WireObject) => boolean;
type Ajv = { compile(schema: AjvSchema): AjvValidator };
const ajv: Ajv = new AjvModule.Ajv2020({ allErrors: false, strict: false });
/** The envelope every control request carries, published as is in the API document. */
export const PRODUCT_CONTROL_ENVELOPE_SCHEMA = { type: "object", required: ["schema", "operation"], additionalProperties: false, properties: { schema: { const: "connect.control.v1" }, operation: { enum: ["discover", "describe", "query", "validate", "prepare", "commit", "inspect", "resume", "cancel", "retry", "present"] }, actionId: { type: "string", pattern: "^[a-z][a-z0-9_.-]{1,127}$" }, input: { type: "object" } } } as const;
const envelopeValidator = ajv.compile(PRODUCT_CONTROL_ENVELOPE_SCHEMA);
const controlOperation = (value: WireValue | undefined): ProductControlOperationV1 | undefined => value === "discover" || value === "describe" || value === "query" || value === "validate" || value === "prepare" || value === "commit" || value === "inspect" || value === "resume" || value === "cancel" || value === "retry" || value === "present" ? value : undefined;
const wire = (value: WireObject): ControlWire | undefined => {
  if (!envelopeValidator(value)) return undefined;
  // SAFETY: the AJV schema above establishes the envelope's exact fields and value types.
  return value as ControlWire;
};
const object = (value: WireValue | undefined): WireObject | undefined => isWireObject(value) ? value : undefined;
const exact = (item: WireObject, keys: readonly string[]): boolean => Object.keys(item).every((key) => keys.includes(key));
/* A run or trial of a tool with actions names one; null when the name is not an action name. */
const actionOf = (item: WireObject): { readonly action?: string } | null => item.action === undefined ? {} : typeof item.action === "string" && /^[a-z][a-z0-9_]{0,62}$/.test(item.action) ? { action: item.action } : null;
const boundedId = (value: WireValue | undefined): value is string => isWireText(value) && value.length > 0 && value.length <= 256;
const invocationDigest = (value: WireValue | undefined): value is string => isWireText(value) && /^[0-9a-f]{64}$/.test(value);
const inspectInvocation = (value: WireValue | undefined): InvocationInspectV1 | undefined => {
  const item = object(value);
  if (item === undefined || !exact(item, ["authorityId", "invocationId", "continuationId"]) || (item.authorityId !== undefined && item.authorityId !== "local" && item.authorityId !== "enclavis") || (item.invocationId !== undefined && !invocationDigest(item.invocationId)) || (item.continuationId !== undefined && !invocationDigest(item.continuationId))) return undefined;
  const authorityId: "local" | "enclavis" | undefined = item.authorityId === "local" || item.authorityId === "enclavis" ? item.authorityId : undefined;
  const base: InvocationInspectV1 = { kind: "invocation_inspect", schema: "InvocationInspectRequestV1", ...(authorityId === undefined ? {} : { authorityId }) };
  if (item.invocationId === undefined && item.continuationId === undefined) return base;
  if (item.invocationId === undefined) return { ...base, continuationId: item.continuationId };
  if (item.continuationId === undefined) return { ...base, invocationId: item.invocationId };
  return { ...base, invocationId: item.invocationId, continuationId: item.continuationId };
};
const targetInvocation = (value: WireValue | undefined, kind: "invocation_cancel" | "invocation_retry"): InvocationCancelV1 | InvocationRetryV1 | undefined => {
  const item = object(value);
  return item !== undefined && exact(item, ["authorityId", "invocationId", "continuationId"]) && (item.authorityId === undefined || item.authorityId === "local" || item.authorityId === "enclavis") && invocationDigest(item.invocationId) && invocationDigest(item.continuationId)
    ? { kind, schema: "InvocationInspectRequestV1", ...(item.authorityId === undefined ? {} : { authorityId: item.authorityId }), invocationId: item.invocationId, continuationId: item.continuationId }
    : undefined;
};
const confirmation = (value: WireValue | undefined): OwnerConfirmationV1 | undefined => {
  const item = object(value);
  if (item === undefined || !isWireText(item.planId) || !isWireText(item.planDigest) || !/^[a-f0-9]{64}$/.test(item.planDigest) || (item.decision !== "approve" && item.decision !== "deny") || (item.recoveryChoice !== undefined && item.recoveryChoice !== "complete_original_generation" && item.recoveryChoice !== "rollback_original_generation")) return undefined;
  const result: OwnerConfirmationV1 = { kind: "confirmation", planId: item.planId, planDigest: item.planDigest, decision: item.decision };
  if (item.recoveryChoice !== undefined) result.recoveryChoice = item.recoveryChoice;
  return result;
};
const stateAuthority = (item: WireObject): string | undefined => item.authority === undefined ? undefined : isWireText(item.authority) && /^[A-Za-z0-9_-]{1,128}$/.test(item.authority) ? item.authority : undefined;
const policyFor = (id: string): ProductStateDraftPolicyV1 | undefined => {
  const item = descriptors.find((candidate) => candidate.actionId === id);
  return item === undefined ? undefined : { actionId: item.actionId, version: 1, classification: item.draftPersistence.classification, fields: item.draftPersistence.fields, credentialReferences: item.draftPersistence.credentialReferences };
};
const action = (id: string, operation: ProductControlOperationV1, value: WireValue | undefined, draftPolicy?: ProductStateDraftPolicyV1): ProductControlActionV1 | undefined => {
  if (operation === "commit" && ["connections.add", "connections.add_tool_source", "connections.add_agentcard", "connections.reauthorize", "connections.edit", "connections.disconnect", "connections.select_model", "connections.configure_model_route", "agents.attach", "agents.update", "toolkits.configure", "packages.install", "channels.configure"].includes(id)) return confirmation(value);
  if (operation === "commit" && (id === "workbench.update" || id === "product.update")) return confirmation(value);
  if (id === PRODUCT_CONTROL_QUERY_ACTIONS.policyExplanation && operation === "query") {
    const query = parsePolicyExplanationQuery(value);
    return query === undefined ? undefined : { kind: "catalogue_explain_policy", query };
  }
  if (id === PRODUCT_CONTROL_QUERY_ACTIONS.catalogueSearch && operation === "query") {
    const query = parseCatalogueSearchQuery(value);
    return query === undefined ? undefined : { kind: "catalogue_search", query };
  }
  if (id === PRODUCT_CONTROL_QUERY_ACTIONS.enclavisAccount && operation === "query" && object(value) !== undefined && Object.keys(object(value)!).length === 0) return { kind: "enclavis_account_snapshot" };
  if (id === "enclavis.sign_in" && operation === "commit" && object(value) !== undefined && Object.keys(object(value)!).length === 0) return { kind: "enclavis_sign_in" };
  if (id === "enclavis.cancel_sign_in" && operation === "commit" && object(value) !== undefined && Object.keys(object(value)!).length === 0) return { kind: "enclavis_cancel_sign_in" };
  if (id === "enclavis.sign_out" && operation === "commit" && object(value) !== undefined && Object.keys(object(value)!).length === 0) return { kind: "enclavis_sign_out" };
  if (id === "enclavis.retry" && operation === "commit" && object(value) !== undefined && Object.keys(object(value)!).length === 0) return { kind: "enclavis_retry" };
  if (id === "enclavis.allow" && operation === "commit" && object(value) !== undefined && Object.keys(object(value)!).length === 0) return { kind: "enclavis_allow" };
  if (id === "agents.import_preview" && operation === "query" && object(value) !== undefined && Object.keys(object(value)!).length === 0) return { kind: "agent_import_preview" };
  if ((id === "browser.status" && operation === "query") || ((id === "browser.open_store" || id === "browser.remove") && operation === "commit")) return object(value) !== undefined && Object.keys(object(value)!).length === 0 ? { kind: id === "browser.status" ? "browser_status" : id === "browser.remove" ? "browser_remove" : "browser_store" } : undefined;
  if (id === "browser.setup" && operation === "commit") { const item = object(value); return item !== undefined && exact(item, ["browser"]) && isWireText(item.browser) && item.browser.length <= 64 ? { kind: "browser_setup", browser: item.browser } : undefined; }
  if (id === "agents.import" && operation === "commit") { const item = object(value); return item !== undefined && exact(item, ["itemIds"]) && Array.isArray(item.itemIds) && item.itemIds.length > 0 && item.itemIds.length <= 256 && item.itemIds.every((itemId) => isWireText(itemId) && /^[a-f0-9]{32}$/.test(itemId)) ? { kind: "agent_import", itemIds: item.itemIds as string[] } : undefined; }
  if (id === "community.read" && operation === "query") { const item = object(value); return item !== undefined && exact(item, ["q", "offset"]) && (item.q === undefined || isWireText(item.q) && item.q.length <= 100) && (item.offset === undefined || Number.isSafeInteger(item.offset) && Number(item.offset) >= 0 && Number(item.offset) <= 100_000) ? { kind: "community_read", ...(item.q === undefined ? {} : { q: item.q as string }), ...(item.offset === undefined ? {} : { offset: Number(item.offset) }) } : undefined; }
  if (id === "community.change" && operation === "commit") { const change = parseCommunityChange(value); return change === undefined ? undefined : { kind: "community_change", change }; }
  if (id === "feedback.preview" && operation === "query") { const item = object(value); return item !== undefined && exact(item, ["text"]) && (item.text === undefined || isWireText(item.text) && item.text.length <= 8000) ? { kind: "feedback_preview", ...(item.text === undefined ? {} : { text: item.text as string }) } : undefined; }
  if (id === "feedback.send" && operation === "commit") { const note = parseFeedbackNote(value); return note === undefined ? undefined : { kind: "feedback_send", note }; }
  if (id === "enclavis.room_wake" && (operation === "commit" || operation === "validate")) { const change = parseRoomWakeChange(value); return change === undefined ? undefined : { kind: "enclavis_room_wake", change }; }
  if (id === "packages.sources" && operation === "query") { const query = parsePackageSourceSearch(value); return query === undefined ? undefined : { kind: "package_source_search", query }; }
  if (id === "built_tools.read" && operation === "query") { const item = object(value); return item !== undefined && exact(item, ["start", "show"]) && (item.start === undefined || Number.isSafeInteger(item.start) && Number(item.start) >= 0) && (item.show === undefined || typeof item.show === "string" && /^[a-z][a-z0-9_]{0,62}$/.test(item.show)) ? { kind: "built_tools_read", ...(item.start === undefined ? {} : { start: Number(item.start) }), ...(item.show === undefined ? {} : { show: item.show as string }) } : undefined; }
  if (id === "built_tools.files" && operation === "query") {
    const item = object(value);
    const texts = item?.texts;
    const fits = item !== undefined && exact(item, ["name", "version", "texts", "against"]) && typeof item.name === "string" && /^[a-z][a-z0-9_]{0,62}$/.test(item.name) && Number.isSafeInteger(item.version) && Number(item.version) >= 1
      && (item.against === undefined || Number.isSafeInteger(item.against) && Number(item.against) >= 1 && texts === undefined)
      && (texts === undefined || texts === "all" || texts === "skills" || Array.isArray(texts) && texts.length <= 32 && texts.every((path) => typeof path === "string" && path.length <= 200));
    return fits ? { kind: "built_tools_files", name: item.name as string, version: Number(item.version), ...(texts === undefined ? {} : { texts: texts as "all" | "skills" | string[] }), ...(item.against === undefined ? {} : { against: Number(item.against) }) } : undefined;
  }
  if (id === "built_tools.decide" && operation === "commit") {
    const item = object(value);
    if (item === undefined || !exact(item, ["name", "version", "decision", "packages"]) || item.packages !== undefined && !(Array.isArray(item.packages) && item.packages.length <= 500 && item.packages.every((each) => typeof each === "string" && each.length <= 300)) || typeof item.name !== "string" || !/^[a-z][a-z0-9_]{0,62}$/.test(item.name) || !Number.isSafeInteger(item.version) || Number(item.version) < 1 || !(item.decision === "make_live" || item.decision === "decline" || item.decision === "rollback" || item.decision === "retire")) return undefined;
    return { kind: "built_tools_decide", name: item.name, version: Number(item.version), decision: item.decision, ...(item.packages === undefined ? {} : { packages: item.packages as string[] }) };
  }
  if (id === "built_tools.rename" && operation === "commit") { const item = object(value); return item !== undefined && exact(item, ["name", "to"]) && typeof item.name === "string" && /^[a-z][a-z0-9_]{0,62}$/.test(item.name) && typeof item.to === "string" && item.to.length <= 64 ? { kind: "built_tools_rename", name: item.name, to: item.to } : undefined; }
  if (id === "built_tools.add" && operation === "commit") {
    const item = object(value);
    if (item !== undefined && exact(item, ["name", "version", "to"]) && typeof item.name === "string" && /^[a-z][a-z0-9_]{0,62}$/.test(item.name) && Number.isSafeInteger(item.version) && Number(item.version) >= 1 && typeof item.to === "string" && item.to.length <= 64) return { kind: "built_tools_add", copy: { name: item.name, version: Number(item.version), to: item.to } };
    return item !== undefined && exact(item, ["text", "agentId"]) && typeof item.text === "string" && item.text.length <= 1_048_576 && boundedId(item.agentId) ? { kind: "built_tools_add", file: { text: item.text, agentId: item.agentId } } : undefined;
  }
  if (id === "connections.rename" && operation === "commit") { const item = object(value); return item !== undefined && exact(item, ["connectionId", "label", "description"]) && boundedId(item.connectionId) && isWireText(item.label) && item.label.length <= 256 && typeof item.description === "string" && item.description.length <= 600 ? { kind: "connection_rename", connectionId: item.connectionId, label: item.label, description: item.description } : undefined; }
  if (id === "built_tools.trial" && operation === "commit") {
    const item = object(value);
    const input = item === undefined ? undefined : object(item.input);
    return item !== undefined && exact(item, ["name", "version", "action", "input"]) && typeof item.name === "string" && /^[a-z][a-z0-9_]{0,62}$/.test(item.name) && actionOf(item) !== null && Number.isSafeInteger(item.version) && Number(item.version) >= 1 && input !== undefined ? { kind: "built_tools_trial", name: item.name, version: Number(item.version), ...actionOf(item), input } : undefined;
  }
  if (id === "built_tools.run" && operation === "commit") {
    const item = object(value);
    const input = item === undefined ? undefined : object(item.input);
    return item !== undefined && exact(item, ["name", "action", "input"]) && typeof item.name === "string" && /^[a-z][a-z0-9_]{0,62}$/.test(item.name) && actionOf(item) !== null && input !== undefined ? { kind: "built_tools_run", name: item.name, ...actionOf(item), input } : undefined;
  }
  if (id === "built_tools.data" && operation === "query") { const item = object(value); return item !== undefined && exact(item, ["name", "table"]) && typeof item.name === "string" && /^[a-z][a-z0-9_]{0,62}$/.test(item.name) && (item.table === undefined || typeof item.table === "string" && item.table.length <= 128) ? { kind: "built_tools_data", name: item.name, ...(typeof item.table === "string" ? { table: item.table } : {}) } : undefined; }
  if (id === "built_tools.data_change" && operation === "commit") { const item = object(value); return item !== undefined && exact(item, ["name", "change"]) && typeof item.name === "string" && /^[a-z][a-z0-9_]{0,62}$/.test(item.name) && (item.change === "export" || item.change === "clear") ? { kind: "built_tools_data_change", name: item.name, change: item.change } : undefined; }
  if (id === "built_tools.screen" && operation === "commit") { const item = object(value); return item !== undefined && exact(item, ["name"]) && typeof item.name === "string" && /^[a-z][a-z0-9_]{0,62}$/.test(item.name) ? { kind: "built_tools_screen", name: item.name } : undefined; }
  if (id === "built_tools.skill" && operation === "commit") {
    const item = object(value);
    return item !== undefined && exact(item, ["name", "version", "skill", "text"]) && typeof item.name === "string" && /^[a-z][a-z0-9_]{0,62}$/.test(item.name) && Number.isSafeInteger(item.version) && Number(item.version) >= 1 && typeof item.skill === "string" && /^[a-z0-9][a-z0-9_-]{0,62}$/.test(item.skill) && (item.text === undefined || typeof item.text === "string" && item.text.length <= 1_048_576)
      ? { kind: "built_tools_skill", name: item.name, version: Number(item.version), skill: item.skill, ...(typeof item.text === "string" ? { text: item.text } : {}) } : undefined;
  }
  if (id === "built_tools.source" && operation === "commit") { const change = parseToolSource(value); return change === undefined ? undefined : { kind: "built_tools_source", change }; }
  if (id === "built_tools.restore" && operation === "commit") { const item = object(value); return item !== undefined && exact(item, ["name", "version"]) && typeof item.name === "string" && /^[a-z][a-z0-9_]{0,62}$/.test(item.name) && Number.isSafeInteger(item.version) && Number(item.version) >= 1 ? { kind: "built_tools_restore", name: item.name, version: Number(item.version) } : undefined; }
  if (id === "trust.read" && operation === "query") { const item = object(value); return item !== undefined && exact(item, []) ? { kind: "trust_read" } : undefined; }
  if ((id === "trust.preview" && operation === "query") || (id === "trust.change" && operation === "commit")) {
    const item = object(value);
    const fits = item !== undefined && (exact(item, ["preset"]) && isWireText(item.preset) && item.preset.length <= 32
      || exact(item, ["scope", "key", "value"]) && isWireText(item.scope) && item.scope.length <= 300 && isWireText(item.key) && item.key.length <= 64 && (item.value === null || item.value === "inherit" || typeof item.value === "boolean" || Number.isSafeInteger(item.value)));
    return fits ? { kind: id === "trust.preview" ? "trust_preview" : "trust_change", change: item as unknown as TrustChangeV1 } : undefined;
  }
  if (id === "projects.read" && operation === "query") { const item = object(value); return item !== undefined && exact(item, []) ? { kind: "projects_read" } : undefined; }
  if (id === "projects.change" && operation === "commit") { const change = parseProjectChange(value); return change === undefined ? undefined : { kind: "projects_change", change }; }
  if (id === "skills.read" && operation === "query") { const query = parseSkillRead(value); return query === undefined ? undefined : { kind: "skills_read", query }; }
  if (id === "skills.change" && operation === "commit") { const change = parseSkillChange(value); return change === undefined ? undefined : { kind: "skills_change", change }; }
  if (id === "memory.read" && operation === "query") {
    const item = object(value), backfill = item === undefined ? undefined : parseBackfillQuery(item.backfill);
    return item !== undefined && exact(item, ["search", "backfill"]) && (item.search === undefined || isWireText(item.search) && item.search.length <= 200) && backfill !== undefined ? { kind: "memory_read", ...(item.search === undefined ? {} : { search: item.search }), ...(backfill === null ? {} : { backfill }) } : undefined;
  }
  if (id === "memory.change" && operation === "commit") {
    const item = object(value);
    if (item === undefined) return undefined;
    if (exact(item, ["op", "itemId"]) && item.op === "forget" && Number.isSafeInteger(item.itemId) && Number(item.itemId) >= 1) return { kind: "memory_change", change: { op: "forget", itemId: Number(item.itemId) } };
    if (exact(item, ["op"]) && item.op === "forget_all") return { kind: "memory_change", change: { op: "forget_all" } };
    if (item.op === "sessions" && exact(item, ["op", "project", "enabled"]) && isWireText(item.project) && item.project.trim() !== "" && item.project.length <= 1024 && !item.project.includes("\0") && typeof item.enabled === "boolean") return { kind: "memory_change", change: { op: "sessions", project: item.project, enabled: item.enabled } };
    if (item.op === "import" && exact(item, ["op", "from", "session", "to", "project"]) && (item.from === "claude-code" || item.from === "codex" || item.from === "opencode") && (item.to === "claude-code" || item.to === "opencode" || item.to === "pi") && isWireText(item.session) && /^[\w.:-]{1,128}$/.test(item.session) && isWireText(item.project) && item.project.trim() !== "" && item.project.length <= 1024 && !item.project.includes("\0")) return { kind: "memory_change", change: { op: "import", from: item.from, session: item.session, to: item.to, project: item.project } };
    const backfill = parseBackfillChange(item);
    if (backfill !== undefined) return { kind: "memory_change", change: backfill };
    if (exact(item, ["op", "agentId", "mode"]) && item.op === "mode" && boundedId(item.agentId) && (item.mode === "on" || item.mode === "learn_only" || item.mode === "private")) return { kind: "memory_change", change: { op: "mode", agentId: item.agentId, mode: item.mode } };
    // A higher limit lets Brain spend more, so it is a Trust change and takes the Connect window as other looser choices do.
    return exact(item, ["op", "cents"]) && item.op === "spend" && Number.isSafeInteger(item.cents) ? { kind: "trust_change", change: { scope: "home", key: "memory_spend", value: Number(item.cents) } } : undefined;
  }
  if (id === "events.read" && operation === "query") { const item = object(value); return item !== undefined && exact(item, []) ? { kind: "events_read" } : undefined; }
  if (id === "events.change" && operation === "commit") {
    const item = object(value);
    const names = ["approval.waiting", "run.finished", "run.failed", "schedule.paused", "needs.attention"];
    if (item === undefined || !exact(item, ["op", "hookId", "address", "events"]) || typeof item.op !== "string" || !["add", "pause", "resume", "remove", "new_secret"].includes(item.op) || item.hookId !== undefined && !(isWireText(item.hookId) && item.hookId.length <= 64) || item.address !== undefined && !(isWireText(item.address) && item.address.length <= 2048) || item.events !== undefined && !(Array.isArray(item.events) && item.events.length <= 5 && item.events.every((name) => typeof name === "string" && names.includes(name)))) return undefined;
    return { kind: "events_change", change: item as unknown as EventHookChangeV1 };
  }
  if (id === "tokens.read" && operation === "query") { const item = object(value); return item !== undefined && exact(item, ["agentId"]) && isWireText(item.agentId) && item.agentId.length <= 64 ? { kind: "tokens_read", agentId: item.agentId } : undefined; }
  if (id === "tokens.change" && operation === "commit") {
    const item = object(value);
    if (item === undefined || !exact(item, ["op", "agentId", "name", "lifetimeMs", "tokenId", "overlapMs", "requestId", "models"]) || !(item.op === "make" || item.op === "delegate" || item.op === "revoke" || item.op === "rotate" || item.op === "link_command" || item.op === "allow_sign_in" || item.op === "deny_sign_in") || item.op === "rotate" && item.tokenId === undefined || item.overlapMs !== undefined && !(item.op === "rotate" && Number.isSafeInteger(item.overlapMs)) || item.requestId !== undefined && !(isWireText(item.requestId) && item.requestId.length <= 64) || !(isWireText(item.agentId) && item.agentId.length <= 64) || item.name !== undefined && !(isWireText(item.name) && item.name.length <= 80) || item.lifetimeMs !== undefined && !(item.lifetimeMs === null || Number.isSafeInteger(item.lifetimeMs)) || item.tokenId !== undefined && !(isWireText(item.tokenId) && item.tokenId.length <= 80) || item.op === "delegate" && item.agentId !== "delegation" || item.models !== undefined && !(item.op === "delegate" && Array.isArray(item.models) && item.models.length <= 256 && item.models.every((model) => isWireText(model) && model.length <= 256))) return undefined;
    return { kind: "tokens_change", change: item as unknown as { op: "make" | "delegate" | "revoke" | "rotate" | "link_command" | "allow_sign_in" | "deny_sign_in"; agentId: string } };
  }
  if (id === "schedules.change" && operation === "commit") {
    const item = object(value);
    const ops = ["create", "make_live", "decline", "edit", "resume", "pause", "remove", "run_now", "stop", "new_secret", "public"];
    if (item === undefined || !exact(item, ["op", "scheduleId", "tool", "action", "input", "when", "agentId", "invocationId", "public", "wakeWrites"]) || !publicChangeValid(item) || item.wakeWrites !== undefined && !(item.op === "make_live" && typeof item.wakeWrites === "boolean") || item.invocationId !== undefined && !(item.op === "stop" && isWireText(item.invocationId) && item.invocationId.length <= 128) || typeof item.op !== "string" || !ops.includes(item.op) || item.scheduleId !== undefined && !(isWireText(item.scheduleId) && item.scheduleId.length <= 64) || item.tool !== undefined && !(isWireText(item.tool) && /^[a-z][a-z0-9_]{0,62}$/.test(item.tool)) || item.action !== undefined && !(isWireText(item.action) && /^[a-z][a-z0-9_]{0,62}$/.test(item.action)) || item.input !== undefined && object(item.input) === undefined || item.when !== undefined && object(item.when) === undefined || item.agentId !== undefined && !(isWireText(item.agentId) && item.agentId.length <= 64)) return undefined;
    return { kind: "schedules_change", change: item as unknown as ScheduleChangeV1 };
  }
  if (id === "invocations.tool_calls" && operation === "query") {
    const item = object(value);
    if (item === undefined || !exact(item, ["limit", "offset", "tool", "failed", "waiting"]) || item.limit !== undefined && !(Number.isSafeInteger(item.limit) && Number(item.limit) >= 1 && Number(item.limit) <= 200) || item.offset !== undefined && !(Number.isSafeInteger(item.offset) && Number(item.offset) >= 0) || item.tool !== undefined && !(isWireText(item.tool) && item.tool.length <= 256) || item.failed !== undefined && typeof item.failed !== "boolean" || item.waiting !== undefined && typeof item.waiting !== "boolean") return undefined;
    return { kind: "tool_call_log", query: { ...(item.limit === undefined ? {} : { limit: Number(item.limit) }), ...(item.offset === undefined ? {} : { offset: Number(item.offset) }), ...(item.tool === undefined ? {} : { tool: item.tool }), ...(item.failed === undefined ? {} : { failed: item.failed }), ...(item.waiting === undefined ? {} : { waiting: item.waiting }) } };
  }
  if (id === "invocations.plan_limits" && operation === "query" && object(value) !== undefined && Object.keys(object(value)!).length === 0) return { kind: "plan_limits" };
  if (id === PRODUCT_CONTROL_QUERY_ACTIONS.usage && operation === "query") { const query = parseUsageQuery(value); return query === undefined ? undefined : { kind: "usage_query", query }; }
  if (id === PRODUCT_CONTROL_QUERY_ACTIONS.productState) { const item = object(value); const authority = item === undefined ? undefined : stateAuthority(item); if (item === undefined || (item.authority !== undefined && authority === undefined)) return undefined; const result: ProductStateReadV1 = { kind: "product_state_get" }; if (authority !== undefined) result.authority = authority; return result; }
  if (id === "product_state.patch" || id === "product_state.clear") {
    const item = object(value); if (item === undefined) return undefined;
    const authority = stateAuthority(item); const expected = item.expectedGeneration;
    if ((item.authority !== undefined && authority === undefined) || (expected !== undefined && (!Number.isSafeInteger(expected) || Number(expected) < 0))) return undefined;
    if (id === "product_state.clear") { if (!Object.keys(item).every((key) => ["authority", "expectedGeneration"].includes(key))) return undefined; const result: ProductStateClearV1 = { kind: "product_state_clear" }; if (authority !== undefined) result.authority = authority; if (expected !== undefined) result.expectedGeneration = Number(expected); return result; }
    const state = parseProductState(item.state, draftPolicy); if (!Object.keys(item).every((key) => ["state", "authority", "expectedGeneration"].includes(key)) || state === undefined) return undefined; const result: ProductStatePatchV1 = { kind: "product_state_patch", state }; if (authority !== undefined) result.authority = authority; if (expected !== undefined) result.expectedGeneration = Number(expected); return result;
  }
  if (id === "connections.add" || id === "connections.add_tool_source" || id === "connections.add_agentcard" || id === "connections.reauthorize" || id === "connections.edit" || id === "connections.disconnect" || id === "connections.select_model" || id === "connections.configure_model_route") return parseConnectionCommand(value);
  if (id === "channels.configure") return parseChannelCommand(value);
  if (id === "agents.attach") return parseAgentCommand(value);
  if (id === "agents.update") return parseAgentCommand({ ...(object(value) ?? {}), kind: "update" });
  if (id === "workbench.update" && operation === "prepare" && object(value) !== undefined && Object.keys(object(value)!).length === 0) return { kind: "workbench_update" };
  if (id === "product.update" && operation === "prepare" && object(value) !== undefined && Object.keys(object(value)!).length === 0) return { kind: "product_update" };
  if (id === "product.update" && operation === "query" && object(value) !== undefined && Object.keys(object(value)!).length === 0) return { kind: "product_update_kept" };
  if (id === "toolkits.configure") return parseToolkitCommand(value);
  if (id === "packages.install") return parsePackageCommand(value);
  if (id === "packages.recipe") { const parsed = parsePackageRecipeReference(JSON.stringify(value)); if (parsed === undefined) return undefined; return { kind: "package_recipe", packageId: parsed.reference.packageId, revision: parsed.reference.revision, contributionId: parsed.reference.contributionId, credential: parsed.credential }; }
  const item = object(value); if (item === undefined) return undefined;
  if (id === "invocations.inspect" && operation === "inspect") return inspectInvocation(value);
  if (id === "invocations.resume" && operation === "resume" && exact(item, ["authorityId", "invocationId", "continuationId", "decision", "remember", "via"]) && (item.via === undefined || item.via === "notification") && (item.authorityId === undefined || item.authorityId === "local" || item.authorityId === "enclavis") && invocationDigest(item.invocationId) && invocationDigest(item.continuationId) && (item.decision === "approve" || item.decision === "deny") && (item.remember === undefined || (item.remember === true || item.remember === "session") && item.decision === "approve" && item.authorityId !== "enclavis")) return { kind: "invocation_resume", ...(item.authorityId === undefined ? {} : { authorityId: item.authorityId }), invocationId: item.invocationId, continuationId: item.continuationId, decision: item.decision, ...(item.remember === true || item.remember === "session" ? { remember: item.remember } : {}), ...(item.via === "notification" ? { via: item.via } : {}) };
  if (id === "invocations.cancel" && operation === "cancel") return targetInvocation(value, "invocation_cancel");
  if (id === "invocations.retry" && operation === "retry") return targetInvocation(value, "invocation_retry");
  if (id === "mcp_apps.open" && operation === "present" && exact(item, ["artifactId", "authorityId", "sha256", "mediaType", "size", "mcpApp", "declaredArtifactIds"]) && boundedId(item.artifactId)) {
    if (item.authorityId === undefined || item.authorityId === "local") return { kind: "mcp_app_open", artifactId: item.artifactId, ...(item.authorityId === undefined ? {} : { authorityId: "local" }) };
    if (item.authorityId !== "enclavis" || !isWireText(item.sha256) || !/^[a-f0-9]{64}$/.test(item.sha256) || !isWireText(item.mediaType) || !Number.isSafeInteger(item.size) || Number(item.size) < 1 || Number(item.size) > 512 * 1024 || item.mcpApp !== true || !Array.isArray(item.declaredArtifactIds) || !item.declaredArtifactIds.every((value) => boundedId(value))) return undefined;
    return { kind: "mcp_app_open", artifactId: item.artifactId, authorityId: "enclavis", sha256: item.sha256, mediaType: item.mediaType, size: Number(item.size), mcpApp: true, declaredArtifactIds: item.declaredArtifactIds as string[] };
  }
  if (id === "mcp_apps.read" && operation === "query" && exact(item, ["bridgeToken", "artifactId"]) && boundedId(item.bridgeToken) && boundedId(item.artifactId)) return { kind: "mcp_app_read", bridgeToken: item.bridgeToken, artifactId: item.artifactId };
  if (id === "product.pause" && operation === "query" && exact(item, [])) return { kind: "connect_paused" };
  if (id === "product.pause" && operation === "commit" && exact(item, ["paused"]) && typeof item.paused === "boolean") return { kind: "connect_pause", paused: item.paused };
  if (id === "product.harness_updates" && (operation === "query" && exact(item, []) || operation === "commit" && exact(item, ["on"]) && typeof item.on === "boolean")) return { kind: "harness_updates", ...(operation === "commit" ? { on: item.on === true } : {}) };
  if (id === "removals.hold" && operation === "commit" && exact(item, ["kind", "itemId", "label", "input"]) && HELD_REMOVAL_KINDS.includes(item.kind as HeldRemovalKindV1) && boundedId(item.itemId) && isWireText(item.label) && item.label.length > 0 && item.label.length <= 200 && isWireObject(item.input)) return { kind: "removal_hold", hold: { kind: item.kind as HeldRemovalKindV1, itemId: item.itemId, label: item.label, input: item.input } };
  if (id === "removals.undo" && operation === "commit" && exact(item, ["holdId"]) && boundedId(item.holdId)) return { kind: "removal_undo", holdId: item.holdId };
  if (id === "calls.undo" && operation === "commit" && exact(item, ["invocationId"]) && typeof item.invocationId === "string" && /^[0-9a-f]{64}$/.test(item.invocationId)) return { kind: "call_undo", invocationId: item.invocationId };
  if (id === "connections.hold_sends" && operation === "commit" && exact(item, ["connectionId", "on"]) && boundedId(item.connectionId) && typeof item.on === "boolean") return { kind: "trust_change", change: { scope: `connection:${item.connectionId}`, key: "hold_sends", value: item.on } };
  if (id === "connections.debug_log" && operation === "query" && exact(item, ["connectionId"]) && boundedId(item.connectionId)) return { kind: "model_debug_log", connectionId: item.connectionId };
  if (id === "connections.debug_log" && operation === "commit" && exact(item, ["connectionId", "minutes"]) && boundedId(item.connectionId) && Number.isSafeInteger(item.minutes) && Number(item.minutes) >= 0 && Number(item.minutes) <= 1440) return { kind: "model_debug_log", connectionId: item.connectionId, minutes: Number(item.minutes) };
  if (id === "connections.tool_scope" && operation === "commit" && exact(item, ["agentId", "connectionId", "scope", "names", "always"]) && boundedId(item.agentId) && boundedId(item.connectionId) && (item.scope === "all" || item.scope === "read" || item.scope === "selected") && [item.names, item.always ?? []].every((list) => Array.isArray(list) && list.length <= 500 && list.every((name) => typeof name === "string" && name.length > 0 && name.length <= 256))) return { kind: "tool_scope", agentId: item.agentId, connectionId: item.connectionId, scope: item.scope, names: item.names as string[], ...(item.always === undefined ? {} : { always: item.always as string[] }) };
  if (id === "product.lifecycle" && operation === "commit" && exact(item, ["action"]) && (item.action === "stop" || item.action === "uninstall-preserve" || item.action === "uninstall-remove")) return { kind: "lifecycle", action: item.action };
  if (id === "product.status" && operation === "query" && exact(item, [])) return { kind: "product_status" };
  if (id === "notices.read" && operation === "query" && exact(item, [])) return { kind: "notices_read" };
  if (id === "packages.inspect_copies" && operation === "query" && exact(item, [])) return { kind: "skill_copies_inspect" };
  if (id === "agents.progress" && operation === "query" && exact(item, ["planId", "after"]) && boundedId(item.planId) && (item.after === undefined || Number.isSafeInteger(item.after) && Number(item.after) >= 0)) return { kind: "repair_progress", planId: item.planId, ...(item.after === undefined ? {} : { after: Number(item.after) }) };
  if (id === "product.changes" && operation === "query" && exact(item, ["after"])) {
    if (item.after === undefined) return { kind: "product_changes" };
    const after = object(item.after);
    return after !== undefined && exact(after, ["boot", "revision"]) && boundedId(after.boot) && Number.isSafeInteger(after.revision) && Number(after.revision) >= 0 ? { kind: "product_changes", after: { boot: after.boot, revision: Number(after.revision) } } : undefined;
  }
  if (id === "models.set_enabled" && operation === "commit" && exact(item, ["connectionId", "enabled", "operationKey"]) && boundedId(item.connectionId) && typeof item.enabled === "boolean" && (item.operationKey === undefined || isWireText(item.operationKey) && item.operationKey.length <= 256)) return { kind: "models_switch", switch: { connectionId: item.connectionId, enabled: item.enabled, ...(item.operationKey === undefined ? {} : { operationKey: item.operationKey }) } };
  if (id === "product.network" && operation === "query" && exact(item, [])) return { kind: "network_proxy_status" };
  if (id === "product.api" && operation === "query" && exact(item, [])) return { kind: "api_status" };
  if (id === "product.api" && operation === "commit" && exact(item, ["op"]) && (item.op === "on" || item.op === "replace" || item.op === "off")) return { kind: "api_change", op: item.op };
  if (id === "product.lan" && operation === "query" && exact(item, [])) return { kind: "lan_status" };
  if (id === "product.lan" && operation === "commit") return exact(item, ["op"]) && (item.op === "on" || item.op === "off" || item.op === "pair") ? { kind: "lan_change", change: { op: item.op } } : exact(item, ["op", "deviceId"]) && item.op === "remove" && boundedId(item.deviceId) ? { kind: "lan_change", change: { op: "remove", deviceId: item.deviceId } } : undefined;
  if (id === "product.telemetry" && operation === "query" && exact(item, [])) return { kind: "telemetry_status" };
  if (id === "product.telemetry" && operation === "commit" && exact(item, ["test"]) && item.test === true) return { kind: "telemetry_test" };
  if (id === "product.telemetry" && operation === "commit" && exact(item, ["setting"])) { const setting = item.setting === null ? null : isWireObject(item.setting) && isWireText(item.setting.endpoint) && (item.setting.headers === undefined || isWireText(item.setting.headers)) && Object.keys(item.setting).every((key) => key === "endpoint" || key === "headers") ? { endpoint: item.setting.endpoint, ...(item.setting.headers === undefined ? {} : { headers: item.setting.headers }) } : undefined; return setting === undefined ? undefined : { kind: "telemetry_set", setting }; }
  if (id === "product.command_line" && operation === "query" && exact(item, [])) return { kind: "command_line" };
  if (id === "product.command_line" && operation === "commit" && exact(item, ["op"]) && (item.op === "link" || item.op === "shell" || item.op === "remove")) return { kind: "command_line_change", op: item.op };
  if (id === "product.network" && operation === "commit" && exact(item, ["port"]) && Number.isInteger(item.port) && Number(item.port) >= 1024 && Number(item.port) <= 65_535) return { kind: "network_port_set", port: Number(item.port) };
  if (id === "product.network" && operation === "commit" && exact(item, ["setting"])) { const setting = item.setting === null ? null : parseOutboundProxySetting(item.setting); return setting === undefined ? undefined : { kind: "network_proxy_set", setting }; }
  if (id.startsWith("workspaces.")) return parseWorkspaceAction(id, operation, value);
  if (id.startsWith("devices.") || id.startsWith("sets.") || id.startsWith("team.")) return parseReachAction(id, operation, value);
  if (GOVERNANCE_ACTIONS.includes(id)) return parseGovernanceAction(id, operation, value);
  if (REPORT_ACTIONS.includes(id)) return parseReportAction(id, operation, value);
  if (id === "workbench.open" && operation === "commit" && exact(item, ["agentKind", "folderHandle"]) && boundedId(item.agentKind) && boundedId(item.folderHandle)) return { kind: "workbench_open", agentKind: item.agentKind, folderHandle: item.folderHandle };
  if (id === "connections.recheck" && operation === "commit" && exact(item, ["connectionId"]) && boundedId(item.connectionId)) return { kind: "connection_recheck", connectionId: item.connectionId };
  if (id === "agents.start_in_terminal" && operation === "commit" && exact(item, ["agentId"]) && boundedId(item.agentId)) return { kind: "agent_terminal_start", agentId: item.agentId };
  if (id === "presentation.share_surface" && operation === "present" && exact(item, ["surfaceSessionId", "generation", "permittedActionIds", "expiresInMs"]) && boundedId(item.surfaceSessionId) && Number.isSafeInteger(item.generation) && Array.isArray(item.permittedActionIds) && item.permittedActionIds.every((value) => boundedId(value)) && Number.isSafeInteger(item.expiresInMs)) return { kind: "presentation_share_surface", surfaceSessionId: item.surfaceSessionId, generation: Number(item.generation), permittedActionIds: item.permittedActionIds, expiresInMs: Number(item.expiresInMs) };
  if (id === "presentation.revoke_surface" && operation === "present" && exact(item, ["surfaceSessionId", "generation"]) && boundedId(item.surfaceSessionId) && Number.isSafeInteger(item.generation)) return { kind: "presentation_revoke_surface", surfaceSessionId: item.surfaceSessionId, generation: Number(item.generation) };
  if (id === "presentation.reveal" && operation === "present" && exact(item, ["surfaceSessionId", "generation", "grant", "viewId"]) && boundedId(item.surfaceSessionId) && Number.isSafeInteger(item.generation) && boundedId(item.grant) && boundedId(item.viewId)) return { kind: "presentation_reveal", surfaceSessionId: item.surfaceSessionId, generation: Number(item.generation), grant: item.grant, viewId: item.viewId };
  if (id === "presentation.receive" && operation === "present" && exact(item, ["surfaceSessionId", "generation"]) && boundedId(item.surfaceSessionId) && Number.isSafeInteger(item.generation)) return { kind: "presentation_receive", surfaceSessionId: item.surfaceSessionId, generation: Number(item.generation) };
  return undefined;
};
const error = (status: number, code: string): CommandResponse => ({ status, body: JSON.stringify({ error: code }) });
const ownerValidation = async (descriptor: ProductControlDescriptorV1, typed: ProductControlActionV1, validateOwner?: ProductControlOwnerValidationV1) => validateOwner === undefined
  ? { diagnostics: [{ code: "owner_validation_unavailable", message: "The owning service has no read-only validator" }], prerequisites: [{ owner: descriptor.owner, status: "unavailable" as const, reason: "owner_validation_unavailable" }] }
  : validateOwner(descriptor.owner, typed);
const validateAction = async (descriptor: ProductControlDescriptorV1, typed: ProductControlActionV1, validateOwner?: ProductControlOwnerValidationV1): Promise<CommandResponse> => {
  const ownerResult = await ownerValidation(descriptor, typed, validateOwner);
  const encoded = canonicalJson(typed);
  const canonicalInput = descriptor.privacy === "public" ? typed : { kind: "redacted", canonicalDigest: createHash("sha256").update(encoded ?? "").digest("hex") };
  return { status: 200, body: JSON.stringify({ schema: "ProductControlValidationV1", version: 1, actionId: descriptor.actionId, valid: ownerResult.diagnostics.length === 0, canonicalInput, ...ownerResult }) };
};
export const dispatchProductControl = async (raw: WireObject, execute: (path: string, body: string) => Promise<CommandResponse | undefined>, productState?: ProductState, available: (owner: string) => boolean = (owner) => owner === "ProductState" ? productState !== undefined : true, validateOwner?: ProductControlOwnerValidationV1, continuation?: ProductControlContinuationOwner, presentation?: (action: SurfacePresentationActionV1, caller: SurfaceCallerV1) => Promise<SurfacePresentationResultV1>, caller: SurfaceCallerV1 = { kind: "local-control" }): Promise<CommandResponse> => {
  const parsed = wire(raw); if (parsed === undefined) return error(400, "invalid_control_envelope");
  const operation = controlOperation(parsed.operation); if (operation === undefined) return error(400, "invalid_control_envelope");
  if (operation === "discover") return { status: 200, body: JSON.stringify({ schema: "ProductControlDiscoveryV1", contract: connectProductControlCompatibilityV1.contract, contractDigest: connectProductControlCompatibilityV1.contractDigest, releaseId: connectProductControlCompatibilityV1.releaseId, capabilities: connectProductControlCompatibilityV1.capabilities.filter((capability) => capability !== "c4.remote-authority" || available("EnclavisAuthorityAdapter")), descriptors: descriptors.filter((item) => !item.internal && available(item.owner)) }) };
  if (!isWireText(parsed.actionId)) return error(400, "unknown_action");
  const descriptor = descriptors.find((item) => item.actionId === parsed.actionId); if (descriptor === undefined) return error(404, "unknown_action");
  if (!available(descriptor.owner)) return error(503, "owner_unavailable");
  if (operation === "describe") return { status: 200, body: JSON.stringify(descriptor) };
  if (!descriptor.legalOperations.includes(operation) && !(operation === "validate" && descriptor.effect === "owner.command")) return error(400, "unsupported_control_operation");
  const inputObject = object(parsed.input);
  const inputState = inputObject && object(inputObject.state);
  const draftObject = inputState && object(inputState.draft);
  const draftPolicy = draftObject && isWireText(draftObject.actionId) ? policyFor(draftObject.actionId) : policyFor(descriptor.actionId);
  const validateDraft: ProductStateDraftValidatorV1 | undefined = validateOwner === undefined ? undefined : async (actionId, fields) => {
    const draftDescriptor = descriptors.find((candidate) => candidate.actionId === actionId);
    const typedDraft = draftDescriptor === undefined ? undefined : action(actionId, "validate", fields, policyFor(actionId));
    if (draftDescriptor === undefined || typedDraft === undefined) return { diagnostics: [{ code: "invalid_input", message: "Saved draft no longer satisfies the action contract" }], prerequisites: [{ owner: draftDescriptor?.owner ?? "ProductState", status: "not_evaluated" as const }] };
    return ownerValidation(draftDescriptor, typedDraft, validateOwner);
  };
  const typed = action(descriptor.actionId, operation, parsed.input, draftPolicy);
  if (operation === "validate" && typed === undefined) return { status: 400, body: JSON.stringify({ schema: "ProductControlValidationV1", version: 1, actionId: descriptor.actionId, valid: false, canonicalInput: null, diagnostics: [{ code: "invalid_input", message: "Input does not satisfy the action contract" }], prerequisites: [{ owner: descriptor.owner, status: "not_evaluated" }] }) };
  if (typed === undefined) return error(400, "invalid_control_input");
  if (operation === "validate") return validateAction(descriptor, typed, validateOwner);
  if (typed.kind === "presentation_share_surface" || typed.kind === "presentation_revoke_surface" || typed.kind === "presentation_reveal" || typed.kind === "presentation_receive") {
    if (presentation === undefined) return error(503, "unsupported_target");
    if (caller.kind === "local-control" && caller.identity === undefined) return error(503, "unsupported_target");
    return { status: 200, body: JSON.stringify(await presentation(typed, caller)) };
  }
  if (typed.kind === "catalogue_explain_policy") {
    const humanCaller = caller.kind === "browser-local-user" || caller.kind === "local-control" && caller.identity === undefined;
    if (!humanCaller) return error(403, "local_user_required");
    if (continuation?.explainPolicy === undefined) return error(503, "catalogue_unavailable");
    return { status: 200, body: JSON.stringify(await continuation.explainPolicy(typed.query)) };
  }
  if (typed.kind === "catalogue_search") {
    const humanCaller = caller.kind === "browser-local-user" || caller.kind === "local-control" && caller.identity === undefined;
    if (!humanCaller) return error(403, "local_user_required");
    if (continuation?.search === undefined) return error(503, "catalogue_unavailable");
    return { status: 200, body: JSON.stringify(await continuation.search(typed.query)) };
  }
  if (typed.kind === "browser_status" || typed.kind === "browser_setup" || typed.kind === "browser_store" || typed.kind === "browser_remove") {
    const humanCaller = caller.kind === "browser-local-user" || caller.kind === "local-control" && caller.identity === undefined;
    if (!humanCaller) return error(403, "local_user_required");
    return (await execute(`/browser/${typed.kind.slice("browser_".length)}`, JSON.stringify(typed.kind === "browser_setup" ? { browser: typed.browser } : {}))) ?? error(404, "not_found");
  }
  if (typed.kind === "model_debug_log") {
    // The log holds what agents asked and were answered, so only the person at this Mac turns it on or reads it.
    if (!(caller.kind === "browser-local-user" || caller.kind === "local-control" && caller.identity === undefined)) return error(403, "local_user_required");
    return (await execute("/connections/debug-log", JSON.stringify({ connectionId: typed.connectionId, ...(typed.minutes === undefined ? {} : { minutes: typed.minutes }) }))) ?? error(404, "not_found");
  }
  if (typed.kind === "agent_import_preview" || typed.kind === "agent_import") {
    const humanCaller = caller.kind === "browser-local-user" || caller.kind === "local-control" && caller.identity === undefined;
    if (!humanCaller) return error(403, "local_user_required");
    // An import adds connections and Packages, so it takes the window as adding one does.
    if (typed.kind === "agent_import" && !(caller.kind === "local-control" && caller.window === true)) return error(403, "connect_window_required");
    return (await execute(typed.kind === "agent_import" ? "/agent-imports/apply" : "/agent-imports/preview", JSON.stringify(typed.kind === "agent_import" ? { itemIds: typed.itemIds } : {}))) ?? error(404, "not_found");
  }
  if (typed.kind === "connect_pause" || typed.kind === "removal_hold" || typed.kind === "removal_undo" || typed.kind === "call_undo" || typed.kind === "tool_scope") {
    if (!(caller.kind === "browser-local-user" || caller.kind === "local-control" && caller.identity === undefined)) return error(403, "local_user_required");
    if (typed.kind === "call_undo") return (await execute("/calls/undo", JSON.stringify({ invocationId: typed.invocationId }))) ?? error(404, "not_found");
    if (typed.kind === "tool_scope") return (await execute("/connections/tool-scope", JSON.stringify({ agentId: typed.agentId, connectionId: typed.connectionId, scope: typed.scope, names: typed.names, always: typed.always, window: caller.kind === "local-control" && caller.window === true }))) ?? error(404, "not_found");
    return (await execute(typed.kind === "connect_pause" ? "/pause" : typed.kind === "removal_hold" ? "/removals/hold" : "/removals/undo", JSON.stringify(typed.kind === "connect_pause" ? { paused: typed.paused } : typed.kind === "removal_hold" ? typed.hold : { holdId: typed.holdId }))) ?? error(404, "not_found");
  }
  if (descriptor.actionId === "product.update" && !(caller.kind === "browser-local-user" || caller.kind === "local-control" && caller.identity === undefined)) return error(403, "local_user_required");
  if (typed.kind === "package_source_search") return (await execute("/package-sources/query", JSON.stringify(typed.query))) ?? error(404, "not_found");
  if (typed.kind === "usage_query") return (await execute("/usage/query", JSON.stringify(typed.query))) ?? error(404, "not_found");
  if (typed.kind === "tool_call_log") return (await execute("/tool-calls/query", JSON.stringify(typed.query))) ?? error(404, "not_found");
  if (typed.kind === "plan_limits") return (await execute("/usage/plan-limits", "{}")) ?? error(404, "not_found");
  if (typed.kind === "product_state_get") {
    try { return { status: 200, body: JSON.stringify(await productState!.get(typed.authority, policyFor, validateDraft)) }; } catch (cause) { return error(cause instanceof ProductStateValidationError ? 400 : 503, cause instanceof ProductStateValidationError ? cause.code : "product_state_unavailable"); }
  }
  if (typed.kind === "product_state_patch" || typed.kind === "product_state_clear") {
    try { const result = typed.kind === "product_state_clear" ? await productState!.clear(typed.authority, typed.expectedGeneration) : await productState!.patch(typed.state, typed.authority, typed.expectedGeneration, draftPolicy); return { status: 200, body: JSON.stringify(result) }; } catch (cause) { return error(cause instanceof ProductStateConflictError ? 409 : cause instanceof ProductStateValidationError ? 400 : 503, cause instanceof ProductStateConflictError ? cause.code : cause instanceof ProductStateValidationError ? cause.code : "product_state_unavailable"); }
  }
  if (typed.kind === "invocation_inspect") {
    if (continuation === undefined) return error(503, "catalogue_unavailable");
    const result = await continuation.inspect({ schema: typed.schema, ...(typed.authorityId === undefined ? {} : { authorityId: typed.authorityId }), invocationId: typed.invocationId, continuationId: typed.continuationId });
    return { status: 200, body: JSON.stringify(result) };
  }
  const seat = caller.kind === "local-control" && caller.window === true;
  /* The person can let schedules and events be turned on outside this window. An unreadable setting keeps the window. */
  const powerSeat = async (): Promise<boolean> => seat || await execute("/trust/value", JSON.stringify({ key: "window_for_power" })).then((read) => read?.status === 200 && (JSON.parse(read.body) as { value: unknown }).value === false, () => false);
  if (typed.kind === "trust_read" || typed.kind === "trust_preview" || typed.kind === "trust_change") {
    // A harness never changes a trust setting. The person can, and a change that gives less protection takes the Connect window.
    if (!(caller.kind === "browser-local-user" || caller.kind === "local-control" && caller.identity === undefined)) return error(403, "local_user_required");
    if (typed.kind === "trust_read") return (await execute("/trust/query", "{}")) ?? error(404, "not_found");
    const preview = await execute("/trust/preview", JSON.stringify(typed.change));
    if (typed.kind === "trust_preview" || preview === undefined || preview.status !== 200) return preview ?? error(404, "not_found");
    if ((JSON.parse(preview.body) as { loosens: boolean }).loosens && !seat) return error(403, "connect_window_required");
    return (await execute("/trust/change", JSON.stringify(typed.change))) ?? error(404, "not_found");
  }
  if (typed.kind === "projects_read" || typed.kind === "projects_change") {
    // Which projects exist and what each may use is the person's choice; a harness neither reads nor changes it.
    if (!(caller.kind === "browser-local-user" || caller.kind === "local-control" && caller.identity === undefined)) return error(403, "local_user_required");
    return (await execute(typed.kind === "projects_read" ? "/projects/read" : "/projects/change", typed.kind === "projects_read" ? "{}" : JSON.stringify(typed.change))) ?? error(404, "not_found");
  }
  if (typed.kind === "skills_read" || typed.kind === "skills_change") {
    // Which skills agents read is the person's choice; a harness neither adds one nor makes one live.
    if (!(caller.kind === "browser-local-user" || caller.kind === "local-control" && caller.identity === undefined)) return error(403, "local_user_required");
    return (await execute(typed.kind === "skills_read" ? "/skills/read" : "/skills/change", JSON.stringify(typed.kind === "skills_read" ? typed.query : typed.change))) ?? error(404, "not_found");
  }
  if (typed.kind === "memory_read" || typed.kind === "memory_change") {
    // What Brain knows is the person's own; a harness neither reads nor changes it here.
    if (!(caller.kind === "browser-local-user" || caller.kind === "local-control" && caller.identity === undefined)) return error(403, "local_user_required");
    // Starting a backfill sends past history to a model and spends money, so it takes the Connect window as a looser Trust choice does.
    if (typed.kind === "memory_change" && !seat && (typed.change.op === "backfill_start" || typed.change.op === "backfill_resume" || typed.change.op === "import" || (typed.change.op === "sessions" && typed.change.enabled))) return error(403, "connect_window_required");
    return (await execute(typed.kind === "memory_read" ? "/memory/read" : "/memory/change", JSON.stringify(typed.kind === "memory_read" ? { search: typed.search, backfill: typed.backfill } : typed.change))) ?? error(404, "not_found");
  }
  if (typed.kind === "schedules_change") {
    if (!(caller.kind === "browser-local-user" || caller.kind === "local-control" && caller.identity === undefined)) return error(403, "local_user_required");
    // Turning a schedule on, running it now or changing what it does gives power, so it takes the Connect window. Pause, decline, remove and stop only take power away.
    if (!["pause", "decline", "remove", "stop"].includes(typed.change.op) && !(typed.change.op === "public" && typed.change.public?.on === false) && !await powerSeat()) return error(403, "connect_window_required");
    return (await execute("/built-tools/schedule", JSON.stringify(typed.change))) ?? error(404, "not_found");
  }
  if (typed.kind === "events_read" || typed.kind === "events_change") {
    if (!(caller.kind === "browser-local-user" || caller.kind === "local-control" && caller.identity === undefined)) return error(403, "local_user_required");
    // Adding an address, turning one on or showing a secret sends Connect's news out, so it takes the Connect window. Pause and Remove only stop it.
    if (typed.kind === "events_change" && !["pause", "remove"].includes(typed.change.op) && !await powerSeat()) return error(403, "connect_window_required");
    return (await execute(typed.kind === "events_read" ? "/built-tools/events" : "/built-tools/events-change", JSON.stringify(typed.kind === "events_read" ? {} : typed.change))) ?? error(404, "not_found");
  }
  if (typed.kind === "command_line" || typed.kind === "command_line_change") {
    if (!(caller.kind === "browser-local-user" || caller.kind === "local-control" && caller.identity === undefined)) return error(403, "local_user_required");
    // Linking and adding the shell line write in the person's home, so they take the Connect window. Remove only takes them away.
    if (typed.kind === "command_line_change" && typed.op !== "remove" && !seat) return error(403, "connect_window_required");
    return (await execute(typed.kind === "command_line" ? "/command-line/query" : "/command-line/apply", JSON.stringify(typed.kind === "command_line" ? {} : { op: typed.op }))) ?? error(404, "not_found");
  }
  if (typed.kind === "tokens_read" || typed.kind === "tokens_change") {
    if (!(caller.kind === "browser-local-user" || caller.kind === "local-control" && caller.identity === undefined)) return error(403, "local_user_required");
    // A token lets a program act as the harness, so making or rotating one takes the Connect window, as Allow does. Revoke only takes power away.
    // Putting the connect command on PATH writes in the person's home, so it takes the window too.
    if (typed.kind === "tokens_change" && typed.change.op !== "revoke" && !seat) return error(403, "connect_window_required");
    // An MCP app's sign in is answered by the person in the window, as an attach is.
    return (await execute(typed.kind === "tokens_read" ? "/built-tools/tokens" : typed.change.op === "allow_sign_in" || typed.change.op === "deny_sign_in" ? "/agents/sign-in" : "/built-tools/tokens-change", JSON.stringify(typed.kind === "tokens_read" ? { agentId: typed.agentId } : typed.change))) ?? error(404, "not_found");
  }
  if (typed.kind === "built_tools_trial") {
    // A trial runs a version nobody made live, so only the person starts one, from the Connect window. A harness never can.
    if (!(caller.kind === "local-control" && caller.window === true)) return error(403, "connect_window_required");
    return (await execute("/built-tools/trial", JSON.stringify({ name: typed.name, version: typed.version, action: typed.action, input: typed.input }))) ?? error(404, "not_found");
  }
  if (typed.kind === "built_tools_run" || typed.kind === "built_tools_restore") {
    // Running a tool by hand and putting an old version back live both give power, so only the person does them, from the Connect window.
    if (!(caller.kind === "local-control" && caller.window === true)) return error(403, "connect_window_required");
    return (await execute(typed.kind === "built_tools_run" ? "/built-tools/run" : "/built-tools/restore", JSON.stringify(typed.kind === "built_tools_run" ? { name: typed.name, action: typed.action, input: typed.input } : { name: typed.name, version: typed.version }))) ?? error(404, "not_found");
  }
  if (typed.kind === "built_tools_data" || typed.kind === "built_tools_data_change" || typed.kind === "built_tools_screen") {
    // A tool's data is the person's own, and its screen runs the tool as a run by hand does, so each takes the Connect window.
    // Export only copies the data to the person's own Downloads, readable by them alone, so the connect command may ask for it from the socket.
    const exportsOnly = typed.kind === "built_tools_data_change" && typed.change === "export" && caller.kind === "local-control" && caller.identity === undefined;
    if (!exportsOnly && !(caller.kind === "local-control" && caller.window === true)) return error(403, "connect_window_required");
    const { kind, ...asked } = typed;
    return (await execute(kind === "built_tools_data" ? "/built-tools/data" : kind === "built_tools_data_change" ? "/built-tools/data-change" : "/built-tools/screen", JSON.stringify(asked))) ?? error(404, "not_found");
  }
  if (typed.kind === "built_tools_skill") {
    // A changed skill saves a new version, and it is live at once when the version it changes was, so only the person does it, from the Connect window.
    if (!(caller.kind === "local-control" && caller.window === true)) return error(403, "connect_window_required");
    return (await execute("/built-tools/skill", JSON.stringify({ name: typed.name, version: typed.version, skill: typed.skill, ...(typed.text === undefined ? {} : { text: typed.text }) }))) ?? error(404, "not_found");
  }
  if (typed.kind === "community_read" || typed.kind === "community_change" || typed.kind === "feedback_preview" || typed.kind === "feedback_send") {
    // The community catalogue and feedback act for the person at this Mac, never for a harness.
    if (!(caller.kind === "browser-local-user" || caller.kind === "local-control" && caller.identity === undefined)) return error(403, "local_user_required");
    const [path, body] = typed.kind === "community_read" ? ["/hosted/community/read", { q: typed.q, offset: typed.offset }] : typed.kind === "community_change" ? ["/hosted/community/change", typed.change] : typed.kind === "feedback_preview" ? ["/hosted/feedback/preview", { text: typed.text }] : ["/hosted/feedback/send", typed.note];
    return (await execute(path, JSON.stringify(body))) ?? error(404, "not_found");
  }
  if (typed.kind === "built_tools_add" || typed.kind === "built_tools_source") {
    // A copy, a tool from a file or from GitHub, and an update, each wait for the person's own Make live, so adding one gives no power by itself.
    if (!(caller.kind === "browser-local-user" || caller.kind === "local-control" && caller.identity === undefined)) return error(403, "local_user_required");
    if (typed.kind === "built_tools_source") return (await execute("/built-tools/source", JSON.stringify(typed.change))) ?? error(404, "not_found");
    return (await execute(typed.copy === undefined ? "/built-tools/import" : "/built-tools/copy", JSON.stringify(typed.copy ?? typed.file))) ?? error(404, "not_found");
  }
  if (typed.kind === "built_tools_rename" || typed.kind === "connection_rename") {
    if (!(caller.kind === "browser-local-user" || caller.kind === "local-control" && caller.identity === undefined)) return error(403, "local_user_required");
    return (await execute(typed.kind === "built_tools_rename" ? "/built-tools/rename" : "/connections/rename", JSON.stringify(typed.kind === "built_tools_rename" ? { name: typed.name, to: typed.to } : { connectionId: typed.connectionId, label: typed.label, description: typed.description }))) ?? error(404, "not_found");
  }
  if (typed.kind === "built_tools_files") {
    if (!(caller.kind === "browser-local-user" || caller.kind === "local-control" && caller.identity === undefined)) return error(403, "local_user_required");
    return (await execute("/built-tools/files", JSON.stringify({ name: typed.name, version: typed.version, texts: typed.texts, against: typed.against }))) ?? error(404, "not_found");
  }
  if (typed.kind === "built_tools_read" || typed.kind === "built_tools_decide") {
    if (!(caller.kind === "browser-local-user" || caller.kind === "local-control" && caller.identity === undefined)) return error(403, "local_user_required");
    // Making a tool live or rolling one back is a yes, so it takes the Connect window, where a person's own press sends it, as Allow does.
    if (typed.kind === "built_tools_decide" && (typed.decision === "make_live" || typed.decision === "rollback") && !(caller.kind === "local-control" && caller.window === true)) return error(403, "connect_window_required");
    return (await execute(typed.kind === "built_tools_read" ? "/built-tools/query" : "/built-tools/decide", JSON.stringify(typed.kind === "built_tools_read" ? { start: typed.start, show: typed.show } : { name: typed.name, version: typed.version, decision: typed.decision, packages: typed.packages }))) ?? error(404, "not_found");
  }
  if (typed.kind === "invocation_resume") {
    // Only the owner answers an approval, in the Connect window. A harness, a script or a browser tab on this machine is the caller, never the answer.
    if (!(caller.kind === "local-control" && caller.window === true)) return error(403, "connect_window_required");
    if (continuation === undefined) return error(503, "catalogue_unavailable");
    // Remembered before the answer, while the call still waits: the rule keys on that waiting call.
    if (typed.remember !== undefined) await execute("/approvals/remember", JSON.stringify({ invocationId: typed.invocationId, ...(typed.remember === "session" ? { session: true } : {}) }));
    // Activity says where the person answered, so an answer from a macOS notification reads as one.
    if (typed.via !== undefined) await execute("/approvals/via", JSON.stringify({ invocationId: typed.invocationId }));
    const result = await continuation.resume({ schema: "ResumeRequestV1", ...(typed.authorityId === undefined ? {} : { authorityId: typed.authorityId }), invocationId: typed.invocationId, continuationId: typed.continuationId, completion: createApprovalResume({ invocationId: typed.invocationId, continuationId: typed.continuationId, decision: typed.decision }) });
    return { status: 200, body: JSON.stringify(result) };
  }
  if (typed.kind === "invocation_cancel" || typed.kind === "invocation_retry") {
    if (continuation === undefined) return error(503, "catalogue_unavailable");
    const result = typed.kind === "invocation_cancel"
      ? await continuation.cancel({ schema: typed.schema, ...(typed.authorityId === undefined ? {} : { authorityId: typed.authorityId }), invocationId: typed.invocationId, continuationId: typed.continuationId })
      : await continuation.retry({ schema: typed.schema, ...(typed.authorityId === undefined ? {} : { authorityId: typed.authorityId }), invocationId: typed.invocationId, continuationId: typed.continuationId });
    return { status: 200, body: JSON.stringify(result) };
  }
  if (typed.kind === "package_recipe") return (await execute("/package-recipes/prepare", JSON.stringify({ packageId: typed.packageId, revision: typed.revision, contributionId: typed.contributionId, credential: typed.credential }))) ?? error(404, "not_found");
  if (typed.kind === "enclavis_account_snapshot") return (await execute("/enclavis/account", "{}")) ?? error(404, "not_found");
  if (typed.kind === "enclavis_sign_in") return (await execute("/enclavis/sign-in", "{}")) ?? error(404, "not_found");
  if (typed.kind === "enclavis_cancel_sign_in") return (await execute("/enclavis/cancel-sign-in", "{}")) ?? error(404, "not_found");
  if (typed.kind === "enclavis_sign_out") return (await execute("/enclavis/sign-out", "{}")) ?? error(404, "not_found");
  if (typed.kind === "enclavis_retry") return (await execute("/enclavis/retry", "{}")) ?? error(404, "not_found");
  // Allow from the Connect window is the owner's yes, so Connect approves at once. Any other caller only asks, and the owner decides on the Enclavis page.
  if (typed.kind === "enclavis_allow") return (await execute("/enclavis/allow", JSON.stringify({ window: seat }))) ?? error(404, "not_found");
  // Raising what a teammate may do, turning wake on and linking a folder take the Connect window; the owner says which.
  if (typed.kind === "enclavis_room_wake") return (await execute("/enclavis/room-wake", JSON.stringify({ change: typed.change, window: seat }))) ?? error(404, "not_found");
  if (typed.kind === "mcp_app_open") return (await execute("/apps/open", JSON.stringify(Object.fromEntries(Object.entries(typed).filter(([key]) => key !== "kind"))))) ?? error(404, "not_found");
  if (typed.kind === "mcp_app_read") return (await execute("/apps/read", JSON.stringify({ bridgeToken: typed.bridgeToken, artifactId: typed.artifactId }))) ?? error(404, "not_found");
  if (typed.kind === "lifecycle") return (await execute("/lifecycle", JSON.stringify({ action: typed.action }))) ?? error(404, "not_found");
  // A proxy, a port and a telemetry address each choose where Connect's traffic goes, and a model turned back on spends again, so each takes the Connect window. Clearing or turning off does not.
  if ((typed.kind === "network_port_set" || (typed.kind === "network_proxy_set" || typed.kind === "telemetry_set") && typed.setting !== null || typed.kind === "models_switch" && typed.switch.enabled) && !seat) return error(403, "connect_window_required");
  if (typed.kind === "network_proxy_status" || typed.kind === "network_proxy_set" || typed.kind === "network_port_set") return (await execute(typed.kind === "network_proxy_status" ? "/network/query" : "/network/apply", JSON.stringify(typed.kind === "network_proxy_set" ? { setting: typed.setting } : typed.kind === "network_port_set" ? { port: typed.port } : {}))) ?? error(404, "not_found");
  if (typed.kind === "api_status" || typed.kind === "api_change") {
    // A new key is shown once, to the person, so turning the API on and replacing its key take the Connect window. Off only takes the key away.
    if (typed.kind === "api_change" && !(caller.kind === "browser-local-user" || caller.kind === "local-control" && caller.identity === undefined)) return error(403, "local_user_required");
    if (typed.kind === "api_change" && typed.op !== "off" && !seat) return error(403, "connect_window_required");
    return (await execute(typed.kind === "api_status" ? "/api/query" : "/api/apply", JSON.stringify(typed.kind === "api_status" ? {} : { op: typed.op }))) ?? error(404, "not_found");
  }
  // On and a pairing code let a new device in, so each takes the Connect window. Off and removing a device only narrow.
  if (typed.kind === "lan_change" && (typed.change.op === "on" || typed.change.op === "pair") && !seat) return error(403, "connect_window_required");
  if (typed.kind === "lan_status" || typed.kind === "lan_change") return (await execute(typed.kind === "lan_status" ? "/lan/query" : "/lan/apply", JSON.stringify(typed.kind === "lan_status" ? {} : typed.change))) ?? error(404, "not_found");
  if (typed.kind === "telemetry_status" || typed.kind === "telemetry_set" || typed.kind === "telemetry_test") return (await execute(typed.kind === "telemetry_status" ? "/telemetry/query" : typed.kind === "telemetry_test" ? "/telemetry/test" : "/telemetry/apply", JSON.stringify(typed.kind === "telemetry_set" ? { setting: typed.setting } : {}))) ?? error(404, "not_found");
  if (typed.kind === "product_update_kept") return (await execute("/update/query", "{}")) ?? error(404, "not_found");
  if (typed.kind === "models_switch") return (await execute("/models/switch", JSON.stringify(typed.switch))) ?? error(404, "not_found");
  // Just the pause, read from the owner database, so the menu bar row never waits on a full status.
  if (typed.kind === "connect_paused") return (await execute("/paused", "{}")) ?? error(404, "not_found");
  if (typed.kind === "harness_updates") return typed.on === true && !seat ? error(403, "connect_window_required") : typed.on === undefined || caller.kind === "browser-local-user" || caller.kind === "local-control" && caller.identity === undefined ? (await execute("/harness-updates", JSON.stringify(typed.on === undefined ? {} : { on: typed.on }))) ?? error(404, "not_found") : error(403, "local_user_required");
  if (typed.kind === "product_status") return (await execute("/status", "{}")) ?? error(404, "not_found");
  if (typed.kind === "notices_read") return (await execute("/notices", "{}")) ?? error(404, "not_found");
  if (typed.kind === "repair_progress") return caller.kind === "browser-local-user" || caller.kind === "local-control" && caller.identity === undefined ? (await execute("/agents/progress", JSON.stringify({ planId: typed.planId, after: typed.after ?? 0 }))) ?? error(404, "not_found") : error(403, "local_user_required");
  if (typed.kind === "product_changes") return (await execute("/changes", JSON.stringify(typed.after ?? null))) ?? error(404, "not_found");
  // Pairing, removing and importing are the person's own choices; a harness and a paired device only read.
  // A reach change that gives power takes the Connect window (plan-authority.ts).
  if (typed.kind === "reach" && reachGivesPower(typed) && !seat) return error(403, "connect_window_required");
  if (typed.kind === "reach") return typed.path.endsWith("/read") || caller.kind === "browser-local-user" || caller.kind === "local-control" && caller.identity === undefined ? (await execute(typed.path, JSON.stringify(typed.input))) ?? error(404, "not_found") : error(403, "local_user_required");
  // Only the person sets governance; the handler asks for the window when a change gives less protection.
  if (typed.kind === "governance" || typed.kind === "reports") return caller.kind === "browser-local-user" || caller.kind === "local-control" && caller.identity === undefined ? (await execute(typed.path, JSON.stringify({ input: typed.input, window: seat }))) ?? error(404, "not_found") : error(403, "local_user_required");
  if (typed.kind === "workspaces") return (await execute(typed.path, JSON.stringify(typed.input))) ?? error(404, "not_found");
  if (typed.kind === "workbench_open") return (await execute("/workbench/open", JSON.stringify({ folderHandle: typed.folderHandle, agentKind: typed.agentKind }))) ?? error(404, "not_found");
  if (typed.kind === "skill_copies_inspect") return (await execute("/packages/inspect-copies", "{}")) ?? error(404, "not_found");
  if (typed.kind === "connection_recheck") return (await execute("/connections/recheck", JSON.stringify({ connectionId: typed.connectionId }))) ?? error(404, "not_found");
  if (typed.kind === "agent_terminal_start") return (await execute("/agents/start-in-terminal", JSON.stringify({ agentId: typed.agentId }))) ?? error(404, "not_found");
  // A plan that gives power is confirmed from the Connect window. Removing and narrowing commit from any owner caller.
  if (operation === "commit" && typed.kind === "confirmation" && commitGivesPower(descriptor.actionId, typed) && !seat) return error(403, "connect_window_required");
  const answer = (await execute(`${descriptor.path}/${operation === "prepare" ? "prepare" : "apply"}`, JSON.stringify(typed))) ?? error(404, "not_found");
  if (operation === "prepare") notePreparedPlan(descriptor.actionId, typed, answer);
  return answer;
};
/* The one input parser: the API document checks its spelled out inputs against it. */
export { action as parseProductControlInput };
