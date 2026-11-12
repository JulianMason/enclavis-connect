import type { PackageRecoveryChoiceV1, PackageSnapshotV1 } from "./package-types.js";

export * from "./package-types.js";
export type * from "./tool-call-types.js";
export type AuthorityIdV1 = "local" | "enclavis";
export type ResourceKindV1 = "model" | "tool";
export type ConnectOwnerV1 = "Connections" | "Catalogue" | "AgentAccess" | "Packages" | "HostComposition";
export type DeliveryTaskV1 = "C1" | "C2" | "C3" | "C4" | "C5" | "post-beta-unsupported";
/** JSON-shaped data crossing a Connect contract boundary. */
export interface ContractJsonObjectV1 { readonly [key: string]: ContractJsonV1 | undefined }
export type ContractJsonV1 = string | number | boolean | null | readonly ContractJsonV1[] | ContractJsonObjectV1;

export interface ResourceAddressV1 {
  readonly schema: "ResourceAddressV1";
  readonly authorityId: AuthorityIdV1;
  readonly connectionId: string;
  readonly connectionGeneration: number;
  readonly resourceKind: ResourceKindV1;
  readonly operationKey: string;
}

export interface ModelRouteAddressV1 {
  readonly schema: "ModelRouteAddressV1";
  readonly authorityId: AuthorityIdV1;
  readonly routeId: string;
  readonly routeGeneration: number;
  readonly modelId: string;
}
export type CatalogueAddressV1 = ResourceAddressV1 | ModelRouteAddressV1;

export type ModelRouteSchedulingStrategyV1 = "direct" | "round_robin" | "weighted_round_robin" | "fill_first";
export interface ModelRouteTargetV1 {
  readonly schema: "ModelRouteTargetV1";
  readonly connectionId: string;
  readonly connectionGeneration: number;
  readonly upstreamModelId: string;
  readonly label: string;
  readonly weight?: number;
  readonly priority?: number;
}
export interface ModelRouteAffinityV1 { readonly enabled: boolean; readonly ttlSeconds: number }
/** Upstream statuses that move a call to the route's next target before any output, and how long the failing target rests. */
export interface ModelRouteFailoverV1 { readonly statuses: readonly number[]; readonly cooldownSeconds?: number }
export interface ModelRoutePolicyV1 {
  readonly schema: "ModelRoutePolicyV1";
  readonly strategy: ModelRouteSchedulingStrategyV1;
  readonly affinity?: ModelRouteAffinityV1;
  readonly failover?: ModelRouteFailoverV1;
  readonly maxPhysicalAttempts: number;
  readonly substitution: "exact_model" | "explicit";
}
export interface ModelRouteV1 {
  readonly schema: "ModelRouteV1";
  readonly routeId: string;
  readonly generation: number;
  readonly label: string;
  readonly modelId: string;
  readonly targets: readonly ModelRouteTargetV1[];
  readonly policy: ModelRoutePolicyV1;
  readonly lifecycleState: "active" | "tombstoned";
}

/**
 * What the owner types once. `value` is upstream credential material: it exists
 * only on the way in, is moved straight into the OS credential store, and never
 * reaches a plan, a snapshot, a database row, a log line or a UI.
 */
/** Optional non-secret provider-specific authorization query parameters. */
export type OAuthAuthorizationParametersV1 = Readonly<Record<string, string>>;

/** Closed profile for provider-native OAuth subscription transport. */
export type OAuthSubscriptionProfile = "codex_subscription" | "claude_subscription" | "generic_oauth";

/** Closed profile for provider-native model API transport. */
export type ModelWireProfile = "openai_compatible" | "anthropic_api" | "gemini_api";

export type ConnectionCredentialInputV1 =
  | { readonly kind: "api_key"; readonly value: string }
  /** A personal AgentCard connection token. It is kept in the OS credential store under the ordinary Connection lifecycle. */
  | { readonly kind: "agentcard_user_token"; readonly value: string }
  | { readonly kind: "oauth"; readonly provider: string; readonly authorizationEndpoint: string; readonly tokenEndpoint: string; readonly clientId: string; /** Optional provider client material. It crosses this input boundary only and is stored in Keychain with the grant. */ readonly clientSecret?: string; readonly scopes: readonly string[]; readonly authorizationParameters?: OAuthAuthorizationParametersV1; /** An optional, owner-reviewed API origin when a pinned spec is hosted elsewhere. */ readonly deliveryAudience?: string; readonly subscriptionProfile?: OAuthSubscriptionProfile }
  | { readonly kind: "none" };

/** The source kinds Connect can speak. Only `mcp` answers before C2. */
export type ToolProtocolV1 = "mcp" | "openapi" | "graphql" | "discovery" | "website" | "custom" | "executable";

/** What a plan, a result or a rendered surface may carry: the kind, never the material. */
export type ConnectionCredentialRefV1 = { readonly kind: "api_key" | "agentcard_user_token" | "none" } | { readonly kind: "oauth"; readonly provider: string; readonly deliveryAudience?: string; readonly subscriptionProfile: OAuthSubscriptionProfile };

export type ConnectionCommandV1 = (
  | { readonly kind: "add_model"; readonly provider: string; readonly endpoint: string; readonly label?: string; readonly modelKey?: string; readonly wireProfile?: ModelWireProfile; readonly credential: ConnectionCredentialInputV1 }
  | { readonly kind: "configure_model_route"; readonly routeId?: string; readonly label: string; readonly modelId: string; readonly targets: readonly ModelRouteTargetV1[]; readonly policy: ModelRoutePolicyV1 }
  | { readonly kind: "add_tool_source"; readonly protocol: ToolProtocolV1; readonly source: string; readonly label?: string; readonly credential: ConnectionCredentialInputV1 }
  /** AgentCard is a user-scoped financial provider and is never admitted as a generic MCP source. */
  | { readonly kind: "add_agentcard"; readonly label?: string; readonly credential: Extract<ConnectionCredentialInputV1, { readonly kind: "agentcard_user_token" }> }
  | { readonly kind: "select_model"; readonly connectionId: string; readonly modelKey: string }
  | { readonly kind: "reauthorize"; readonly connectionId: string }
  | { readonly kind: "enable"; readonly connectionId: string }
  | { readonly kind: "disable"; readonly connectionId: string }
  | { readonly kind: "disconnect"; readonly connectionId: string }) & { readonly authorityId?: AuthorityIdV1 };

/** The command as a plan records it. Structurally unable to hold credential material. */
export type RedactedConnectionCommandV1 =
  | { readonly kind: "add_model"; readonly provider: string; readonly endpoint: string; readonly label?: string; readonly modelKey?: string; readonly wireProfile?: ModelWireProfile; readonly credential: ConnectionCredentialRefV1 }
  | { readonly kind: "configure_model_route"; readonly routeId: string; readonly label: string; readonly modelId: string; readonly targets: readonly ModelRouteTargetV1[]; readonly policy: ModelRoutePolicyV1 }
  | { readonly kind: "add_tool_source"; readonly protocol: Exclude<ToolProtocolV1, "executable">; readonly source: string; readonly label?: string; readonly credential: ConnectionCredentialRefV1 }
  | { readonly kind: "add_tool_source"; readonly protocol: "executable"; readonly source: string; readonly label?: string; readonly credential: ConnectionCredentialRefV1; readonly packageBinding: { readonly packageId: string; readonly packageRevision: number; readonly trustGrantDigest: string } }
  | { readonly kind: "add_agentcard"; readonly label: string; readonly credential: { readonly kind: "agentcard_user_token" }; readonly providerContractDigest: string; readonly purchaseStatus: "setup_required" }
  | Exclude<ConnectionCommandV1, { readonly kind: "add_model" } | { readonly kind: "add_tool_source" } | { readonly kind: "configure_model_route" }>;

