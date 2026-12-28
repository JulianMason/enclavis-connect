import type { PackageRecoveryChoiceV1, PackageSnapshotV1 } from "./package-types.js";
import type { EnclavisAccountSnapshotV1 } from "./enclavis-account-types.js";
import type { WorkbenchSnapshotV1 } from "./workbench-types.js";
import type { ConnectionModelDetailV1 } from "./model-detail-types.js";
import type { UsageSnapshotV1 } from "./usage-types.js";
import type { AgentSnapshotV1 } from "./agent-types.js";
import type { RunFixV1 } from "./operation-label.js";

export * from "./package-types.js";
export type * from "./tool-call-types.js";
export type * from "./workbench-types.js";
export type * from "./enclavis-account-types.js";
export type * from "./model-detail-types.js";
export type * from "./agent-types.js";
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
  | { readonly kind: "oauth"; readonly provider: string; readonly authorizationEndpoint: string; readonly tokenEndpoint: string; readonly clientId: string; /** Optional provider client material. It crosses this input boundary only and is stored in Keychain with the grant. */ readonly clientSecret?: string; readonly scopes: readonly string[]; readonly authorizationParameters?: OAuthAuthorizationParametersV1; /** The provider's RFC 7009 revocation endpoint. When it is set, removing the connection ends the grant at the provider too. */ readonly revocationEndpoint?: string; /** An optional, owner-reviewed API origin when a pinned spec is hosted elsewhere. */ readonly deliveryAudience?: string; readonly subscriptionProfile?: OAuthSubscriptionProfile; /** RFC 8628 device sign in: authorizationEndpoint is then the device authorization address. */ readonly grant?: "device_code" }
  /** A machine to machine sign in (OAuth 2.0 client_credentials). The secret is stored in Keychain with each token Connect fetches. */
  | { readonly kind: "client_credentials"; readonly tokenEndpoint: string; readonly clientId: string; readonly clientSecret: string; readonly scopes: readonly string[]; readonly audience?: string; /** How the client proves itself: an HTTP Basic header (the default), form body fields, or, for a Google service account, an assertion signed with its private key (RFC 7523): the client ID is then its email and the secret its PKCS #8 key in base64. */ readonly clientAuthentication?: "basic" | "body" | "jwt_bearer"; readonly deliveryAudience?: string }
  | { readonly kind: "none" }
  /** A plan sign in a harness on this Mac holds, named by the source the connection snapshot found. Connect keeps where it is, never the token. */
  | { readonly kind: "harness_sign_in"; readonly source: string }
  /** A tool source added by address: Connect asks the address whether it needs a sign in and, when it does, finds how from the provider's metadata. */
  | { readonly kind: "detect"; /** An app the owner registered with a provider that lets no app register itself. The secret crosses this input boundary only and is kept in the OS credential store. */ readonly clientId?: string; readonly clientSecret?: string };

/** The source kinds Connect can speak. Only `mcp` answers before C2. */
export type ToolProtocolV1 = "mcp" | "openapi" | "graphql" | "discovery" | "website" | "custom" | "executable";

/** What a plan, a result or a rendered surface may carry: the kind, never the material. */
export type ConnectionCredentialRefV1 = { readonly kind: "api_key" | "agentcard_user_token" | "none" } | { readonly kind: "oauth"; readonly provider: string; readonly deliveryAudience?: string; readonly subscriptionProfile: OAuthSubscriptionProfile };

/** A changed machine to machine sign in. With no secret, Connect keeps the saved one. */
export type EditedClientCredentialsV1 = Omit<Extract<ConnectionCredentialInputV1, { readonly kind: "client_credentials" }>, "clientSecret"> & { readonly clientSecret?: string };
/** A machine to machine sign in as saved, without its secret. */
export type SavedClientCredentialsV1 = { readonly tokenEndpoint: string; readonly clientId: string; readonly scopes: readonly string[]; readonly audience?: string; readonly clientAuthentication: "basic" | "body" | "jwt_bearer" };

