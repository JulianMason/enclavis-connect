export type AuthorityIdV1 = "local" | "enclavis";
export type ResourceKindV1 = "model" | "tool";
export type ConnectOwnerV1 = "Connections" | "Catalogue" | "AgentAccess" | "HostComposition";
export type DeliveryTaskV1 = "C1" | "C2" | "C3" | "C4" | "C5" | "post-beta-unsupported";
export type LiveProofGateV1 = "C1-LIVE" | "C2-LIVE" | "C3-LIVE" | "C4-LIVE" | "C5-LIVE" | "post-beta-unsupported";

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

export interface OwnerConfirmationV1 {
  readonly schema: "OwnerConfirmationV1";
  readonly planId: string;
  readonly planDigest: string;
  readonly confirmedAt: string;
}

export interface ConnectionQueryV1 {
  readonly authorityId?: AuthorityIdV1;
}

export interface AgentQueryV1 {
  readonly includeUnsupported?: boolean;
}

export interface SearchQueryV1 {
  readonly text?: string;
  readonly resourceKind?: ResourceKindV1;
  readonly cursor?: string;
}

export interface ConnectionSnapshotV1 {
  readonly schema: "ConnectionSnapshotV1";
  readonly authorityId: "local";
  readonly status: "empty" | "ready" | "degraded";
  readonly models: readonly ConnectionModelSummaryV1[];
  readonly toolSources: readonly ToolSourceSummaryV1[];
  readonly generation: number;
}

export interface ConnectionModelSummaryV1 {
  readonly connectionId: string;
  readonly provider: string;
  readonly label: string;
  readonly enabled: boolean;
  readonly generation: number;
}

export interface ToolSourceSummaryV1 {
  readonly connectionId: string;
  readonly protocol: "mcp" | "openapi" | "graphql" | "discovery" | "website" | "custom";
  readonly label: string;
  readonly enabled: boolean;
  readonly generation: number;
}

export interface CatalogueSnapshotV1 {
  readonly schema: "CatalogueSnapshotV1";
  readonly status: "empty" | "ready" | "degraded";
  readonly authorityRevision: number;
  readonly models: readonly ResourceSummaryV1[];
  readonly tools: readonly ResourceSummaryV1[];
}

export interface ResourceSummaryV1 {
  readonly address: ResourceAddressV1;
  readonly label: string;
  readonly description?: string;
}

export interface AgentSnapshotV1 {
  readonly schema: "AgentSnapshotV1";
  readonly status: "empty" | "ready" | "degraded";
  readonly agents: readonly AgentSummaryV1[];
}

export interface AgentSummaryV1 {
  readonly agentId: string;
  readonly displayName: string;
  readonly installed: boolean;
  readonly attached: boolean;
  readonly generation: number;
}

export interface ConnectionPlanV1 {
  readonly schema: "ConnectionPlanV1";
  readonly planId: string;
  readonly status: "ready" | "expired" | "rejected" | "unsupported_in_c0";
  readonly command: ConnectionCommandV1;
}

export interface AgentPlanV1 {
  readonly schema: "AgentPlanV1";
  readonly planId: string;
  readonly status: "ready" | "expired" | "rejected" | "unsupported_in_c0";
  readonly command: AgentCommandV1;
}

export interface ConnectionResultV1 {
  readonly schema: "ConnectionResultV1";
  readonly status: "applied" | "rejected" | "unsupported_in_c0";
  readonly planId: string;
}

export interface AgentResultV1 {
  readonly schema: "AgentResultV1";
  readonly status: "applied" | "rejected" | "unsupported_in_c0";
  readonly planId: string;
}

export interface ResourceDescriptionV1 {
  readonly schema: "ResourceDescriptionV1";
  readonly status: "available" | "not_found" | "unsupported_in_c0";
  readonly address: ResourceAddressV1;
  readonly label?: string;
  readonly description?: string;
  readonly inputSchema?: Readonly<Record<string, unknown>>;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
}

export interface InvocationRequestV1 {
  readonly schema: "InvocationRequestV1";
  readonly clientRequestId: string;
  readonly address: ResourceAddressV1;
  readonly input: Readonly<Record<string, unknown>>;
}

export interface ResumeRequestV1 {
  readonly schema: "ResumeRequestV1";
  readonly invocationId: string;
}

export interface InvocationResultV1 {
  readonly schema: "InvocationResultV1";
  readonly status: "completed" | "failed" | "unsupported_in_c0";
  readonly invocationId?: string;
  readonly output?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
}