export type AgentCommandV1 =
  | { readonly kind: "attach"; readonly agentId: string; readonly toolkitId?: string }
  /** Prepare a user-approved acquisition from Connect's pinned official registry. */
  | { readonly kind: "acquire"; readonly agentId: string }
  /** Prepare an explicit, user-approved update using the agent's owner route. */
  | { readonly kind: "update"; readonly agentId: string }
  /** Configure and prove only the connected model surface. */
  | { readonly kind: "attach_model"; readonly agentId: string }
  | { readonly kind: "repair"; readonly agentId: string; readonly toolkitId?: string }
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
  readonly recoveryChoice?: PackageRecoveryChoiceV1;
}

export interface ConnectionQueryV1 { readonly authorityId?: AuthorityIdV1 }
export interface AgentQueryV1 { readonly includeUnsupported?: boolean }
export interface SearchQueryV1 {
  readonly text?: string;
  readonly resourceKind?: ResourceKindV1;
  /** Exact connection label; pass the label verbatim when a user names a source. */
  readonly sourceLabel?: string;
  readonly cursor?: string;
  /** Present only for an attached-agent scoped catalogue view. */
  readonly attachmentId?: string;
}

export type ConnectionFactProvenanceV1 = "canonical_connection_row" | "canonical_catalogue" | "canonical_probe";
export type ConnectionUnavailableReasonV1 = "not_stored" | "not_verified" | "malformed";
export type ConnectionFactV1<Value> =
  | { readonly status: "available"; readonly value: Value; readonly provenance: ConnectionFactProvenanceV1 }
  | { readonly status: "unavailable"; readonly reason: ConnectionUnavailableReasonV1; readonly provenance: ConnectionFactProvenanceV1 };

export interface ConnectionIdentityProjectionV1 {
  /** Provider identity is absent until a certified provider profile is durable. */
  readonly account: ConnectionFactV1<string>;
  readonly workspace: ConnectionFactV1<string>;
  readonly profile: ConnectionFactV1<string>;
  readonly lastChecked: ConnectionFactV1<string>;
  readonly scopes: ConnectionFactV1<readonly string[]>;
}

export type ConnectionHealthV1 = "ready" | "disabled" | "verification_required" | "staging" | "disconnected";
export type ConnectionLifecycleStateV1 = "staging" | "connected" | "disabled" | "verification_required" | "disconnected";
export type ConnectionCredentialMethodV1 = "api_key" | "oauth" | "agentcard_user_token" | "none";

export interface ConnectionModelDetailV1 {
  readonly operationKey: string;
  readonly label: string;
  readonly description: string;
  readonly provenance: "canonical_catalogue";
}

export interface ConnectionToolOperationDetailV1 {
  readonly operationKey: string;
  readonly label: string;
  readonly description: string;
  readonly provenance: "canonical_catalogue";
  /** The canonical source floor for this operation; absent means the authority did not certify it. */
  readonly sourceMinimum?: ToolkitPolicyActionV1;
}

export type ModelEligibilityProjectionV1 =
  | { readonly status: "eligible" }
  | { readonly status: "limited"; readonly reason: "quota_exhausted" | "cooldown" | "provider_unavailable"; readonly until: string }
  | { readonly status: "unavailable"; readonly reason: "malformed" };

export interface ConnectionModelDetailProjectionV1 {
  readonly endpoint: string;
  readonly credentialMethod: ConnectionCredentialMethodV1;
  readonly lifecycleState: ConnectionLifecycleStateV1;
  readonly health: ConnectionHealthV1;
  readonly revision: number;
  readonly eligibility: ModelEligibilityProjectionV1;
  readonly identity: ConnectionIdentityProjectionV1;
  readonly modelCount: number;
  readonly models: readonly ConnectionModelDetailV1[];
  readonly subscriptionProfile?: OAuthSubscriptionProfile;
}

export interface ToolSourceDetailProjectionV1 {
  readonly source: string;
  readonly credentialMethod: ConnectionCredentialMethodV1;
  readonly lifecycleState: ConnectionLifecycleStateV1;
  readonly health: ConnectionHealthV1;
  readonly revision: number;
  readonly identity: ConnectionIdentityProjectionV1;
  readonly operationCount: number;
  readonly operations: readonly ConnectionToolOperationDetailV1[];
}

export interface ConnectionModelSummaryV1 {
  readonly connectionId: string;
  readonly authorityId: AuthorityIdV1;
  readonly provider: string;
  readonly label: string;
  /** The exact advertised model this source will route to, when chosen. */
  readonly modelKey?: string;
  readonly enabled: boolean;
  readonly generation: number;
  /** Whether this connection can renew its provider authorization in place. */
  readonly reauthorizable: boolean;
  /** Secret-safe detail sourced from this connection row and its catalogue. */
  readonly detail?: ConnectionModelDetailProjectionV1;
}

export interface ToolSourceSummaryV1 {
  readonly connectionId: string;
  readonly authorityId: AuthorityIdV1;
  readonly protocol: ToolProtocolV1;
  readonly label: string;
  readonly enabled: boolean;
  readonly generation: number;
  /** Safe hosted-provider state; token material never appears in this snapshot. */
  readonly hostedProvider?: { readonly kind: "agentcard"; readonly contractDigest: string; readonly purchaseStatus: "setup_required" };
  /** Secret-safe detail sourced from this connection row and its catalogue. */
  readonly detail?: ToolSourceDetailProjectionV1;
}

/** A stable Toolkit selector; transient catalogue and connection generations never enter it. */
export interface ToolkitSelectorV1 {
  readonly schema: "ToolkitSelectorV1";
  readonly authorityId?: AuthorityIdV1;
  readonly connectionId?: string;
  readonly resourceKind?: "tool";
  readonly operationKey?: { readonly kind: "exact" | "prefix"; readonly value: string };
}

export type ToolkitPolicyActionV1 = "allow" | "require_approval" | "block";
/** Capabilities whose sources stay hidden until a Toolkit opts in explicitly. */
export type ToolkitCapabilityV1 = "financial";
/** Stable pre-C3 alias and durable binding for ordinary attachments. */
export const defaultToolkitId = "default";
/** Built-in, explicitly selectable policy for hosted financial providers. */
export const financialToolkitId = "financial";

export interface ToolkitRuleV1 {
  readonly ruleId: string;
  readonly position: number;
  readonly selector: ToolkitSelectorV1;
  readonly action: ToolkitPolicyActionV1;
}

/** One immutable Toolkit generation. A tombstone has no selectable rules. */
export interface ToolkitGenerationV1 {
  readonly schema: "ToolkitGenerationV1";
  readonly toolkitId: string;
  readonly slug: string;
  readonly label: string;
  readonly generation: number;
  readonly defaultAction: ToolkitPolicyActionV1;
  readonly capabilities: readonly ToolkitCapabilityV1[];
  readonly rules: readonly ToolkitRuleV1[];
  readonly lifecycleState: "active" | "tombstoned";
}

