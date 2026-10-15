import { createHash } from "node:crypto";
import type { JsonV1 } from "./types.js";

export const remoteAuthorityProtocolVersionV1 = "enclavis.remote-authority.v1" as const;

export const remoteAuthorityCapabilitiesV1 = Object.freeze([
  "connections.v1",
  "catalogue.v1",
  "invocations.v1",
  "continuations.v1",
  "artifacts.v1",
  "registration-replay.v1",
  "stream-replay.v1",
  "effect-reconciliation.v1",
] as const);

export type RemoteAuthorityCapabilityV1 = typeof remoteAuthorityCapabilitiesV1[number];
export type RemoteAuthorityRequestKindV1 =
  | "handshake"
  | "registration.declare"
  | "registration.undeclare"
  | "connections.snapshot"
  | "connections.command"
  | "catalogue.search"
  | "catalogue.describe"
  | "invocation.start"
  | "invocation.inspect"
  | "invocation.resume"
  | "invocation.cancel"
  | "invocation.retry"
  | "invocation.reconcile"
  | "stream.replay"
  | "artifact.open"
  | "artifact.cancel"
  | "ping";
export type RemoteAuthorityServerKindV1 = "response" | "stream.event" | "stream.terminal" | "pong" | "auth.required" | "overload" | "protocol.error";

export interface RemoteAuthorityClientEnvelopeV1 {
  readonly schema: "RemoteAuthorityClientEnvelopeV1";
  readonly protocolVersion: typeof remoteAuthorityProtocolVersionV1;
  readonly socketGeneration: number;
  readonly requestId: string;
  readonly kind: RemoteAuthorityRequestKindV1;
  readonly payload: JsonV1;
}

export interface RemoteAuthorityServerEnvelopeV1 {
  readonly schema: "RemoteAuthorityServerEnvelopeV1";
  readonly protocolVersion: typeof remoteAuthorityProtocolVersionV1;
  readonly socketGeneration: number;
  readonly requestId?: string;
  readonly kind: RemoteAuthorityServerKindV1;
  readonly payload: JsonV1;
}

export interface RemoteAuthorityHandshakeRequestV1 {
  readonly schema: "RemoteAuthorityHandshakeRequestV1";
  readonly releaseId: string;
  readonly contractDigest: string;
  readonly capabilities: readonly RemoteAuthorityCapabilityV1[];
  readonly requestedHeartbeatMs: number;
}

export interface RemoteAuthorityHandshakeResultV1 {
  readonly schema: "RemoteAuthorityHandshakeResultV1";
  readonly principal: string;
  readonly accountSessionGeneration: number;
  readonly protocolVersion: typeof remoteAuthorityProtocolVersionV1;
  readonly capabilities: readonly RemoteAuthorityCapabilityV1[];
  readonly maximumFrameBytes: number;
  readonly heartbeatMs: number;
  readonly maximumInflight: number;
}

export interface RemoteAuthorityRegistrationV1 {
  readonly schema: "RemoteAuthorityRegistrationV1";
  readonly attachmentId: string;
  readonly attachmentGeneration: number;
  /** Opaque, stable for one Connect installation; Enclavis keeps only its digest. */
  readonly installationIdentity: string;
  readonly toolkitId: string;
  readonly toolkitGeneration: number;
}

export interface RemoteAuthorityStreamEventV1 {
  readonly schema: "RemoteAuthorityStreamEventV1";
  readonly streamId: string;
  readonly sequence: number;
  readonly digest: string;
  readonly payload: JsonV1;
}

export interface RemoteAuthorityStreamTerminalV1 extends Omit<RemoteAuthorityStreamEventV1, "schema"> {
  readonly schema: "RemoteAuthorityStreamTerminalV1";
  readonly terminal: true;
}

export interface RemoteAuthorityInvocationIdentityV1 {
  readonly schema: "RemoteAuthorityInvocationIdentityV1";
  readonly invocationId: string;
  readonly attachmentId: string;
  readonly clientRequestId: string;
  readonly resourceAddress: JsonV1;
  readonly catalogueRevision: number;
  readonly inputDigest: string;
}

export interface RemoteAuthorityModelInvocationV1 {
  readonly schema: "RemoteAuthorityModelInvocationV1";
  readonly identity: RemoteAuthorityInvocationIdentityV1;
  readonly attachmentGeneration: number;
  readonly request: { readonly path: string; readonly search: string; readonly body: string };
  readonly stream: boolean;
}

export interface RemoteAuthorityModelStreamEventV1 { readonly contentBase64: string }
export interface RemoteAuthorityModelTerminalV1 { readonly status: number; readonly contentType?: string; readonly bodyBase64?: string }

export interface RemoteAuthorityArtifactReferenceV1 {
  readonly schema: "RemoteAuthorityArtifactReferenceV1";
  readonly authorityId: "enclavis";
  readonly artifactId: string;
  readonly sha256: string;
  readonly mediaType: string;
  readonly size: number;
  readonly mcpApp: boolean;
  readonly declaredArtifactIds: readonly string[];
}

const contractShape = Object.freeze({
  protocolVersion: remoteAuthorityProtocolVersionV1,
  envelopes: ["RemoteAuthorityClientEnvelopeV1", "RemoteAuthorityServerEnvelopeV1"],
  requests: ["handshake", "registration.declare", "registration.undeclare", "connections.snapshot", "connections.command", "catalogue.search", "catalogue.describe", "invocation.start", "invocation.inspect", "invocation.resume", "invocation.cancel", "invocation.retry", "invocation.reconcile", "stream.replay", "artifact.open", "artifact.cancel", "ping"],
  server: ["response", "stream.event", "stream.terminal", "pong", "auth.required", "overload", "protocol.error"],
  capabilities: remoteAuthorityCapabilitiesV1,
  registration: ["schema", "attachmentId", "attachmentGeneration", "installationIdentity", "toolkitId", "toolkitGeneration"],
});

export const remoteAuthorityContractDigestV1 = createHash("sha256").update(JSON.stringify(contractShape)).digest("hex");
