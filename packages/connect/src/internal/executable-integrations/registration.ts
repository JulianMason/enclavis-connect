import type {
  AuthorizationAssistanceRequestV1,
  AuthorizationAssistanceResponseV1,
  CredentialLeaseDenialV1,
  CredentialLeaseGrantV1,
  CredentialLeaseRequestV1,
  EgressRequestV1,
  EgressResultV1,
  ExecutableIntegrationManifestV1,
  OperationErrorV1,
} from "@enclavis/connect-sdk/contracts";

export interface ExecutableIntegrationPackageBindingV1 {
  readonly packageId: string;
  readonly packageRevision: number;
  readonly trustGrantDigest: string;
}

/**
 * The private hand-off from the supervised host to Connections.  The host
 * owns only transport and process state; this interface is deliberately a
 * callback so it cannot become a second credential or OAuth owner.
 */
export interface ExecutableIntegrationBridgeContextV1 {
  readonly manifest: ExecutableIntegrationManifestV1;
  readonly hostSessionId: string;
  readonly childProcessIdentityDigest: string;
  readonly packageId: string;
  readonly packageRevision: number;
  /** The immutable Package revision digest carried by the public protocol. */
  readonly packageRevisionDigest: string;
  readonly trustGrantDigest: string;
  /** Exactly one in-flight Catalogue dispatch may authorize assistance. */
  readonly activeInvocationId: string | undefined;
  /** The caller's deadline, when it supplied one; never crosses the SDK wire. */
  readonly invocationDeadlineAtMs: number | undefined;
}

export interface ExecutableIntegrationBridgeSessionV1 {
  readonly hostSessionId: string;
  readonly childProcessIdentityDigest: string;
}

export interface ExecutableIntegrationDeliveryContextV1 {
  readonly connectionId: string;
  readonly connectionGeneration: number;
  readonly invocationId: string;
  readonly deadlineAtMs: number | undefined;
}

export interface ExecutableIntegrationBridgeV1 {
  /**
   * Revalidates the durable Connection immediately before a child delivery.
   * This is deliberately part of the Connections-owned bridge rather than the
   * protocol adapter, which must never read the database itself.
   */
  readonly validateDelivery: (
    request: ExecutableIntegrationDeliveryContextV1,
    context: ExecutableIntegrationBridgeContextV1,
  ) => Promise<boolean>;
  readonly credentialLease: (
    request: CredentialLeaseRequestV1,
    context: ExecutableIntegrationBridgeContextV1,
  ) => Promise<CredentialLeaseGrantV1 | CredentialLeaseDenialV1>;
  readonly authorizationAssistance: (
    request: AuthorizationAssistanceRequestV1,
    context: ExecutableIntegrationBridgeContextV1,
  ) => Promise<AuthorizationAssistanceResponseV1 | OperationErrorV1>;
  /** Outbound HTTP from package code; the only place a leased stand in becomes its secret. */
  readonly egress: (
    request: EgressRequestV1,
    context: ExecutableIntegrationBridgeContextV1,
  ) => Promise<EgressResultV1 | OperationErrorV1>;
  /** Releases replay state when the supervised child session retires. */
  readonly releaseChildSession?: (session: ExecutableIntegrationBridgeSessionV1) => void;
}

/** Host-composition-owned runtime handoff; it carries no Package persistence. */
export interface ExecutableIntegrationRegistration {
  readonly manifest: ExecutableIntegrationManifestV1;
  readonly hostSessionId: string;
  readonly transport: { readonly exchange: (request: string) => Promise<string> };
  /** The immutable Package authority that admitted this running process. */
  readonly packageId?: string;
  readonly packageRevision?: number;
  readonly packageRevisionDigest?: string;
  readonly trustGrantDigest?: string;
  readonly childProcessIdentityDigest?: string;
  readonly credentialBridge?: ExecutableIntegrationBridgeV1;
  /** Private adapter-to-host deadline handoff; never crosses the SDK wire. */
  readonly setInvocationDeadline?: (invocationId: string, deadlineAtMs: number | undefined) => void;
}

export type ExecutableIntegrationRegistrationMap = ReadonlyMap<string, ExecutableIntegrationRegistration>;