export interface InvocationContinuationV1 {
  readonly schema: "InvocationContinuationV1";
  readonly status: "continuation";
  readonly invocationId: string;
  readonly continuationId: string;
  readonly prompt: string;
}

export type InvocationOutcomeV1 = InvocationResultV1 | InvocationContinuationV1;

export interface ProductProjectionV1 {
  readonly schema: "ProductProjectionV1";
  readonly daemon: {
    readonly status: "healthy";
    readonly mode: "offline-empty";
    readonly socketTransport: "unix-domain";
  };
  readonly connections: ConnectionSnapshotV1;
  readonly catalogue: CatalogueSnapshotV1;
  readonly agentAccess: AgentSnapshotV1;
}

export interface ControlStatusV1 {
  readonly schema: "ControlStatusV1";
  readonly product: ProductProjectionV1;
  readonly database: {
    readonly owner: "connectd";
    readonly schemaVersion: 1;
  };
  readonly credentialStore: {
    readonly mode: "os-credential-store";
    readonly available: boolean;
    readonly secretMaterialRead: false;
  };
}

export interface LiveProofV1 {
  readonly schema: "LiveProofV1";
  readonly milestone: string;
  readonly commit_sha: string;
  readonly artifact_sha256: readonly string[];
  readonly signature_status: "signed" | "unsigned" | "not_available";
  readonly signature_identity: string | null;
  readonly macos_version: string;
  readonly cpu_architecture: string;
  readonly clean_environment_id: string;
  readonly agent_versions: readonly string[];
  readonly upstream_versions_or_account_kinds: readonly string[];
  readonly started_at: string;
  readonly finished_at: string;
  readonly operator: string;
  readonly exact_public_actions: readonly string[];
  readonly expected_visible_outcomes: readonly string[];
  readonly observed_visible_outcomes: readonly string[];
  readonly redacted_screenshots_or_recording: readonly string[];
  readonly redacted_cli_transcript: string;
  readonly redacted_daemon_logs: string;
  readonly evidence_files: readonly EvidenceFileV1[];
  readonly environment: LiveEnvironmentV1;
  readonly release_verification: ReleaseVerificationV1;
  readonly restart_or_fault_injection: string;
  readonly post_recovery_state: string;
  readonly cleanup_result: string;
  readonly owner_snapshot_digests: Readonly<Record<string, string>>;
  readonly verdict: "pass" | "fail" | "blocked";
}

export interface EvidenceFileV1 {
  readonly path: string;
  readonly sha256: string;
  readonly kind: "screenshot" | "recording" | "transcript" | "logs" | "command-output" | "environment";
}

export interface LiveEnvironmentV1 {
  readonly machine_id: string;
  readonly user_id: string;
  readonly boot_identity_before: string;
  readonly boot_identity_after: string;
  readonly fresh: boolean;
  readonly reboot_verified: boolean;
  readonly process_identities: readonly { readonly name: string; readonly pid: number; readonly executable_sha256: string }[];
}

export interface ReleaseVerificationV1 {
  readonly commands: readonly { readonly command: string; readonly output_path: string; readonly output_sha256: string; readonly status: "pass" | "fail" }[];
  readonly outcomes: { readonly codesign: "pass" | "fail" | "not_run"; readonly notarization: "pass" | "fail" | "not_run"; readonly stapler: "pass" | "fail" | "not_run"; readonly gatekeeper: "pass" | "fail" | "not_run" };
}

export type ExecutorDispositionV1 = "equivalent" | "ported_with_attribution" | "blocking_gap";

export interface ExecutorCapabilityEntryV1 {
  readonly capability_id: string;
  readonly category: string;
  readonly source_locators: readonly string[];
  readonly shipped_reachable: boolean;
  readonly disposition: ExecutorDispositionV1;
  readonly connect_owner: ConnectOwnerV1;
  readonly delivery_task: DeliveryTaskV1;
  readonly live_proof: LiveProofGateV1;
  readonly license_status: "clear" | "review_required" | "not_shipped";
  readonly evidence_refs: readonly string[];
}

export interface ExecutorCapabilityManifestV1 {
  readonly schema: "ExecutorCapabilityManifestV1";
  readonly source_repository: string;
  readonly source_commit: string;
  readonly source_license_digest: string;
  readonly entries: readonly ExecutorCapabilityEntryV1[];
  readonly manifest_digest: string;
}
