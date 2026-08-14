export type AuthorityIdV1 = "local" | "enclavis";
export type ResourceKindV1 = "model" | "tool";
export type ConnectOwnerV1 = "Connections" | "Catalogue" | "AgentAccess" | "HostComposition";
export type DeliveryTaskV1 = "C1" | "C2" | "C3" | "C4" | "C5" | "post-beta-unsupported";
export type LiveProofGateV1 = "C0-LIVE" | "C1-LIVE" | "C2-LIVE" | "C3-LIVE" | "C4-LIVE" | "C5-LIVE";

export interface ResourceAddressV1 {
  readonly schema: "ResourceAddressV1";
  readonly authorityId: AuthorityIdV1;
  readonly connectionId: string;
  readonly connectionGeneration: number;
  readonly resourceKind: ResourceKindV1;
  readonly operationKey: string;
}

export type ConnectionCommandV1 =
  | { readonly kind: "add_model"; readonly provider: string; readonly endpoint: string }
  | { readonly kind: "add_tool_source"; readonly protocol: "mcp" | "openapi" | "graphql" | "discovery" | "website" | "custom"; readonly source: string }
  | { readonly kind: "reauthorize"; readonly connectionId: string }
  | { readonly kind: "enable"; readonly connectionId: string }
  | { readonly kind: "disable"; readonly connectionId: string }
  | { readonly kind: "disconnect"; readonly connectionId: string };

export type AgentCommandV1 =
  | { readonly kind: "attach"; readonly agentId: string }
  | { readonly kind: "repair"; readonly agentId: string }
  | { readonly kind: "detach"; readonly agentId: string };

export type OwnerDecisionV1 = "approve" | "deny";

export interface OwnerConfirmationV1 {
  readonly schema: "OwnerConfirmationV1";
  readonly planId: string;
  readonly planDigest: string;
  readonly decision: OwnerDecisionV1;
  readonly confirmationContext: string;
  readonly decisionDigest: string;
  readonly confirmedAt: string;
}

export interface ConnectionQueryV1 { readonly authorityId?: AuthorityIdV1 }
export interface AgentQueryV1 { readonly includeUnsupported?: boolean }
export interface SearchQueryV1 { readonly text?: string; readonly resourceKind?: ResourceKindV1; readonly cursor?: string }

export interface ConnectionModelSummaryV1 {
  readonly connectionId: string;
  readonly authorityId: AuthorityIdV1;
  readonly provider: string;
  readonly label: string;
  readonly enabled: boolean;
  readonly generation: number;
}

export interface ToolSourceSummaryV1 {
  readonly connectionId: string;
  readonly authorityId: AuthorityIdV1;
  readonly protocol: "mcp" | "openapi" | "graphql" | "discovery" | "website" | "custom";
  readonly label: string;
  readonly enabled: boolean;
  readonly generation: number;
}

export interface EmptyConnectionSnapshotV1 {
  readonly schema: "ConnectionSnapshotV1";
  readonly authorityId: AuthorityIdV1;
  readonly status: "empty";
  readonly models: readonly [];
  readonly toolSources: readonly [];
  readonly generation: 0;
}
export interface AvailableConnectionSnapshotV1 {
  readonly schema: "ConnectionSnapshotV1";
  readonly authorityId: AuthorityIdV1;
  readonly status: "ready";
  readonly models: readonly ConnectionModelSummaryV1[];
  readonly toolSources: readonly ToolSourceSummaryV1[];
  readonly generation: number;
}
export interface DegradedConnectionSnapshotV1 {
  readonly schema: "ConnectionSnapshotV1";
  readonly authorityId: AuthorityIdV1;
  readonly status: "degraded";
  readonly models: readonly ConnectionModelSummaryV1[];
  readonly toolSources: readonly ToolSourceSummaryV1[];
  readonly generation: number;
  readonly degradation: "source_unavailable" | "verification_required" | "stale_projection";
}
export type ConnectionSnapshotV1 = EmptyConnectionSnapshotV1 | AvailableConnectionSnapshotV1 | DegradedConnectionSnapshotV1;

export interface ResourceSummaryV1 {
  readonly address: ResourceAddressV1;
  readonly label: string;
  readonly description: string;
}

