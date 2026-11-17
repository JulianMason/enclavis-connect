export const protocolVersionV1 = "1.0" as const;
/**
 * The wire contract negotiated by every executable integration host and test
 * harness. Package compatibility is an admission property; it is not the
 * protocol identity spoken by a running child.
 */
export const executableIntegrationProtocolContractDigestV1 = "9f307d5e8af5f00dab6574bdda722e7019753f69f3155e31e765aaf64d111d4c" as const;
export type ProtocolVersionV1 = typeof protocolVersionV1;
export type JsonV1 = null | boolean | number | string | readonly JsonV1[] | { readonly [key: string]: JsonV1 };
export type DigestV1 = string;

export interface ExecutableIntegrationManifestV1 {
  readonly schema: "ExecutableIntegrationManifestV1";
  readonly protocol_version: ProtocolVersionV1;
  readonly integration_id: string;
  readonly revision: string;
  readonly package_revision_digest: DigestV1;
  readonly dependency_lock_digest: DigestV1;
  readonly sbom_digest: DigestV1;
  readonly contract_digest: DigestV1;
  readonly compatibility_digest: DigestV1;
  readonly admitted_files: readonly { readonly path: string; readonly sha256: DigestV1 }[];
  readonly entry_point: string;
  readonly runtime: { readonly kind: "node" | "binary"; readonly version: string };
  readonly allowed_hosts: readonly string[];
  readonly filesystem: { readonly read_paths: readonly string[]; readonly write_paths: readonly string[] };
  readonly storage: { readonly read_paths: readonly string[]; readonly write_paths: readonly string[] };
  readonly credential_fields: readonly string[];
  readonly raw_secret_fields: readonly string[];
  /** Credential fields the package declares are not secret, such as a region. Every other field is sealed. Without it, Connect guesses from the name. */
  readonly plain_fields?: readonly string[];
  readonly oauth_callback?: { readonly path: string; readonly scopes: readonly string[] };
  readonly operations: readonly string[];
}

export interface PackageTrustGrantV1 {
  readonly schema: "PackageTrustGrantV1";
  readonly grant_digest: DigestV1;
  readonly package_id: string;
  readonly package_revision: string;
  readonly package_revision_digest: DigestV1;
  readonly dependency_lock_digest: DigestV1;
  readonly sbom_digest: DigestV1;
  readonly entry_point: string;
  readonly runtime: ExecutableIntegrationManifestV1["runtime"];
  readonly allowed_hosts: readonly string[];
  readonly filesystem: ExecutableIntegrationManifestV1["filesystem"];
  readonly storage: { readonly read_paths: readonly string[]; readonly write_paths: readonly string[] };
  readonly credential_fields: readonly string[];
  readonly oauth_callback?: NonNullable<ExecutableIntegrationManifestV1["oauth_callback"]>;
  readonly raw_secret_fields: readonly string[];
  readonly mode: "trusted_local";
  readonly approved_at: string;
  /** Additional immutable identity for a package carrying one executable contribution. */
  readonly executable?: {
    readonly integration_id: string;
    readonly manifest_digest: DigestV1;
    readonly admitted_tree_digest: DigestV1;
    readonly bundle_digest: DigestV1;
    readonly contract_digest: DigestV1;
    readonly compatibility_digest: DigestV1;
    readonly operations: readonly string[];
  };
}

export interface CompatibilityManifestV1 {
  readonly schema: "ConnectCompatibilityManifestV1";
  readonly protocol_version: ProtocolVersionV1;
  readonly release_id: string;
  readonly contract_digest: DigestV1;
  readonly capabilities: readonly string[];
}
export interface ProtocolNegotiationV1 { readonly schema: "ProtocolNegotiationV1"; readonly protocol_version: ProtocolVersionV1; readonly supported_versions: readonly ProtocolVersionV1[]; readonly contract_digest: DigestV1 }
export interface ProtocolNegotiationResultV1 { readonly schema: "ProtocolNegotiationResultV1"; readonly protocol_version: ProtocolVersionV1; readonly contract_digest: DigestV1; readonly accepted: true }

export interface IntegrationEnvelopeBaseV1 { readonly protocol_version: ProtocolVersionV1; readonly host_session_id: string; readonly request_id: string }
export interface DiscoveryRequestV1 extends IntegrationEnvelopeBaseV1 { readonly kind: "discover" }
export interface DiscoveryResponseV1 extends IntegrationEnvelopeBaseV1 { readonly kind: "discovery"; readonly integration_id: string; readonly operations: readonly { readonly name: string; readonly description: string; readonly input_schema: JsonV1 }[] }
export interface AuthorizationAssistanceRequestV1 extends IntegrationEnvelopeBaseV1 { readonly kind: "authorization_assistance"; readonly connection_id: string; readonly connection_generation: number; readonly scopes: readonly string[] }
export interface AuthorizationAssistanceResponseV1 extends IntegrationEnvelopeBaseV1 { readonly kind: "authorization_assistance_result"; readonly authorization_url: string; readonly state_digest: DigestV1 }