export interface ToolkitSummaryV1 {
  readonly toolkitId: string;
  readonly slug: string;
  readonly label: string;
  readonly generation: number;
  readonly lifecycleState: ToolkitGenerationV1["lifecycleState"];
  readonly defaultAction: ToolkitPolicyActionV1;
  readonly capabilities: readonly ToolkitCapabilityV1[];
  readonly rules: readonly ToolkitRuleV1[];
}

export interface ToolkitSnapshotV1 { readonly schema: "ToolkitSnapshotV1"; readonly toolkits: readonly ToolkitSummaryV1[]; }
export interface ToolkitQueryV1 { readonly toolkitId?: string; readonly includeTombstoned?: boolean; }
export type ToolkitCommandV1 =
  | { readonly kind: "create"; readonly slug: string; readonly label: string; readonly defaultAction: ToolkitPolicyActionV1; readonly capabilities: readonly ToolkitCapabilityV1[]; readonly rules: readonly ToolkitRuleV1[] }
  | { readonly kind: "update"; readonly toolkitId: string; readonly generation: number; readonly slug: string; readonly label: string; readonly defaultAction: ToolkitPolicyActionV1; readonly capabilities: readonly ToolkitCapabilityV1[]; readonly rules: readonly ToolkitRuleV1[] }
  | { readonly kind: "delete"; readonly toolkitId: string; readonly generation: number };
export interface ReadyToolkitPlanV1 { readonly schema: "ToolkitPlanV1"; readonly planId: string; readonly status: "ready"; readonly command: ToolkitCommandV1; readonly planDigest: string; readonly expiresAt: string; }
export interface RejectedToolkitPlanV1 { readonly schema: "ToolkitPlanV1"; readonly planId: string; readonly status: "rejected"; readonly reason: "invalid_command" | "conflict" | "attached"; }
export type ToolkitPlanV1 = ReadyToolkitPlanV1 | RejectedToolkitPlanV1;
export interface AppliedToolkitResultV1 { readonly schema: "ToolkitResultV1"; readonly status: "applied"; readonly planId: string; readonly toolkitId: string; readonly generation: number; readonly lifecycleState: ToolkitGenerationV1["lifecycleState"]; }
export interface RejectedToolkitResultV1 { readonly schema: "ToolkitResultV1"; readonly status: "rejected"; readonly planId: string; readonly reason: "invalid_confirmation" | "owner_denied" | "plan_expired" | "generation_conflict" | "attached" | "apply_failed"; }
export type ToolkitResultV1 = AppliedToolkitResultV1 | RejectedToolkitResultV1;

export interface EmptyConnectionSnapshotV1 {
  readonly schema: "ConnectionSnapshotV1";
  readonly authorityId: AuthorityIdV1;
  readonly status: "empty";
  readonly models: readonly [];
  readonly toolSources: readonly [];
  readonly generation: 0;
  readonly pendingAuthorizations?: readonly PendingConnectionAuthorizationV1[];
}
export interface AvailableConnectionSnapshotV1 {
  readonly schema: "ConnectionSnapshotV1";
  readonly authorityId: AuthorityIdV1;
  readonly status: "ready";
  readonly models: readonly ConnectionModelSummaryV1[];
  readonly toolSources: readonly ToolSourceSummaryV1[];
  readonly generation: number;
  readonly pendingAuthorizations?: readonly PendingConnectionAuthorizationV1[];
}
export interface DegradedConnectionSnapshotV1 {
  readonly schema: "ConnectionSnapshotV1";
  readonly authorityId: AuthorityIdV1;
  readonly status: "degraded";
  readonly models: readonly ConnectionModelSummaryV1[];
  readonly toolSources: readonly ToolSourceSummaryV1[];
  readonly generation: number;
  readonly degradation: "source_unavailable" | "verification_required" | "stale_projection";
  readonly pendingAuthorizations?: readonly PendingConnectionAuthorizationV1[];
}
export type ConnectionSnapshotV1 = EmptyConnectionSnapshotV1 | AvailableConnectionSnapshotV1 | DegradedConnectionSnapshotV1;

export interface PendingConnectionAuthorizationV1 { readonly schema: "PendingConnectionAuthorizationV1"; readonly connectionId: string; readonly provider: string; readonly label: string; readonly planId: string; readonly planDigest: string; readonly state: "authorization_pending" | "authorized"; }

export interface ResourceSummaryV1 {
  readonly address: ResourceAddressV1;
  readonly label: string;
  /** The user-facing connection label that offers a tool. */
  readonly sourceLabel?: string;
  readonly description: string;
}

export interface EmptySearchPageV1 {
  readonly schema: "SearchPageV1";
  readonly status: "empty";
  readonly items: readonly [];
  readonly nextCursor: null;
  /** Exact number of resources matching this query at authorityRevision. */
  readonly total: 0;
  readonly authorityRevision: 0;
}
export interface AvailableSearchPageV1 {
  readonly schema: "SearchPageV1";
  readonly status: "ready";
  readonly items: readonly ResourceSummaryV1[];
  readonly nextCursor: string | null;
  /** Exact number of resources matching this query at authorityRevision. */
  readonly total: number;
  readonly authorityRevision: number;
}
export interface DegradedSearchPageV1 {
  readonly schema: "SearchPageV1";
  readonly status: "degraded";
  readonly items: readonly ResourceSummaryV1[];
  readonly nextCursor: string | null;
  readonly total: number;
  readonly authorityRevision: number;
  readonly degradation: "authority_unavailable" | "stale_projection" | "partial_catalogue";
}
/** A page token is only meaningful for the exact catalogue revision that issued it. */
export interface ChangedSearchPageV1 {
  readonly schema: "SearchPageV1";
  readonly status: "catalogue_changed";
  readonly items: readonly [];
  readonly nextCursor: null;
  readonly total: 0;
  readonly authorityRevision: number;
}
export type SearchPageV1 = EmptySearchPageV1 | AvailableSearchPageV1 | DegradedSearchPageV1 | ChangedSearchPageV1;

export interface EmptyCatalogueSnapshotV1 {
  readonly schema: "CatalogueSnapshotV1";
  readonly status: "empty";
  readonly authorityRevision: 0;
  readonly models: readonly [];
  readonly tools: readonly [];
  readonly modelCount: 0;
  readonly toolCount: 0;
}
export interface AvailableCatalogueSnapshotV1 {
  readonly schema: "CatalogueSnapshotV1";
  readonly status: "ready";
  readonly authorityRevision: number;
  readonly models: readonly ResourceSummaryV1[];
  readonly tools: readonly ResourceSummaryV1[];
  /** Exact totals, not the bounded preview arrays above. */
  readonly modelCount: number;
  readonly toolCount: number;
}
export interface DegradedCatalogueSnapshotV1 {
  readonly schema: "CatalogueSnapshotV1";
  readonly status: "degraded";
  readonly authorityRevision: number;
  readonly models: readonly ResourceSummaryV1[];
  readonly tools: readonly ResourceSummaryV1[];
  readonly modelCount: number;
  readonly toolCount: number;
  readonly degradation: "authority_unavailable" | "stale_projection" | "partial_catalogue";
}
export type CatalogueSnapshotV1 = EmptyCatalogueSnapshotV1 | AvailableCatalogueSnapshotV1 | DegradedCatalogueSnapshotV1;