export interface EmptySearchPageV1 {
  readonly schema: "SearchPageV1";
  readonly status: "empty";
  readonly items: readonly [];
  readonly nextCursor: null;
  readonly authorityRevision: 0;
}
export interface AvailableSearchPageV1 {
  readonly schema: "SearchPageV1";
  readonly status: "ready";
  readonly items: readonly ResourceSummaryV1[];
  readonly nextCursor: string | null;
  readonly authorityRevision: number;
}
export interface DegradedSearchPageV1 {
  readonly schema: "SearchPageV1";
  readonly status: "degraded";
  readonly items: readonly ResourceSummaryV1[];
  readonly nextCursor: string | null;
  readonly authorityRevision: number;
  readonly degradation: "authority_unavailable" | "stale_projection" | "partial_catalogue";
}
export type SearchPageV1 = EmptySearchPageV1 | AvailableSearchPageV1 | DegradedSearchPageV1;

export interface EmptyCatalogueSnapshotV1 {
  readonly schema: "CatalogueSnapshotV1";
  readonly status: "empty";
  readonly authorityRevision: 0;
  readonly models: readonly [];
  readonly tools: readonly [];
}
export interface AvailableCatalogueSnapshotV1 {
  readonly schema: "CatalogueSnapshotV1";
  readonly status: "ready";
  readonly authorityRevision: number;
  readonly models: readonly ResourceSummaryV1[];
  readonly tools: readonly ResourceSummaryV1[];
}
export interface DegradedCatalogueSnapshotV1 {
  readonly schema: "CatalogueSnapshotV1";
  readonly status: "degraded";
  readonly authorityRevision: number;
  readonly models: readonly ResourceSummaryV1[];
  readonly tools: readonly ResourceSummaryV1[];
  readonly degradation: "authority_unavailable" | "stale_projection" | "partial_catalogue";
}
export type CatalogueSnapshotV1 = EmptyCatalogueSnapshotV1 | AvailableCatalogueSnapshotV1 | DegradedCatalogueSnapshotV1;

export interface AgentSummaryV1 {
  readonly agentId: string;
  readonly displayName: string;
  readonly installed: boolean;
  readonly attached: boolean;
  readonly generation: number;
}
export interface EmptyAgentSnapshotV1 {
  readonly schema: "AgentSnapshotV1";
  readonly status: "empty";
  readonly agents: readonly [];
}
export interface AvailableAgentSnapshotV1 {
  readonly schema: "AgentSnapshotV1";
  readonly status: "ready";
  readonly agents: readonly AgentSummaryV1[];
}
export interface DegradedAgentSnapshotV1 {
  readonly schema: "AgentSnapshotV1";
  readonly status: "degraded";
  readonly agents: readonly AgentSummaryV1[];
  readonly degradation: "agent_unavailable" | "stale_projection";
}
export type AgentSnapshotV1 = EmptyAgentSnapshotV1 | AvailableAgentSnapshotV1 | DegradedAgentSnapshotV1;

export interface PlanChangeSummaryV1 { readonly redactedChanges: readonly string[] }
export type PlanRejectReasonV1 = "unsupported_in_c0" | "invalid_command" | "conflict" | "not_authorized" | "source_changed";
export type PlanExpiredReasonV1 = "expired";

export interface ReadyConnectionPlanV1 {
  readonly schema: "ConnectionPlanV1";
  readonly planId: string;
  readonly status: "ready";
  readonly command: ConnectionCommandV1;
  readonly planDigest: string;
  readonly expiresAt: string;
  readonly expectedGeneration: number;
  readonly expectedSourceDigest: string;
  readonly changeSummary: PlanChangeSummaryV1;
}
export interface RejectedConnectionPlanV1 { readonly schema: "ConnectionPlanV1"; readonly planId: string; readonly status: "rejected"; readonly reason: PlanRejectReasonV1 }
export interface ExpiredConnectionPlanV1 { readonly schema: "ConnectionPlanV1"; readonly planId: string; readonly status: "expired"; readonly reason: PlanExpiredReasonV1; readonly expiredAt: string }
export type ConnectionPlanV1 = ReadyConnectionPlanV1 | RejectedConnectionPlanV1 | ExpiredConnectionPlanV1;