export interface CredentialLeaseRequestV1 extends IntegrationEnvelopeBaseV1 {
  readonly kind: "credential_lease_request";
  readonly child_process_identity_digest: DigestV1;
  readonly invocation_id: string;
  readonly package_revision_digest: DigestV1;
  readonly trust_grant_digest: DigestV1;
  readonly connection_id: string;
  readonly connection_generation: number;
  readonly requested_field_names: readonly string[];
  readonly purpose: string;
  readonly request_nonce: string;
  readonly requested_ttl_ms: number;
}
export interface CredentialLeaseGrantV1 extends IntegrationEnvelopeBaseV1 {
  readonly kind: "credential_lease_grant";
  readonly request_digest: DigestV1;
  readonly lease_id: string;
  readonly child_process_identity_digest: DigestV1;
  readonly invocation_id: string;
  readonly connection_id: string;
  readonly connection_generation: number;
  /** A sealed field's value is a stand in (`exsec2_..._`); only an `egress_request` turns it into the secret, at the declared host. Plain fields carry their value. */
  readonly fields: readonly { readonly name: string; readonly value: string }[];
  readonly issued_at: string;
  readonly expires_at: string;
  readonly max_reads: 1;
}
export type CredentialLeaseDenialCodeV1 = "stale_generation" | "undeclared_field" | "grant_mismatch" | "child_mismatch" | "replayed" | "expired" | "connection_not_ready" | "policy_denied";
export interface CredentialLeaseDenialV1 extends IntegrationEnvelopeBaseV1 { readonly kind: "credential_lease_denial"; readonly request_digest: DigestV1; readonly code: CredentialLeaseDenialCodeV1 }

export interface EgressHeaderV1 { readonly name: string; readonly value: string }
/** Outbound HTTP from package code. Connect swaps a stand in for its secret only for an allowed host, transport and placement, and redacts the answer. */
export interface EgressRequestV1 extends IntegrationEnvelopeBaseV1 { readonly kind: "egress_request"; readonly invocation_id: string; readonly connection_id: string; readonly connection_generation: number; readonly method: string; readonly url: string; readonly headers: readonly EgressHeaderV1[]; readonly body?: string }
export interface EgressResultV1 extends IntegrationEnvelopeBaseV1 { readonly kind: "egress_result"; readonly invocation_id: string; readonly status: number; readonly headers: readonly EgressHeaderV1[]; readonly body: string }

export interface HealthRequestV1 extends IntegrationEnvelopeBaseV1 { readonly kind: "health" }
export interface HealthResponseV1 extends IntegrationEnvelopeBaseV1 { readonly kind: "health_result"; readonly healthy: boolean; readonly detail?: string }
export interface OperationDeliveryV1 extends IntegrationEnvelopeBaseV1 { readonly kind: "deliver"; readonly invocation_id: string; readonly operation: string; readonly input: JsonV1 }
export interface OperationResultV1 extends IntegrationEnvelopeBaseV1 { readonly kind: "result"; readonly invocation_id: string; readonly output: JsonV1 }
export interface OperationErrorV1 extends IntegrationEnvelopeBaseV1 { readonly kind: "error"; readonly invocation_id?: string; readonly code: "invalid_request" | "unauthorized" | "not_found" | "failed" | "over_limit"; readonly message: string }
export interface NegotiationRequestEnvelopeV1 extends IntegrationEnvelopeBaseV1 { readonly kind: "negotiate"; readonly supported_versions: readonly ProtocolVersionV1[]; readonly contract_digest: DigestV1 }
export interface NegotiationResultEnvelopeV1 extends IntegrationEnvelopeBaseV1 { readonly kind: "negotiate_result"; readonly protocol_version: ProtocolVersionV1; readonly contract_digest: DigestV1; readonly accepted: true }
export type ExecutableIntegrationEnvelopeV1 = DiscoveryRequestV1 | DiscoveryResponseV1 | AuthorizationAssistanceRequestV1 | AuthorizationAssistanceResponseV1 | CredentialLeaseRequestV1 | CredentialLeaseGrantV1 | CredentialLeaseDenialV1 | EgressRequestV1 | EgressResultV1 | HealthRequestV1 | HealthResponseV1 | OperationDeliveryV1 | OperationResultV1 | OperationErrorV1 | NegotiationRequestEnvelopeV1 | NegotiationResultEnvelopeV1;