/**
 * The owner's rules for each call one model connection sends upstream.
 * `headers` adds request headers by name; a header Connect or the credential sets always wins, and
 * a value of null in an edit keeps the value already saved. `payload` changes body fields for models
 * whose upstream name matches one of `models` ("*" matches any run of characters): `default` sets a
 * field only when the body lacks it, `override` always sets it, `filter` removes it. Field names are
 * dotted paths from the top of the JSON body.
 * `errors` reads an answer with one of `statuses` (any 2xx or 4xx when unnamed) whose body holds
 * `match`, case aside, as a failure: "retry" holds the model and tries the route's next target,
 * "quota" holds the whole connection as out of quota. `quotaFallbackModel` names a model on this
 * connection that stands in for a route target whose model is held, and holds models one at a time.
 * `concurrency` lets at most `limit` calls out at once; the rest wait their turn in arrival order
 * for up to `waitSeconds`, then try the route's next target.
 */
export interface ModelConnectionRulesV1 {
  readonly headers?: Readonly<Record<string, string | null>>;
  readonly payload?: readonly { readonly models: readonly string[]; readonly default?: Readonly<Record<string, unknown>>; readonly override?: Readonly<Record<string, unknown>>; readonly filter?: readonly string[] }[];
  readonly errors?: readonly { readonly statuses?: readonly number[]; readonly match: string; readonly treatAs: "retry" | "quota" }[];
  readonly quotaFallbackModel?: string;
  readonly concurrency?: { readonly limit: number; readonly waitSeconds: number };
}

/** A connection's rules as a screen or plan sees them: header names, never their values. */
export type ModelConnectionRulesViewV1 = Omit<ModelConnectionRulesV1, "headers"> & { readonly headerNames?: readonly string[] };