export interface ReadyAgentPlanV1 {
  readonly schema: "AgentPlanV1";
  readonly planId: string;
  readonly status: "ready";
  readonly command: AgentCommandV1;
  readonly planDigest: string;
  readonly expiresAt: string;
  readonly expectedGeneration: number;
  readonly expectedSourceDigest: string;
  readonly changeSummary: PlanChangeSummaryV1;
}
export interface RejectedAgentPlanV1 { readonly schema: "AgentPlanV1"; readonly planId: string; readonly status: "rejected"; readonly reason: PlanRejectReasonV1 }
export interface ExpiredAgentPlanV1 { readonly schema: "AgentPlanV1"; readonly planId: string; readonly status: "expired"; readonly reason: PlanExpiredReasonV1; readonly expiredAt: string }
export type AgentPlanV1 = ReadyAgentPlanV1 | RejectedAgentPlanV1 | ExpiredAgentPlanV1;

export type ResultRejectReasonV1 = "invalid_confirmation" | "plan_expired" | "generation_conflict" | "verification_failed" | "unsupported_in_c0";
export interface AppliedConnectionResultV1 { readonly schema: "ConnectionResultV1"; readonly status: "applied"; readonly planId: string; readonly planDigest: string; readonly currentGeneration: number; readonly currentStateDigest: string }
export interface RejectedConnectionResultV1 { readonly schema: "ConnectionResultV1"; readonly status: "rejected"; readonly planId: string; readonly reason: ResultRejectReasonV1 }
export type ConnectionResultV1 = AppliedConnectionResultV1 | RejectedConnectionResultV1;

export interface AgentVerificationV1 { readonly modelCanary: "pass"; readonly mcpToolCanary: "pass" }
export interface AppliedAgentResultV1 { readonly schema: "AgentResultV1"; readonly status: "applied"; readonly planId: string; readonly planDigest: string; readonly currentGeneration: number; readonly verification: AgentVerificationV1 }
export interface RolledBackAgentResultV1 { readonly schema: "AgentResultV1"; readonly status: "rolled_back"; readonly planId: string; readonly planDigest: string; readonly reason: "model_canary_failed" | "mcp_canary_failed" | "both_canaries_failed"; readonly restoredStateDigest: string }
export interface RejectedAgentResultV1 { readonly schema: "AgentResultV1"; readonly status: "rejected"; readonly planId: string; readonly reason: ResultRejectReasonV1 }
export type AgentResultV1 = AppliedAgentResultV1 | RolledBackAgentResultV1 | RejectedAgentResultV1;

export interface AvailableResourceDescriptionV1 { readonly schema: "ResourceDescriptionV1"; readonly status: "available"; readonly address: ResourceAddressV1; readonly label: string; readonly description: string; readonly inputSchema: Readonly<Record<string, unknown>>; readonly outputSchema: Readonly<Record<string, unknown>> }
export interface MissingResourceDescriptionV1 { readonly schema: "ResourceDescriptionV1"; readonly status: "not_found"; readonly address: ResourceAddressV1; readonly reason: "unknown_address" | "stale_revision" }
export interface UnsupportedResourceDescriptionV1 { readonly schema: "ResourceDescriptionV1"; readonly status: "unsupported_in_c0"; readonly address: ResourceAddressV1; readonly reason: "catalogue_not_ready" | "authority_unavailable" }
export type ResourceDescriptionV1 = AvailableResourceDescriptionV1 | MissingResourceDescriptionV1 | UnsupportedResourceDescriptionV1;