export interface AgentSummaryV1 {
  readonly agentId: string;
  readonly displayName: string;
  /** Stable identity used by invocation-ledger usage rows while attached. */
  readonly attachmentId?: string;
  /** Certified native agents and the one governed configurable MCP client are a closed union. */
  readonly attachmentKind?: "certified_agent" | "external_mcp_client";
  /** Version and adapter certification observed by the daemon's public discovery owner. */
  readonly binaryVersion?: string;
  readonly supported?: boolean;
  readonly certified?: boolean;
  /** Connect is still checking whether this agent is installed on this machine. */
  readonly detecting?: boolean;
  readonly installed: boolean;
  /** This machine can acquire a pinned official build with an explicit approval. */
  readonly acquisitionAvailable?: true;
  /** An explicit owner-bound update is available; it is never implicit. */
  readonly updateAvailable?: true;
  readonly update?: { readonly management: "connect_managed" | "vendor_managed"; readonly targetVersion?: string; readonly journeyUrl?: string };
  /** The certified acquisition outcome for this platform leaf. */
  readonly acquisition?: {
    readonly kind: "connect_managed_install" | "vendor_managed_acquisition";
    readonly officialUrl: string;
    /** Vendor-owned journey and re-detection contract; never an uninstall grant. */
    readonly journeyUrl?: string;
    readonly journey?: string;
    readonly detection?: string;
  };
  readonly attached: boolean;
  /** Certified surfaces this adapter can project into the native agent. */
  readonly modelCapable?: boolean;
  readonly toolsCapable?: boolean;
  /** The one-time external credential was issued and activation awaits initialize + tools/list. */
  readonly configurationPending?: true;
  /** The durable row exists, but its current configuration no longer reaches Connect. */
  readonly needsRepair?: boolean;
  /** Present for an attached agent; false means an explicit model-only attachment can be upgraded with tools. */
  readonly toolsAttached?: boolean;
  /** The active Toolkit selected for the current attachment. */
  readonly toolkitId?: string;
  /** False means this is an MCP-only attachment and no model route was claimed. */
  readonly modelAttached?: boolean;
  readonly attachmentMode?: "model_and_tools" | "model_only" | "mcp_only";
  /** AgentAccess-owned native Skill projections. Package bytes and manifest
   *  truth remain with Packages; these rows contain only target receipts. */
  readonly skillProjections?: readonly AgentSkillProjectionV1[];
  readonly generation: number;
  /** Last allocated generation, retained after a rollback or detach. */
  readonly lastGeneration: number;
}
export type AgentSkillProjectionStateV1 = "pending" | "present" | "withdrawn" | "edited" | "failed" | "recovery_required";
export interface AgentSkillProjectionV1 {
  readonly packageId: string;
  readonly packageRevision: number;
  readonly contributionId: string;
  readonly targetId: string;
  readonly attachmentGeneration: number;
  /** Presence here proves the target came from AgentAccess certification. */
  readonly targetEligibility: "certified";
  readonly managedCopyState: AgentSkillProjectionStateV1;
  readonly desiredState: "present" | "absent";
  readonly outcome?: "applied" | "removed" | "rolled_back" | "recovery_required";
  readonly reason?: "projection_conflict" | "projection_write_failed" | "recovery_required";
  /** Workbench project-local discovery is a separate host capability and is
   *  deliberately typed unavailable until a folder-open observation exists. */
  readonly projectScope: {
    readonly status: "unavailable";
    readonly reason: "project_scope_not_projected";
    readonly provenance: "herdr";
  };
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
export type PlanRejectReasonV1 = "unsupported_in_c0" | "invalid_command" | "conflict" | "not_authorized" | "source_changed" | "model_selection_required" | "model_not_configured" | "tools_not_configured" | "tools_not_eligible";
export type PlanExpiredReasonV1 = "expired";

export interface ReadyConnectionPlanV1 {
  readonly schema: "ConnectionPlanV1";
  readonly planId: string;
  readonly status: "ready";
  readonly command: RedactedConnectionCommandV1;
  readonly planDigest: string;
  readonly expiresAt: string;
  readonly expectedGeneration: number;
  readonly expectedSourceDigest: string;
  readonly changeSummary: PlanChangeSummaryV1;
}
export interface RejectedConnectionPlanV1 { readonly schema: "ConnectionPlanV1"; readonly planId: string; readonly status: "rejected"; readonly reason: PlanRejectReasonV1 }
export interface ExpiredConnectionPlanV1 { readonly schema: "ConnectionPlanV1"; readonly planId: string; readonly status: "expired"; readonly reason: PlanExpiredReasonV1; readonly expiredAt: string }
export type ConnectionPlanV1 = ReadyConnectionPlanV1 | RejectedConnectionPlanV1 | ExpiredConnectionPlanV1;

/** Redacted description of a pinned official agent acquisition. */
interface AgentAcquisitionPlanBaseV1 {
  readonly agentId: string;
  readonly displayName: string;
  readonly officialUrl: string;
  readonly normalAttachmentRequired: true;
}
export type AgentAcquisitionPlanV1 = AgentAcquisitionPlanBaseV1 & ({
  readonly distribution: "npm";
  readonly targetDirectory: string;
  readonly executablePath: string;
  readonly registryUrl: string;
  readonly packageIdentity: string;
  readonly packageVersion: string;
  readonly packageIntegrity: `sha512-${string}`;
  readonly platformPackageIdentity: string;
  readonly platformPackageVersion: string;
  readonly platformPackageIntegrity: `sha512-${string}`;
} | {
  readonly distribution: "archive";
  readonly targetDirectory: string;
  readonly executablePath: string;
  readonly archiveUrl: string;
  readonly archiveVersion: string;
  readonly archiveSha256: string;
  readonly publisher: string;
  readonly signingIdentity: string;
  readonly notarizationIdentity: string;
  readonly executableRelativePath: string;
} | {
  readonly distribution: "vendor";
  readonly vendorJourneyUrl: string;
  readonly journey: string;
  readonly detection: string;
});
export type ConnectManagedAgentAcquisitionPlanV1 = Exclude<AgentAcquisitionPlanV1, { readonly distribution: "vendor" }>;

export interface ReadyAgentPlanV1 {
  readonly schema: "AgentPlanV1";
  readonly planId: string;
  readonly status: "ready";
  readonly command: AgentCommandV1;
  readonly planDigest: string;
  readonly expiresAt: string;
  readonly expectedGeneration: number;
  /** The one generation this approved transition will allocate if it applies. */
  readonly nextGeneration: number;
  readonly expectedSourceDigest: string;
  readonly changeSummary: PlanChangeSummaryV1;
  readonly attachmentMode?: "model_and_tools" | "model_only" | "mcp_only";
  /** Present only for an approved official acquisition; attaching remains a separate approval. */
  readonly acquisition?: AgentAcquisitionPlanV1;
}
export interface RejectedAgentPlanV1 { readonly schema: "AgentPlanV1"; readonly planId: string; readonly status: "rejected"; readonly reason: PlanRejectReasonV1 }
export interface ExpiredAgentPlanV1 { readonly schema: "AgentPlanV1"; readonly planId: string; readonly status: "expired"; readonly reason: PlanExpiredReasonV1; readonly expiredAt: string }
export type AgentPlanV1 = ReadyAgentPlanV1 | RejectedAgentPlanV1 | ExpiredAgentPlanV1;

export type ResultRejectReasonV1 = "invalid_confirmation" | "owner_denied" | "plan_expired" | "generation_conflict" | "verification_failed" | "apply_failed" | "unsupported_in_c0";
export interface AppliedConnectionResultV1 { readonly schema: "ConnectionResultV1"; readonly status: "applied"; readonly planId: string; readonly planDigest: string; readonly currentGeneration: number; readonly currentStateDigest: string }
/** The owner confirmed a connection change; a system browser must now finish its OAuth challenge. */
export interface AuthorizationPendingConnectionResultV1 { readonly schema: "ConnectionResultV1"; readonly status: "authorization_pending"; readonly planId: string; readonly planDigest: string; readonly operationId: string; readonly authorizationUrl: string; readonly expiresAt: string }
export interface RejectedConnectionResultV1 { readonly schema: "ConnectionResultV1"; readonly status: "rejected"; readonly planId: string; readonly reason: ResultRejectReasonV1 }
export type ConnectionResultV1 = AppliedConnectionResultV1 | AuthorizationPendingConnectionResultV1 | RejectedConnectionResultV1;

/** What this generation actually proved.  A model-first attachment does not
 * pretend a tool canary ran: its tool surface is explicitly not configured. */
export interface AgentVerificationV1 { readonly modelCanary: "pass" | "not_configured"; readonly mcpToolCanary: "pass" | "not_configured"; readonly attachmentMode?: "model_and_tools" | "model_only" | "mcp_only" }
export interface AppliedAgentResultV1 { readonly schema: "AgentResultV1"; readonly status: "applied"; readonly planId: string; readonly planDigest: string; readonly currentGeneration: number; readonly verification: AgentVerificationV1 }
export interface RolledBackAgentResultV1 { readonly schema: "AgentResultV1"; readonly status: "rolled_back"; readonly planId: string; readonly planDigest: string; readonly reason: "model_canary_failed" | "mcp_canary_failed" | "both_canaries_failed"; readonly restoredStateDigest: string; readonly canaryDetail?: Readonly<{ readonly model?: string; readonly tool?: string }> }
export interface RejectedAgentResultV1 { readonly schema: "AgentResultV1"; readonly status: "rejected"; readonly planId: string; readonly reason: ResultRejectReasonV1 }
export interface AcquiredAgentResultV1 {
  readonly schema: "AgentResultV1";
  readonly status: "acquired";
  readonly planId: string;
  readonly planDigest: string;
  readonly agentId: string;
  readonly version: string;
  readonly executablePath: string;
  /** Acquisition never changes an agent's configuration or attachment state. */
  readonly normalAttachmentRequired: true;
}
/** A verified Connect-owned installation was atomically advanced to a new release. */
export interface UpdatedAgentResultV1 {
  readonly schema: "AgentResultV1";
  readonly status: "updated";
  readonly planId: string;
  readonly planDigest: string;
  readonly agentId: string;
  readonly version: string;
  readonly executablePath: string;
  readonly previousInstallationId: string;
  readonly normalAttachmentRequired: true;
}
/** The vendor owns the binary; Connect persists only this attachment continuation. */
export interface VendorAcquisitionPendingAgentResultV1 {
  readonly schema: "AgentResultV1";
  readonly status: "vendor_acquisition_pending";
  readonly planId: string;
  readonly planDigest: string;
  readonly agentId: string;
  readonly attachmentGeneration: number;
  readonly vendorJourneyUrl: string;
  readonly detection: string;
}
/**
 * Returned exactly once after an owner approves the external MCP attachment.
 * The credential is never persisted in SQLite or returned by a later snapshot
 * or replay. Losing it requires an owner-approved repair and a new generation.
 */
export interface ExternalMcpConfigurationPendingAgentResultV1 {
  readonly schema: "AgentResultV1";
  readonly status: "external_configuration_pending";
  readonly planId: string;
  readonly planDigest: string;
  readonly agentId: "external-mcp-client";
  readonly currentGeneration: number;
  readonly toolkitId: string;
  readonly endpoint: string;
  readonly headerName: "Authorization";
  readonly authorizationScheme: "Bearer";
  readonly credential?: string;
  readonly credentialDelivered: boolean;
  readonly activation: "initialize_and_tools_list";
}
/** A detach carries no canaries: nothing was verified, the agent's file was put back. */
/**
 * `settingsLeftBehind` is set where Connect could not take its lines out,
 * because the marks that say which lines are its own were gone from the file,
 * and settings shaped like Connect's, pointed at an address on this machine,
 * are still in it. It does not claim the agent is routed there, nor that the
 * address is this Connect: a detach has no live address to compare against.
 * The record is closed either way, and the owner is told which of the two it
 * was, so they know whether to open the file themselves.
 */
export interface DetachedAgentResultV1 { readonly schema: "AgentResultV1"; readonly status: "detached"; readonly planId: string; readonly planDigest: string; readonly releasedGeneration: number; readonly restoredStateDigest: string; readonly settingsLeftBehind?: true }
export type AgentResultV1 = AppliedAgentResultV1 | RolledBackAgentResultV1 | DetachedAgentResultV1 | RejectedAgentResultV1 | AcquiredAgentResultV1 | UpdatedAgentResultV1 | VendorAcquisitionPendingAgentResultV1 | ExternalMcpConfigurationPendingAgentResultV1;

export interface AvailableResourceDescriptionV1 { readonly schema: "ResourceDescriptionV1"; readonly status: "available"; readonly address: ResourceAddressV1; readonly label: string; readonly description: string; readonly inputSchema: Readonly<Record<string, unknown>>; readonly outputSchema: Readonly<Record<string, unknown>> }
export interface MissingResourceDescriptionV1 { readonly schema: "ResourceDescriptionV1"; readonly status: "not_found"; readonly address: ResourceAddressV1; readonly reason: "unknown_address" | "stale_revision" }
export interface UnsupportedResourceDescriptionV1 { readonly schema: "ResourceDescriptionV1"; readonly status: "unsupported_in_c0"; readonly address: ResourceAddressV1; readonly reason: "catalogue_not_ready" | "authority_unavailable" }
export type ResourceDescriptionV1 = AvailableResourceDescriptionV1 | MissingResourceDescriptionV1 | UnsupportedResourceDescriptionV1;

export interface InvocationRequestV1 { readonly schema: "InvocationRequestV1"; readonly clientRequestId: string; readonly address: ResourceAddressV1; readonly attachmentId: string; readonly catalogueRevision: number; readonly input: Readonly<Record<string, unknown>> }
/**
 * A bounded Conductor program. Its only authority is the three catalogue callbacks
 * it receives inside the confined interpreter; it never receives the owner's credentials or a
 * direct network, filesystem, process, clock or random source.
 */
export interface ConductorRunRequestV1 { readonly schema: "ConductorRunRequestV1"; readonly clientRequestId: string; readonly attachmentId: string; readonly code: string }
export interface ApprovalResumeV1 { readonly continuationKind: "approval"; readonly decision: OwnerDecisionV1; readonly decisionDigest: string }
export interface AuthorizationResumeV1 { readonly continuationKind: "authorization"; readonly completionReference: string; readonly completionDigest: string }
export type ContinuationCompletionV1 = ApprovalResumeV1 | AuthorizationResumeV1;
export interface ResumeRequestV1 { readonly schema: "ResumeRequestV1"; readonly authorityId?: AuthorityIdV1; readonly invocationId: string; readonly continuationId: string; readonly completion: ContinuationCompletionV1 }
export interface InvocationInspectRequestV1 { readonly schema: "InvocationInspectRequestV1"; readonly authorityId?: AuthorityIdV1; readonly invocationId?: string; readonly continuationId?: string }
export interface InvocationInlineOutputV1 { readonly kind: "inline_json"; readonly canonicalJson: string; readonly sha256: string; readonly mediaType: "application/json"; readonly size: number }
export interface InvocationArtifactOutputV1 { readonly kind: "artifact"; readonly authorityId?: AuthorityIdV1; readonly artifactId: string; readonly sha256: string; readonly mediaType: string; readonly size: number; readonly mcpApp?: boolean; readonly declaredArtifactIds?: readonly string[] }
export type InvocationOutputV1 = InvocationInlineOutputV1 | InvocationArtifactOutputV1;
export interface InvocationCompletedV1 { readonly schema: "InvocationResultV1"; readonly status: "completed"; readonly invocationId: string; readonly output: InvocationOutputV1 }
export type InvocationFailureReasonV1 = "invalid_request" | "stale_address" | "dispatch_failed" | "permission_denied" | "policy_changed" | "cancelled" | "unsupported_in_c0";
export interface InvocationFailedV1 { readonly schema: "InvocationResultV1"; readonly status: "failed"; readonly invocationId: string; readonly reason: InvocationFailureReasonV1; readonly message: string }
export interface InvocationEffectUnknownV1 { readonly schema: "InvocationResultV1"; readonly status: "effect_unknown"; readonly invocationId: string; readonly reconciliationId: string; readonly reason: "provider_timeout" | "connection_lost" | "process_crash" }
export type InvocationResultV1 = InvocationCompletedV1 | InvocationFailedV1 | InvocationEffectUnknownV1;
export interface InvocationContinuationV1 { readonly schema: "InvocationContinuationV1"; readonly status: "continuation"; readonly authorityId?: AuthorityIdV1; readonly invocationId: string; readonly continuationId: string; readonly continuationKind: "approval" | "authorization"; readonly decisionDigest: string; readonly prompt: string }
export type InvocationOutcomeV1 = InvocationResultV1 | InvocationContinuationV1;

export interface ProductDaemonDiagnosticsV1 {
  /** The running daemon's own clock; no client clock is used for this fact. */
  readonly startedAt: string;
  readonly processId: number;
  readonly version: string;
  readonly runtimeIdentity: RuntimeIdentityBindingV1;
  readonly database: { readonly status: "ready"; readonly schemaVersion: number; readonly path: string };
  readonly credentialStore: { readonly mode: "os-credential-store"; readonly status: "ready" | "unavailable" };
  readonly inventory: { readonly attachedAgents: number; readonly models: number; readonly connections: number; readonly healthyConnections: number };
  /** Error text is deliberately unavailable until a redacting error owner exists. */
  readonly lastMeaningfulError: { readonly status: "unavailable"; readonly reason: "not_recorded" };
  /** Stable only for this owned database identity; it carries no account or path text. */
  readonly supportId: string;
  readonly applicationUpdate: { readonly status: "unavailable"; readonly reason: "packaged_updater_not_available" };
  readonly lifecycle: { readonly stop: "available"; readonly start: "unavailable"; readonly restart: "unavailable"; readonly remove: "available" };
  readonly diagnosticsExport: { readonly status: "available"; readonly format: "application/json"; readonly redacted: true };
}
export type ProductDaemonV1 =
  | { readonly status: "healthy"; readonly mode: "empty" | "active"; readonly socketTransport: "unix-domain"; readonly diagnostics: ProductDaemonDiagnosticsV1 }
  | { readonly status: "degraded"; readonly mode: "degraded"; readonly socketTransport: "unix-domain"; readonly reason: "owner_unavailable" | "stale_projection" | "recovery"; readonly diagnostics: ProductDaemonDiagnosticsV1 };
/** Workbench reports only the certified Connect × Herdr compatibility boundary. */
export interface HerdrProvenanceV1 {
  readonly source: "herdr";
  /** Certified source revision for the vendor release selected by the live manifest. */
  readonly expectedRevision: "065ef9d6a531c49fb8bee7e818ef837065b21ee9";
  readonly update: "vendor_managed" | "direct_handoff" | "unavailable";
}
export interface WorkbenchUnavailableSnapshotV1 {
  readonly schema: "WorkbenchSnapshotV1";
  readonly status: "unavailable";
  readonly reason: "herdr_not_installed" | "herdr_incompatible" | "herdr_protocol_unsupported" | "herdr_update_available" | "herdr_integration_unavailable";
  readonly observedVersion?: string;
  readonly targetVersion?: string;
  readonly updateAvailable?: true;
  readonly provenance: HerdrProvenanceV1;
  readonly desktopOnly: true;
}
export interface WorkbenchUncheckedSnapshotV1 {
  readonly schema: "WorkbenchSnapshotV1";
  readonly status: "unchecked";
  readonly reason: "open_to_check";
  readonly provenance: HerdrProvenanceV1;
  readonly desktopOnly: true;
}
export interface WorkbenchReadySnapshotV1 {
  readonly schema: "WorkbenchSnapshotV1";
  readonly status: "ready";
  readonly desktopOnly: true;
  readonly compatibleAgentIds: readonly string[];
  readonly observedVersion?: string;
  readonly targetVersion?: string;
  readonly updateAvailable?: true;
  readonly provenance: HerdrProvenanceV1;
}
export type WorkbenchSnapshotV1 = WorkbenchUnavailableSnapshotV1 | WorkbenchUncheckedSnapshotV1 | WorkbenchReadySnapshotV1;
export type WorkbenchUpdatePlanV1 = {
  readonly schema: "WorkbenchUpdatePlanV1";
  readonly status: "ready";
  readonly operation: "install" | "update" | "repair";
  readonly planId: string;
  readonly planDigest: string;
  readonly expiresAt: string;
  readonly targetPath: string;
  readonly observedPath?: string;
  readonly observedVersion?: string;
  readonly observedDigest?: string;
  readonly targetVersion: string;
  readonly targetDigest: string;
  readonly targetUrl: string;
  readonly strategy: "direct_install" | "direct_handoff" | "homebrew" | "integration_repair";
  readonly provenance: HerdrProvenanceV1;
  readonly integration?: { readonly agentId: "opencode"; readonly attachmentGeneration: number; readonly configPathDigest: string };
  readonly command?: readonly string[];
} | { readonly schema: "WorkbenchUpdatePlanV1"; readonly status: "unavailable"; readonly reason: string };
export type WorkbenchUpdateResultV1 =
  | { readonly schema: "WorkbenchUpdateResultV1"; readonly status: "settled"; readonly version: string; readonly digest: string }
  | { readonly schema: "WorkbenchUpdateResultV1"; readonly status: "pending" | "failed"; readonly reason: string };
/** Provider-safe Channel binding and delivery state. Message bodies and transport credentials never enter this contract. */
export interface ChannelDeliverySummaryV1 {
  readonly deliveryId: string;
  readonly provider: "imessage" | "telegram" | "whatsapp_business";
  readonly connectionId: string;
  readonly connectionGeneration: number;
  readonly accountId: string;
  readonly conversationId: string;
  readonly senderId: string;
  readonly agentId: string;
  readonly attachmentGeneration: number;
  readonly toolkitId: string;
  readonly status: "ready" | "degraded";
  /**
   * A failed send is safe to replay. An uncertain send is retained for a
   * provider receipt or an explicit owner decision, never blindly replayed.
   */
  readonly recoveryState: "idle" | "provider_unavailable" | "inbound_invocation_uncertain" | "inbound_invocation_failed" | "outbound_delivery_uncertain" | "outbound_delivery_failed";
  /** Routing limits and scheduling are explicit and belong to this binding. */
  readonly routing: Readonly<{
    readonly senderConversationPairing: "supported";
    readonly allFanout: Readonly<{ readonly status: "supported"; readonly limit: number }>;
    readonly quietHours: Readonly<{ readonly status: "disabled" } | { readonly status: "enabled"; readonly start: string; readonly end: string; readonly timeZone: string }>;
    readonly rateLimit: "20_per_minute";
  }>;
}
export interface EmptyChannelDeliverySnapshotV1 { readonly schema: "ChannelDeliverySnapshotV1"; readonly status: "empty"; readonly deliveries: readonly [] }
export interface AvailableChannelDeliverySnapshotV1 { readonly schema: "ChannelDeliverySnapshotV1"; readonly status: "ready" | "degraded"; readonly deliveries: readonly ChannelDeliverySummaryV1[] }
export type ChannelDeliverySnapshotV1 = EmptyChannelDeliverySnapshotV1 | AvailableChannelDeliverySnapshotV1;
export type EnclavisAccountStateV1 = "signed_out" | "authorizing" | "ready" | "reauth_required" | "unavailable";
/** Opaque, bounded stream progress that can be compared across account snapshots without exposing stream identities or payloads. */
export interface EnclavisRemoteChannelStreamEvidenceV1 { readonly replayCycles: number; readonly replayedFrames: number; readonly deliveredSequenceTotal: number; readonly deliveredEvents: number; readonly deliveredTerminals: number; readonly contiguousFrames: number; readonly observedSequenceGaps: number; readonly digestChain: string }
/** Bounded work counters for proving that ordinary requests continue during a remote stream. */
export interface EnclavisRemoteChannelQueueEvidenceV1 { readonly ordinaryDepth: number; readonly priorityDepth: number; readonly inflight: number; readonly ordinaryHighWaterMark: number; readonly priorityHighWaterMark: number; readonly inflightHighWaterMark: number; readonly completedRequests: number }
/** Per-daemon transport evidence. poolId is random, opaque, and does not identify an account, attachment, or stream. */
export interface EnclavisRemoteChannelEvidenceV1 { readonly poolId: string; readonly state: string; readonly socketGeneration: number; readonly registrations: number; readonly reconnects: number; readonly registrationReplayCycles: number; readonly acknowledgedRegistrations: number; readonly refusal?: { readonly code: string; readonly registrations: number; readonly attachmentIds: readonly string[] }; readonly queue: EnclavisRemoteChannelQueueEvidenceV1; readonly stream: EnclavisRemoteChannelStreamEvidenceV1; readonly roundTripMs?: number }
export type EnclavisAccountFactProvenanceV1 = "canonical_account_grant" | "canonical_account_response";
export type EnclavisAccountFactV1<Value> =
  | { readonly status: "available"; readonly value: Value; readonly provenance: EnclavisAccountFactProvenanceV1 }
  | { readonly status: "unavailable"; readonly reason: "not_stored" | "not_verified" | "malformed"; readonly provenance: EnclavisAccountFactProvenanceV1 };
/** Profile facts are deliberately typed as unavailable when the native grant does not carry them. */
export interface EnclavisAccountProfileV1 {
  readonly displayName: EnclavisAccountFactV1<string>;
  readonly email: EnclavisAccountFactV1<string>;
  readonly avatarUrl: EnclavisAccountFactV1<string>;
  readonly workspaceIds: EnclavisAccountFactV1<readonly string[]>;
}
/** Exact, secret-safe resources currently owned by the Enclavis connection projection. */
export interface EnclavisHostedModelImpactV1 { readonly connectionId: string; readonly label: string; readonly modelKey?: string; readonly enabled: boolean; readonly generation: number }
export interface EnclavisHostedToolImpactV1 { readonly connectionId: string; readonly label: string; readonly protocol: ToolProtocolV1; readonly enabled: boolean; readonly generation: number }
export interface EnclavisHostedConnectionImpactV1 { readonly connectionId: string; readonly label: string }
export interface EnclavisHostedImpactV1 {
  readonly connectionIds: readonly string[];
  readonly connections: readonly EnclavisHostedConnectionImpactV1[];
  readonly models: readonly EnclavisHostedModelImpactV1[];
  readonly toolSources: readonly EnclavisHostedToolImpactV1[];
}
export interface EnclavisAccountSnapshotV1 { readonly schema: "EnclavisAccountSnapshotV1"; readonly state: EnclavisAccountStateV1; readonly deployment?: string; readonly signInOrigin?: string; readonly principal?: string; readonly displayName?: string; readonly profile?: EnclavisAccountProfileV1; readonly hostedImpact?: EnclavisHostedImpactV1; readonly sessionGeneration: number; readonly accessTokenRefreshes: number; readonly channel?: EnclavisRemoteChannelEvidenceV1; readonly roomWake?: EnclavisRoomWakeSnapshotV1; readonly reason?: string }
export interface EnclavisRoomWakeV1 { readonly requestedBy: string; readonly status: "claiming" | "running" | "completed" | "failed" | "refused" | "cancelled"; readonly startedAt: string; readonly endedAt?: string; readonly message?: string }
/** What a woken agent may do while it works: read only, edit files, edit and run commands in its own copy, or full access. */
export type EnclavisRoomWakeWorkV1 = "read" | "edit" | "run" | "full";
/** What happens to its change when it finishes: wait for the owner, add a branch, or merge into the checked out branch. */
export type EnclavisRoomWakeFinishV1 = "ask" | "branch" | "merge";
export interface EnclavisRoomWakeLevelsV1 { readonly work: EnclavisRoomWakeWorkV1; readonly finish: EnclavisRoomWakeFinishV1 }
/** A rule for one teammate, keyed by the Account id the room sent with the request. */
export interface EnclavisRoomWakeRuleV1 extends EnclavisRoomWakeLevelsV1 { readonly accountId: string; readonly name: string }
export interface EnclavisRoomWakeAgentV1 { readonly agentKey: string; readonly displayName: string; readonly enabled: boolean; readonly online: boolean; readonly running: boolean; readonly folder: string; readonly allowProposals: boolean; readonly works: readonly EnclavisRoomWakeWorkV1[]; readonly teammates: EnclavisRoomWakeLevelsV1; readonly own: EnclavisRoomWakeLevelsV1; readonly rules: readonly EnclavisRoomWakeRuleV1[]; readonly lastWake?: EnclavisRoomWakeV1 }
/** One change Connect landed without a click: who asked, the agent, the Project, the levels and what happened. */
export interface EnclavisRoomWakeLandingV1 { readonly landingId: string; readonly wakeId: string; readonly agentKey: string; readonly projectId: string; readonly projectName: string; readonly requestedBy: string; readonly accountId?: string; readonly own: boolean; readonly work: EnclavisRoomWakeWorkV1; readonly finish: EnclavisRoomWakeFinishV1; readonly result: "branch" | "merged"; readonly branch: string; readonly into?: string; readonly mergeCommit?: string; readonly resultCommit: string; readonly fellBack?: string; readonly at: string; readonly undone?: "deleted" | "reverted" }
export interface EnclavisRoomWakeSnapshotV1 { readonly deviceName?: string; readonly agents: readonly EnclavisRoomWakeAgentV1[]; readonly teammates: readonly { readonly accountId: string; readonly name: string }[]; readonly landings: readonly EnclavisRoomWakeLandingV1[]; readonly links: readonly { readonly projectId: string; readonly name: string; readonly folder: string }[]; readonly projects: readonly { readonly projectId: string; readonly name: string }[]; readonly proposals: readonly { readonly proposalId: string; readonly agentKey: string; readonly projectId: string; readonly projectName: string; readonly requestedBy: string; readonly branch: string; readonly startCommit: string; readonly resultCommit: string; readonly files: readonly string[]; readonly diff: string; readonly createdAt: string; readonly wakeId?: string; readonly request?: string; readonly own?: boolean }[] }
export interface EnclavisSignInChallengeV1 { readonly schema: "EnclavisSignInChallengeV1"; readonly authorizationUrl: string; readonly expiresAt: string }
export type UsageFactProvenanceV1 = "provider_reported" | "measured" | "estimate" | "unavailable";
export interface UsageAmountV1 { readonly value?: number; readonly provenance: UsageFactProvenanceV1 }
/** A redacted physical model attempt. Input, request and provider correlation ids stay in the invocation ledger. */
export interface UsageCallV1 {
  readonly invocationId: string;
  readonly attempt: number;
  readonly occurredAt: string;
  readonly agent: { readonly attachmentId: string; readonly label: string };
  readonly model: { readonly routeId?: string; readonly routeGeneration?: number; readonly upstreamModelId: string };
  readonly connection: { readonly connectionId: string; readonly generation: number; readonly label: string };
  readonly lifecycle: "in_flight" | "succeeded" | "failed" | "effect_unknown";
  readonly terminalClass?: "success" | "provider_refusal" | "provider_failure" | "local_failure" | "partial_stream" | "effect_unknown";
  readonly tokens: { readonly input: UsageAmountV1; readonly output: UsageAmountV1; readonly total: UsageAmountV1; readonly cacheRead: UsageAmountV1; readonly cacheWrite: UsageAmountV1 };
  readonly costUsd: UsageAmountV1;
  readonly latencyMs: UsageAmountV1;
  readonly timeToFirstTokenMs: UsageAmountV1;
}
export interface UsageBreakdownV1 { readonly key: string; readonly label: string; readonly calls: number; readonly succeeded: number; readonly failed: number; readonly effectUnknown: number; readonly inputTokens: UsageAmountV1; readonly outputTokens: UsageAmountV1; readonly totalTokens: UsageAmountV1; readonly costUsd: UsageAmountV1 }
export interface UsageWindowV1 { readonly from: string; readonly to: string; readonly calls: readonly UsageCallV1[]; readonly totals: UsageBreakdownV1; readonly byAgent: readonly UsageBreakdownV1[]; readonly byModel: readonly UsageBreakdownV1[]; readonly byConnection: readonly UsageBreakdownV1[] }
export interface UsageRangeQueryV1 { readonly from: string; readonly to: string }
export interface UsageRangeV1 { readonly schema: "UsageRangeV1"; readonly window: UsageWindowV1 }
export interface UsageSnapshotV1 { readonly schema: "UsageSnapshotV1"; readonly status: "ready" | "empty" | "degraded"; readonly availableFrom?: string; readonly windows: { readonly today: UsageWindowV1; readonly days7: UsageWindowV1; readonly days30: UsageWindowV1 }; readonly providerLimits: readonly { readonly provider: string; readonly remaining: UsageAmountV1; readonly resetAt: UsageAmountV1 }[]; readonly toolCalls: readonly import("./tool-call-types.js").ToolCallLogEntryV1[]; readonly degradation?: "malformed_invocation_ledger" }
export interface ProductProjectionV1 { readonly schema: "ProductProjectionV1"; readonly daemon: ProductDaemonV1; readonly connections: ConnectionSnapshotV1; readonly enclavisConnections: ConnectionSnapshotV1; readonly enclavisAccount: EnclavisAccountSnapshotV1; readonly catalogue: CatalogueSnapshotV1; readonly agentAccess: AgentSnapshotV1; readonly packages: PackageSnapshotV1; readonly workbench: WorkbenchSnapshotV1; readonly toolkits: ToolkitSnapshotV1; readonly channels: ChannelDeliverySnapshotV1; readonly usage: UsageSnapshotV1 }
export interface PendingInvocationApprovalV1 { readonly schema: "PendingInvocationApprovalV1"; readonly authorityId?: AuthorityIdV1; readonly invocationId: string; readonly continuationId: string; readonly decisionDigest: string; readonly prompt: string }
export interface InvocationInspectionV1 { readonly schema: "InvocationInspectionV1"; readonly status: "ready"; readonly continuations: readonly PendingInvocationApprovalV1[] }
export interface InvocationContinuationUnsupportedV1 { readonly schema: "InvocationContinuationResultV1"; readonly status: "unsupported"; readonly operation: "cancel" | "retry"; readonly reason: "owner_not_supported" }
export interface RuntimeIdentityV1 { readonly schema_version: "enclavis-runtime-identity.v1"; readonly repo_path: string; readonly commit: string; readonly launch_config_digest: string; readonly public_entrypoints_digest: string; readonly executable_digest: string; readonly process_identity: { readonly kind: "pid"; readonly value: string } }
export type RuntimeIdentityBindingV1 = { readonly status: "verified"; readonly identity: RuntimeIdentityV1 } | { readonly status: "unavailable"; readonly reason: "unconfigured"; readonly version?: string } | { readonly status: "unavailable"; readonly reason: "binding_changed" }
export interface ControlStatusV1 { readonly schema: "ControlStatusV1"; readonly product: ProductProjectionV1; readonly database: { readonly owner: "connectd"; readonly schemaVersion: number }; readonly credentialStore: { readonly mode: "os-credential-store"; readonly available: boolean; readonly secretMaterialRead: false }; readonly browser: { readonly origin: string; readonly transport: "authenticated-same-origin" }; readonly runtimeIdentity: RuntimeIdentityBindingV1; readonly agent: { readonly modelOrigin: string; readonly transport: "loopback-grant" }; readonly pendingApprovals: readonly PendingInvocationApprovalV1[] }

export interface BrowserOpenReceiptV1 {
  readonly schema: "BrowserOpenReceiptV1";
  readonly status: "pass";
  readonly mechanism: "macos-open-command";
  readonly open_exit_status: 0;
  readonly target_origin: string;
  readonly target_fragment: "#ticket=<redacted>";
  readonly ticket_sha256: string;
  readonly issued_at: string;
  readonly open_returned_at: string;
  readonly redeemed_at: string;
  readonly session_issued: true;
  readonly raw_capability_persisted: false;
}

export type ParityOutcomeStatusV1 = "equivalent_proven" | "equivalent_unproven" | "partial" | "genuine_gap" | "deliberate_non_goal";
export interface ParityOutcomeSourceLeafV1 { readonly source: string; readonly locators: readonly string[]; readonly source_digest: string }
export interface ParityOutcomeV1 {
  readonly outcome_id: string;
  readonly user_outcome: string;
  readonly source_leaves: readonly ParityOutcomeSourceLeafV1[];
  readonly status: ParityOutcomeStatusV1;
  readonly connect_owner: ConnectOwnerV1;
  readonly implementation_package: string;
  readonly delivery_phase: DeliveryTaskV1 | "post-beta-unsupported";
  readonly same_cutover_deletions: readonly string[];
  readonly live_assertion: string;
  readonly evidence_refs: readonly string[];
}
export interface ParityOutcomeLedgerV1 {
  readonly schema: "ParityOutcomeLedgerV1";
  readonly connect_commit: string;
  readonly sources: readonly { readonly repository: string; readonly commit: string; readonly license_digest: string }[];
  readonly outcomes: readonly ParityOutcomeV1[];
  readonly ledger_digest: string;
}