export type ConnectionCommandV1 = (
  | { readonly kind: "add_model"; readonly provider: string; readonly endpoint: string; readonly label?: string; readonly modelKey?: string; readonly wireProfile?: ModelWireProfile; readonly credential: ConnectionCredentialInputV1 }
  | { readonly kind: "configure_model_route"; readonly routeId?: string; readonly label: string; readonly modelId: string; readonly targets: readonly ModelRouteTargetV1[]; readonly policy: ModelRoutePolicyV1 }
  | { readonly kind: "add_tool_source"; readonly protocol: ToolProtocolV1; readonly source: string; readonly label?: string; readonly credential: ConnectionCredentialInputV1 }
  /** AgentCard is a user-scoped financial provider and is never admitted as a generic MCP source. */
  | { readonly kind: "add_agentcard"; readonly label?: string; readonly credential: Extract<ConnectionCredentialInputV1, { readonly kind: "agentcard_user_token" }> }
  | { readonly kind: "select_model"; readonly connectionId: string; readonly modelKey: string }
  /** A sign in through an app the owner registered may name a new one. With only the same client ID, Connect keeps the saved secret. */
  | { readonly kind: "reauthorize"; readonly connectionId: string; readonly clientId?: string; readonly clientSecret?: string }
  /**
   * Changes a connection's address or API key in place, so its history, tools and rules stay.
   * `proxy` changes on its own, for a model connection: an http, https, socks5 or socks5h proxy address with no sign in details,
   * "direct" to skip the owner's proxy, or null to follow the owner's proxy again.
   * `server` changes on its own, for an OpenAPI source: one of the servers its description names, or null for each operation's first.
   * `rules` changes on its own, for a model connection: the whole rule set, or null to clear it.
   */
  | { readonly kind: "edit_connection"; readonly connectionId: string; readonly address?: string; readonly credential?: { readonly kind: "api_key"; readonly value: string } | EditedClientCredentialsV1; readonly proxy?: string | null; readonly server?: string | null; readonly rules?: ModelConnectionRulesV1 | null }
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
  | { readonly kind: "edit_connection"; readonly connectionId: string; readonly address?: string; readonly credential?: { readonly kind: "api_key" | "client_credentials" }; readonly proxy?: string | null; readonly server?: string | null; readonly rules?: ModelConnectionRulesViewV1 | null }
  | { readonly kind: "reauthorize"; readonly connectionId: string; readonly authorityId?: AuthorityIdV1 }
  | Exclude<ConnectionCommandV1, { readonly kind: "add_model" } | { readonly kind: "add_tool_source" } | { readonly kind: "configure_model_route" } | { readonly kind: "edit_connection" } | { readonly kind: "reauthorize" }>;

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
export interface SearchQueryV1 {
  readonly text?: string;
  readonly resourceKind?: ResourceKindV1;
  /** Exact connection label; pass the label verbatim when a user names a source. */
  readonly sourceLabel?: string;
  readonly cursor?: string;
  /** Items per page, 1 to 50; 50 when left out. */
  readonly limit?: number;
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
export type ConnectionCredentialMethodV1 = "api_key" | "oauth" | "client_credentials" | "agentcard_user_token" | "none";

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
  /** Present only when the last check of this connection failed: the provider did not answer or refused its key or sign in. */
  readonly lastCheckFailed?: "no_answer" | "credential_rejected";
  readonly modelCount: number;
  readonly models: readonly ConnectionModelDetailV1[];
  readonly subscriptionProfile?: OAuthSubscriptionProfile;
  readonly addedAt?: string;
  /** The proxy this connection uses instead of the owner's, or "direct". Absent when it follows the owner's. */
  readonly proxy?: string;
  /** The owner's rules for this connection's calls. Absent when it has none. */
  readonly rules?: ModelConnectionRulesViewV1;
  /** The harness whose sign in this connection uses, and what is wrong with that sign in now. */
  readonly borrowedFrom?: { readonly harness: string; readonly problem?: HarnessSignInProblemV1 };
}

/** Why a borrowed sign in does not work now: it ran out, the harness signed out, macOS would not let Connect read it, or Connect no longer offers it. */
export type HarnessSignInProblemV1 = "expired" | "signed_out" | "keychain_denied" | "not_offered";
/** A plan sign in a harness on this Mac holds that no connection uses yet. Never the token. */
export interface HarnessSignInV1 {
  readonly source: string;
  readonly harness: string;
  readonly provider: string;
  /** The plan's product name, such as "ChatGPT". */
  readonly plan: string;
  /** The plan tier the harness recorded, such as "plus", when it recorded one. */
  readonly planLabel?: string;
  readonly profile: OAuthSubscriptionProfile;
  readonly endpoint: string;
  /** False when the provider policy offers it only after its warning. */
  readonly ticked: boolean;
  /** The provider policy's warning sentence, when it has one. */
  readonly warning?: string;
  /** Kept in the macOS Keychain, so macOS may ask once when Connect first reads it. */
  readonly keychain: boolean;
  /** Kept in a file that has run out, so Connect refuses to add it until the harness signs in again. */
  readonly expired?: true;
}

export interface ToolSourceDetailProjectionV1 {
  readonly source: string;
  readonly credentialMethod: ConnectionCredentialMethodV1;
  /** Each sign in field and whether programs see it (plain) or only a stand in (sealed). */
  readonly credentialFields?: readonly { readonly name: string; readonly exposure: "plain" | "sealed" }[];
  readonly lifecycleState: ConnectionLifecycleStateV1;
  readonly health: ConnectionHealthV1;
  readonly revision: number;
  readonly identity: ConnectionIdentityProjectionV1;
  /** Present only when the last check of this connection failed: the server did not answer or refused its key or sign in. */
  readonly lastCheckFailed?: "no_answer" | "credential_rejected";
  /** Present only when the newest renewal of this sign in failed; the token still in hand stays in use until it runs out. */
  readonly renewalFailed?: true;
  /** Present for a machine to machine sign in whose saved details Connect could read. */
  readonly clientCredentials?: SavedClientCredentialsV1;
  /** Present for a sign in through an app the owner registered: its client ID, never its secret. */
  readonly ownClient?: { readonly clientId: string };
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

/** A harness signed in on its own, with the models it offers. The sign in stays with the harness, so only that harness's agents use these models. */
export interface HarnessModelsV1 { readonly agentId: string; readonly harness: string; readonly provider: string; readonly models: readonly string[] }
export interface EmptyConnectionSnapshotV1 {
  readonly schema: "ConnectionSnapshotV1";
  readonly authorityId: AuthorityIdV1;
  readonly status: "empty";
  readonly models: readonly [];
  readonly toolSources: readonly [];
  readonly generation: 0;
  readonly pendingAuthorizations?: readonly PendingConnectionAuthorizationV1[];
  readonly harnessSignIns?: readonly HarnessSignInV1[];
  readonly harnessModels?: readonly HarnessModelsV1[];
  readonly computer?: ConnectionComputerV1;
}
export interface AvailableConnectionSnapshotV1 {
  readonly schema: "ConnectionSnapshotV1";
  readonly authorityId: AuthorityIdV1;
  readonly status: "ready";
  readonly models: readonly ConnectionModelSummaryV1[];
  readonly toolSources: readonly ToolSourceSummaryV1[];
  readonly generation: number;
  readonly pendingAuthorizations?: readonly PendingConnectionAuthorizationV1[];
  readonly harnessSignIns?: readonly HarnessSignInV1[];
  readonly harnessModels?: readonly HarnessModelsV1[];
  readonly computer?: ConnectionComputerV1;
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
  readonly harnessSignIns?: readonly HarnessSignInV1[];
  readonly harnessModels?: readonly HarnessModelsV1[];
  readonly computer?: ConnectionComputerV1;
}
/** The computer this Connect runs on, by the name its owner gave it, and its runner: installing while Connect sets it up. */
export interface ConnectionComputerV1 { readonly name: string; readonly runner?: "ready" | "not_ready" | "missing" | "installing" }
export type ConnectionSnapshotV1 = EmptyConnectionSnapshotV1 | AvailableConnectionSnapshotV1 | DegradedConnectionSnapshotV1;

export interface PendingConnectionAuthorizationV1 { readonly schema: "PendingConnectionAuthorizationV1"; readonly connectionId: string; readonly provider: string; readonly label: string; readonly planId: string; readonly planDigest: string; readonly state: "authorization_pending" | "authorized"; }

export interface ResourceSummaryV1 {
  readonly address: ResourceAddressV1;
  readonly label: string;
  /** The user-facing connection label that offers a tool. */
  readonly sourceLabel?: string;
  /** What the person told agents about that connection. */
  readonly sourceDescription?: string;
  readonly description: string;
  /** A tool's short path, such as "scratch_notes.create_note"; invoke and describe take it in place of the address. */
  readonly path?: string;
  /** Set only on the page Enclavis chat gets: whether the tool only reads or makes a change. No mark means read. */
  readonly effect?: "read" | "change";
  /** Set only on the Enclavis model the Account saved as its default. No mark means not the default. */
  readonly default?: true;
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
  readonly degradation: "authority_unavailable" | "source_unavailable" | "stale_projection" | "partial_catalogue";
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
  readonly degradation: "authority_unavailable" | "source_unavailable" | "stale_projection" | "partial_catalogue";
}
export type CatalogueSnapshotV1 = EmptyCatalogueSnapshotV1 | AvailableCatalogueSnapshotV1 | DegradedCatalogueSnapshotV1;

export interface PlanChangeSummaryV1 { readonly redactedChanges: readonly string[] }
export type PlanRejectReasonV1 = "unsupported_in_c0" | "invalid_command" | "conflict" | "already_connected" | "not_authorized" | "source_changed" | "model_selection_required" | "model_not_configured" | "tools_not_configured" | "tools_not_eligible" | "leftover_connect_lines" | "agent_version_unproved" | "agent_settings_too_large" | "agent_settings_conflict" | "platform_not_supported" | "sign_in_unavailable";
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
/** How the owner registers their own app with a provider that lets no app register itself. `createAddress` opens a ready made app, when the provider offers one. */
export interface OAuthClientSetupV1 { readonly guide: "slack" | "google" | "other"; readonly host: string; readonly callback: string; readonly createAddress?: string }
export interface RejectedConnectionPlanV1 { readonly schema: "ConnectionPlanV1"; readonly planId: string; readonly status: "rejected"; readonly reason: PlanRejectReasonV1; /** What was found and what to do, in words the owner can act on. */ readonly cause?: string; readonly fix?: string; readonly clientSetup?: OAuthClientSetupV1 }
export interface ExpiredConnectionPlanV1 { readonly schema: "ConnectionPlanV1"; readonly planId: string; readonly status: "expired"; readonly reason: PlanExpiredReasonV1; readonly expiredAt: string }
export type ConnectionPlanV1 = ReadyConnectionPlanV1 | RejectedConnectionPlanV1 | ExpiredConnectionPlanV1;

export type ResultRejectReasonV1 = "invalid_confirmation" | "owner_denied" | "plan_expired" | "generation_conflict" | "verification_failed" | "source_refused" | "credential_rejected" | "apply_failed" | "unsupported_in_c0";
export interface AppliedConnectionResultV1 { readonly schema: "ConnectionResultV1"; readonly status: "applied"; readonly planId: string; readonly planDigest: string; readonly currentGeneration: number; readonly currentStateDigest: string }
/** The owner confirmed a connection change; a system browser must now finish its OAuth challenge. */
export interface AuthorizationPendingConnectionResultV1 { readonly schema: "ConnectionResultV1"; readonly status: "authorization_pending"; readonly planId: string; readonly planDigest: string; readonly operationId: string; readonly authorizationUrl: string; readonly expiresAt: string; /** The short code the sign in page asks for, when the page does not already carry it. */ readonly userCode?: string }
export interface RejectedConnectionResultV1 { readonly schema: "ConnectionResultV1"; readonly status: "rejected"; readonly planId: string; readonly reason: ResultRejectReasonV1; /** What was found, in words the owner can act on. */ readonly detail?: string }
export type ConnectionResultV1 = AppliedConnectionResultV1 | AuthorizationPendingConnectionResultV1 | RejectedConnectionResultV1;

/** What one check of a connection's upstream found. not_checked means Connect had nothing to ask with, or the connection is off, and asked nobody. */
export type ConnectionCheckOutcomeV1 = "answered" | "no_answer" | "credential_rejected" | "not_checked";
/** Why a recheck asked nobody. */
export type ConnectionNotCheckedReasonV1 = "keychain_locked" | "keychain_missing" | "keychain_unchecked" | "credential_unreadable" | "connection_off";
/** The answer to an owner's recheck. lastChecked is when Connect last asked this connection's upstream, absent when it never has. A not_checked answer names why, with words the owner can act on, and changes neither lastChecked nor the connection. */
export interface ConnectionRecheckV1 { readonly schema: "ConnectionRecheckV1"; readonly connectionId: string; readonly outcome: ConnectionCheckOutcomeV1; readonly lastChecked?: string; readonly reason?: ConnectionNotCheckedReasonV1; readonly cause?: string; readonly fix?: string }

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
/** The press_ reasons answer only a call that carried the owner's press from Enclavis, which the press did not let run. */
export type InvocationFailureReasonV1 = "invalid_request" | "stale_address" | "dispatch_failed" | "permission_denied" | "policy_changed" | "cancelled" | "unsupported_in_c0" | "press_invalid" | "press_expired" | "press_mismatch" | "press_replayed";
export interface InvocationFailedV1 { readonly schema: "InvocationResultV1"; readonly status: "failed"; readonly invocationId: string; readonly reason: InvocationFailureReasonV1; readonly message: string }
export interface InvocationEffectUnknownV1 { readonly schema: "InvocationResultV1"; readonly status: "effect_unknown"; readonly invocationId: string; readonly reconciliationId: string; readonly reason: "provider_timeout" | "connection_lost" | "process_crash" }
export type InvocationResultV1 = InvocationCompletedV1 | InvocationFailedV1 | InvocationEffectUnknownV1;
export interface InvocationContinuationV1 { readonly schema: "InvocationContinuationV1"; readonly status: "continuation"; readonly authorityId?: AuthorityIdV1; readonly invocationId: string; readonly continuationId: string; readonly continuationKind: "approval" | "authorization"; readonly decisionDigest: string; readonly prompt: string }
export type InvocationOutcomeV1 = InvocationResultV1 | InvocationContinuationV1;

/** Why the credential store cannot be used: the default keychain's state, then the last real read or write. */
export type CredentialStoreReasonV1 = "keychain_missing" | "keychain_locked" | "keychain_unchecked" | "store_refused";

export interface ProductDaemonDiagnosticsV1 {
  /** The running daemon's own clock; no client clock is used for this fact. */
  readonly startedAt: string;
  readonly processId: number;
  readonly version: string;
  readonly runtimeIdentity: RuntimeIdentityBindingV1;
  readonly database: { readonly status: "ready"; readonly schemaVersion: number; readonly path: string };
  readonly credentialStore: { readonly mode: "os-credential-store"; readonly status: "ready" | "unavailable"; readonly reason?: CredentialStoreReasonV1 };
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
export interface ProductProjectionV1 { readonly schema: "ProductProjectionV1"; readonly daemon: ProductDaemonV1; readonly connections: ConnectionSnapshotV1; readonly enclavisConnections: ConnectionSnapshotV1; readonly enclavisAccount: EnclavisAccountSnapshotV1; readonly catalogue: CatalogueSnapshotV1; readonly agentAccess: AgentSnapshotV1; readonly packages: PackageSnapshotV1; readonly workbench: WorkbenchSnapshotV1; readonly toolkits: ToolkitSnapshotV1; readonly channels: ChannelDeliverySnapshotV1; readonly usage: UsageSnapshotV1 }
export interface PendingInvocationApprovalV1 { readonly schema: "PendingInvocationApprovalV1"; readonly authorityId?: AuthorityIdV1; readonly invocationId: string; readonly continuationId: string; readonly decisionDigest: string; readonly prompt: string; readonly card?: ApprovalCardV1 }
/** What the owner reads on an approval card: names and labelled arguments, never ids or raw JSON. Secret shaped values arrive masked. `access` is not shown: it is where Edit permissions opens the caller's tool access for this connection. */
export interface ApprovalCardV1 { readonly harness: string; readonly access?: { readonly agentId: string; readonly connection: string }; readonly tool: string; readonly connection?: string; readonly sendsTo?: string; readonly fields: readonly { readonly label: string; readonly value: string }[]; readonly remember: boolean; /** What Always allow covers, in plain words, when it is more than this one tool: "Always allow Claude Code to run commands". */ readonly rememberLabel?: string; readonly sends: boolean; readonly destructive?: true; /** Why this call asks, in plain words: the owner's rule on this input, or a change to the tool that ended its Always allow. */ readonly reason?: string; /** A harness's own ask that names a file outside the folder it works in: Connect asks each time, so it offers no Always allow. */ readonly outside?: true }
/** One "Always allow" the owner can forget from the harness detail. */
export interface ApprovalRuleV1 { readonly ruleId: string; readonly agentId: string; readonly connectionId: string; readonly operationKey: string; readonly tool: string; readonly connection?: string; readonly endsAt?: string }
export interface InvocationInspectionV1 { readonly schema: "InvocationInspectionV1"; readonly status: "ready"; readonly continuations: readonly PendingInvocationApprovalV1[] }
export interface InvocationContinuationUnsupportedV1 { readonly schema: "InvocationContinuationResultV1"; readonly status: "unsupported"; readonly operation: "cancel" | "retry"; readonly reason: "owner_not_supported" }
export interface RuntimeIdentityV1 { readonly schema_version: "enclavis-runtime-identity.v1"; readonly repo_path: string; readonly commit: string; readonly launch_config_digest: string; readonly public_entrypoints_digest: string; readonly executable_digest: string; readonly process_identity: { readonly kind: "pid"; readonly value: string } }
export type RuntimeIdentityBindingV1 = { readonly status: "verified"; readonly identity: RuntimeIdentityV1 } | { readonly status: "unavailable"; readonly reason: "unconfigured"; readonly version?: string } | { readonly status: "unavailable"; readonly reason: "binding_changed" }
/** A phone's answer to one waiting item: once approves this call, always also keeps the answer, deny refuses it. */
/** One of a harness's own questions for the person, such as Droid's AskUser, with the choices it offers. */
export interface HarnessQuestionItemV1 { readonly topic?: string; readonly question: string; readonly options: readonly { readonly label: string; readonly description?: string }[] }
/** A harness's own questions, waiting for the person's answers in the Connect window or on the phone. */
export interface HarnessQuestionV1 { readonly schema: "HarnessQuestionV1"; readonly id: string; readonly harness: string; readonly folder: string; readonly createdAt: string; readonly expiresAt?: string; readonly questions: readonly HarnessQuestionItemV1[] }
export type WaitingDecisionV1 = "once" | "always" | "deny";
/** One thing on this Mac that waits for the owner: a Connect approval, or a harness's own ask held while the phone remote is on. */
export interface WaitingItemV1 { readonly schema: "WaitingItemV1"; readonly id: string; readonly continuationId: string; readonly kind: "approval" | "harness_ask"; readonly harness: string; readonly tool: string; readonly summary: string; readonly createdAt: string; readonly expiresAt?: string; readonly decisions: readonly WaitingDecisionV1[]; /** What always covers, in plain words, when it is more than this one tool. */ readonly always?: string }
export interface ControlStatusV1 { readonly schema: "ControlStatusV1"; readonly product: ProductProjectionV1; readonly database: { readonly owner: "connectd"; readonly schemaVersion: number }; readonly credentialStore: { readonly mode: "os-credential-store"; readonly available: boolean; readonly reason?: CredentialStoreReasonV1; readonly secretMaterialRead: false }; readonly browser: { readonly origin: string; readonly transport: "authenticated-same-origin" }; readonly runtimeIdentity: RuntimeIdentityBindingV1; readonly agent: { readonly modelOrigin: string; readonly transport: "loopback-grant" }; readonly pendingApprovals: readonly PendingInvocationApprovalV1[]; /** The local approvals and held harness asks, in the shape a phone shows and answers. */ readonly waiting?: readonly WaitingItemV1[]; /** A harness's own questions waiting for the person. */ readonly questions?: readonly HarnessQuestionV1[]; readonly paused?: boolean; readonly held?: readonly HeldRemovalV1[]; readonly heldCalls?: readonly HeldCallV1[]; readonly holdingSends?: readonly string[]; readonly toolScopes?: readonly ToolScopeV1[]; readonly connectionNotes?: readonly { readonly connectionId: string; readonly description: string }[]; readonly approvalRules?: readonly ApprovalRuleV1[]; readonly builtToolsWaiting?: number; /** MCP apps that asked to sign in and wait for the person in the window. */ readonly signIns?: readonly { readonly requestId: string; readonly agentId: string; readonly name: string }[]; readonly schedulesNeedingYou?: readonly { readonly tool: string; readonly agentId: string; readonly reason?: string; readonly fix?: RunFixV1 }[]; /** Which system sandbox holds the code runner, and what that means in plain words. Before the first program, the level a runner would start at. */ readonly codeRunner?: { readonly containment: "sandbox-exec" | "namespaces" | "seccomp" | "pdeathsig" | "appcontainer" | "low-integrity" | "none" | "unavailable"; readonly said: string; readonly started?: boolean } }

export type HeldRemovalKindV1 = "provider" | "connection" | "skill" | "harness" | "folder" | "package" | "approval_rule";
/** A removal the owner can still undo. Connect runs it at purgeAt. */
/** A call that sends or changes something, waiting out its Undo window before it runs. */
/** Which tools of one connection a harness may use. `ended` means it went longer than the person's chosen time without using one, so it has none. */
export interface ToolScopeV1 { readonly agentId: string; readonly connectionId: string; readonly kind: "all" | "read" | "selected"; readonly names: readonly string[]; readonly usedAt: string; readonly ended: boolean; /** "9 hours" when access ends after that long without use; absent for Never. */ readonly endsAfter?: string }
export interface HeldCallV1 { readonly invocationId: string; readonly label: string; readonly heldAt: string; readonly runAt: string }
export interface HeldRemovalV1 { readonly holdId: string; readonly kind: HeldRemovalKindV1; readonly itemId: string; readonly label: string; readonly heldAt: string; readonly purgeAt: string }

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

/** Every row is settled: done, ahead of the source, not a goal (with the reason), or later (with the batch name). */
export type ParityOutcomeStatusV1 = "done" | "ahead" | "deliberate_non_goal" | "later";
export interface ParityOutcomeSourceLeafV1 { readonly source: string; readonly locators: readonly string[]; readonly source_digest: string }
export interface ParityOutcomeV1 {
  readonly outcome_id: string;
  readonly user_outcome: string;
  readonly source_leaves: readonly ParityOutcomeSourceLeafV1[];
  readonly status: ParityOutcomeStatusV1;
  readonly connect_owner: ConnectOwnerV1;
  readonly implementation_package: string;
  readonly delivery_phase: string;
  readonly same_cutover_deletions: readonly string[];
  readonly live_assertion: string;
  readonly evidence_refs: readonly string[];
}
export interface ParityOutcomeLedgerV1 {
  readonly schema: "ParityOutcomeLedgerV1";
  readonly sources: readonly { readonly repository: string; readonly commit: string; readonly license_digest: string }[];
  readonly outcomes: readonly ParityOutcomeV1[];
  readonly ledger_digest: string;
}