export interface InvocationRequestV1 { readonly schema: "InvocationRequestV1"; readonly clientRequestId: string; readonly address: ResourceAddressV1; readonly attachmentId: string; readonly catalogueRevision: number; readonly input: Readonly<Record<string, unknown>> }
export interface ApprovalResumeV1 { readonly continuationKind: "approval"; readonly decision: OwnerDecisionV1; readonly decisionDigest: string }
export interface AuthorizationResumeV1 { readonly continuationKind: "authorization"; readonly completionReference: string; readonly completionDigest: string }
export type ContinuationCompletionV1 = ApprovalResumeV1 | AuthorizationResumeV1;
export interface ResumeRequestV1 { readonly schema: "ResumeRequestV1"; readonly invocationId: string; readonly continuationId: string; readonly completion: ContinuationCompletionV1 }
export interface InvocationInlineOutputV1 { readonly kind: "inline_json"; readonly canonicalJson: string; readonly sha256: string; readonly mediaType: "application/json"; readonly size: number }
export interface InvocationArtifactOutputV1 { readonly kind: "artifact"; readonly artifactId: string; readonly sha256: string; readonly mediaType: string; readonly size: number }
export type InvocationOutputV1 = InvocationInlineOutputV1 | InvocationArtifactOutputV1;
export interface InvocationCompletedV1 { readonly schema: "InvocationResultV1"; readonly status: "completed"; readonly invocationId: string; readonly output: InvocationOutputV1 }
export type InvocationFailureReasonV1 = "invalid_request" | "stale_address" | "dispatch_failed" | "permission_denied" | "unsupported_in_c0";
export interface InvocationFailedV1 { readonly schema: "InvocationResultV1"; readonly status: "failed"; readonly invocationId: string; readonly reason: InvocationFailureReasonV1; readonly message: string }
export interface InvocationEffectUnknownV1 { readonly schema: "InvocationResultV1"; readonly status: "effect_unknown"; readonly invocationId: string; readonly reconciliationId: string; readonly reason: "provider_timeout" | "connection_lost" | "process_crash" }
export type InvocationResultV1 = InvocationCompletedV1 | InvocationFailedV1 | InvocationEffectUnknownV1;
export interface InvocationContinuationV1 { readonly schema: "InvocationContinuationV1"; readonly status: "continuation"; readonly invocationId: string; readonly continuationId: string; readonly continuationKind: "approval" | "authorization"; readonly decisionDigest: string; readonly prompt: string }
export type InvocationOutcomeV1 = InvocationResultV1 | InvocationContinuationV1;

export type ProductDaemonV1 =
  | { readonly status: "healthy"; readonly mode: "empty" | "active"; readonly socketTransport: "unix-domain" }
  | { readonly status: "degraded"; readonly mode: "degraded"; readonly socketTransport: "unix-domain"; readonly reason: "owner_unavailable" | "stale_projection" | "recovery" };
export interface ProductProjectionV1 { readonly schema: "ProductProjectionV1"; readonly daemon: ProductDaemonV1; readonly connections: ConnectionSnapshotV1; readonly catalogue: CatalogueSnapshotV1; readonly agentAccess: AgentSnapshotV1 }
export interface ControlStatusV1 { readonly schema: "ControlStatusV1"; readonly product: ProductProjectionV1; readonly database: { readonly owner: "connectd"; readonly schemaVersion: 1 }; readonly credentialStore: { readonly mode: "os-credential-store"; readonly available: boolean; readonly secretMaterialRead: false } }

export interface LiveEvidenceFileV1 { readonly path: string; readonly sha256: string; readonly kind: "screenshot" | "recording" | "transcript" | "logs" | "command-output" | "environment" | "phase-state"; readonly phase: "prepare" | "pre-reboot" | "post-reboot" | "finalize" | "release"; readonly purpose: "visible_empty_state" | "cleanup_preserve" | "cleanup_remove" | "release_verification" | "operator_note"; readonly recorded_at?: string }
export interface LiveProcessIdentityV1 { readonly name: "connectd"; readonly pid: number; readonly executable_path: string; readonly executable_sha256: string; readonly signed_sidecar_sha256: string }
export interface LivePreflightV1 { readonly node: "absent" | "supported"; readonly source_checkout: "absent"; readonly prior_connect_state: "absent"; readonly npm_install?: "exact_tarball"; readonly installed_bin?: string; readonly state_directory: string; readonly observed_at: string }
export interface LiveRecoveryV1 { readonly termination: "os_signal" | "not_executed"; readonly termination_evidence: string; readonly restart_ms: number | null; readonly restart_bound_ms: 5000; readonly process_count_before: number; readonly process_count_after: number; readonly executable_sha256: string; readonly sqlite_owner_count: number; readonly evidence_paths: readonly string[] }
export interface LiveCleanupV1 { readonly preserve: { readonly service: "removed" | "not_executed"; readonly state: "preserved" | "not_executed"; readonly evidence_paths: readonly string[] }; readonly remove: { readonly service: "removed" | "not_executed"; readonly state: "removed" | "not_executed"; readonly evidence_paths: readonly string[] } }
export interface LiveEnvironmentV1 { readonly role: "desktop" | "cli"; readonly machine_id: string; readonly user_id: string; readonly os: string; readonly cpu_architecture: "arm64" | "unknown"; readonly fresh: boolean; readonly preflight: LivePreflightV1; readonly boot_identity_before: string; readonly boot_identity_after: string; readonly reboot_verified: boolean; readonly process_identities: readonly LiveProcessIdentityV1[]; readonly recovery: LiveRecoveryV1; readonly cleanup: LiveCleanupV1; readonly snapshot_agreement_digest: string; readonly public_action_evidence_paths: readonly string[] }
export interface LivePhaseV1 { readonly phase: "prepare" | "pre-reboot" | "post-reboot" | "finalize"; readonly recorded_at: string; readonly previous_digest: string | null; readonly state_digest: string; readonly observation_digests: readonly [string, string]; readonly observation_paths: readonly [string, string]; readonly evidence_paths: readonly string[] }
export interface ReleaseVerificationCommandV1 { readonly command: string; readonly output_path: string; readonly output_sha256: string; readonly status: "pass" | "fail" }
export interface ReleaseVerificationV1 { readonly identity: string; readonly commands: readonly ReleaseVerificationCommandV1[]; readonly outcomes: { readonly codesign: "pass" | "fail" | "not_run"; readonly hardened_runtime: "pass" | "fail" | "not_run"; readonly timestamp: "pass" | "fail" | "not_run"; readonly notarization: "pass" | "fail" | "not_run"; readonly stapler: "pass" | "fail" | "not_run"; readonly gatekeeper: "pass" | "fail" | "not_run" }; readonly sidecar_sha256: string; readonly zip_sha256: string; readonly npm_sha256: string }
export type LiveProofVerdictV1 = "pass" | "fail" | "blocked";
export interface LiveProofBlockerV1 { readonly code: string; readonly detail: string; readonly observedAt: string; readonly executed: boolean }
export interface LiveProofBaseV1 { readonly schema: "LiveProofV1"; readonly milestone: LiveProofGateV1; readonly commit_sha: string; readonly artifact_set_sha256: string; readonly expires_at: string; readonly operator: string; readonly started_at: string; readonly finished_at: string; readonly verdict: LiveProofVerdictV1 }
export interface LiveProofObservedV1 extends LiveProofBaseV1 { readonly verdict: "pass" | "fail"; readonly collector_kit_sha256?: string; readonly environments: readonly LiveEnvironmentV1[]; readonly phase_chain: readonly LivePhaseV1[]; readonly evidence_files: readonly LiveEvidenceFileV1[]; readonly release_verification: ReleaseVerificationV1; readonly owner_snapshot_digests: { readonly connections: string; readonly catalogue: string; readonly agent_access: string; readonly desktop_projection: string; readonly cli_projection: string }; readonly snapshot_agreement: { readonly desktop_cli: boolean; readonly owners: boolean } }
export interface LiveProofBlockedV1 extends LiveProofBaseV1 { readonly verdict: "blocked"; readonly blockers: readonly LiveProofBlockerV1[]; readonly executed_attempts: readonly string[]; readonly unexecuted_requirements: readonly string[]; readonly evidence_files: readonly LiveEvidenceFileV1[] }
export type LiveProofV1 = LiveProofObservedV1 | LiveProofBlockedV1;

export type ExecutorDispositionV1 = "equivalent" | "ported_with_attribution" | "blocking_gap";
export interface ExecutorCapabilityEntryV1 { readonly capability_id: string; readonly category: string; readonly source_locators: readonly string[]; readonly shipped_reachable: boolean; readonly disposition: ExecutorDispositionV1; readonly connect_owner: ConnectOwnerV1; readonly delivery_task: DeliveryTaskV1; readonly live_proof?: LiveProofGateV1; readonly license_status: "clear" | "review_required" | "not_shipped"; readonly evidence_refs: readonly string[] }
export interface ExecutorCapabilityManifestV1 { readonly schema: "ExecutorCapabilityManifestV1"; readonly source_repository: string; readonly source_commit: string; readonly source_license_digest: string; readonly entries: readonly ExecutorCapabilityEntryV1[]; readonly manifest_digest: string }
