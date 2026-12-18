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
  | "ping"
  | RoomWakeRequestKindV1
  | "invocation.input"
  | "webhook.route"
  | "webhook.result"
  | "response";
export type RemoteAuthorityServerKindV1 = "response" | "stream.event" | "stream.terminal" | "pong" | "auth.required" | "overload" | "protocol.error" | "wake.offer" | "wake.cancel" | "levels.lower" | "wake.decide" | "webhook.deliver" | CatalogueServeKindV1;

/** Optional extension outside the V1 digest; the V1 list and digest stay byte identical. */
export const roomWakeCapabilityV1 = "room-wake.v1" as const;
/** Opts in to the server pushed ``wake.cancel``; a server sends it only to a client that asked. */
export const roomWakeCancelCapabilityV1 = "room-wake.cancel.v1" as const;
/** Opts in to Project folders: ``projects.list``, linked Project ids in reports and a server decided Project mode in jobs. */
export const roomWakeProjectCapabilityV1 = "room-wake.project.v1" as const;
/** Opts in to naming this Mac: a report may carry ``deviceName`` so teammates see which Mac answers. */
export const roomWakeDeviceCapabilityV1 = "room-wake.device.v1" as const;
/** Opts in to ``wake.outcome``: the owner's Accept or Discard of a proposed change, reported once per wake. */
export const roomWakeOutcomeCapabilityV1 = "room-wake.outcome.v1" as const;
/** Opts in to the owner's stored levels: each agent in a report carries ``levels``, and the server may send ``levels.lower``. */
export const roomWakeLevelsCapabilityV1 = "room-wake.levels.v1" as const;
/** Opts in to ``levels.works``: the work levels each agent can do on this Mac, for teammates and for the owner. Needs ``room-wake.levels.v1``. */
export const roomWakeWorksCapabilityV1 = "room-wake.works.v1" as const;
/** Opts in to ``wake.stage``: a short note of what a running wake is doing. Only the stage name is sent, never a command, name or path. */
export const roomWakeStageCapabilityV1 = "room-wake.stage.v1" as const;
/** Opts in to ``project.landed`` on a settle: Connect landed the change itself at the finish level (a branch or a merge), so it was never a proposal and no outcome follows. */
export const roomWakeLandedCapabilityV1 = "room-wake.landed.v1" as const;
/** Opts in to the change itself on a settle: ``project`` carries ``files``, ``diff``, ``diffCut`` and the ``proposalId`` or ``landingId`` Connect keeps it under. */
export const roomWakeDiffCapabilityV1 = "room-wake.diff.v1" as const;
/** Opts in to ``wake.decide``: Enclavis asks for the owner's Accept, Discard or Undo of one wake's change. It waits for Approve in the Connect window. ``wake.decided`` answers it, and the first answer, ``waiting``, is the ack. */
export const roomWakeDecideCapabilityV1 = "room-wake.decide.v1" as const;
export const roomWakeBindingCapabilityV1 = "room-wake.binding.v1" as const;
/** Opts in to the server asking this Mac: the server may send the six catalogue and invocation kinds below, each with a requestId, and Connect answers with a ``response`` on that requestId. Payloads are the V1 ones; reverse ``invocation.start`` may add ``budgetMs``. */
export const catalogueServeCapabilityV1 = "catalogue-serve.v1" as const;
/** Opts in to ``invocation.input``: a model request too large for one message goes as pieces, then a start that names them. The result then carries ``invocationInput``. */
export const invocationInputCapabilityV1 = "invocation-input.v1" as const;
/** Opts in to webhooks from the internet: Connect asks for a route with ``webhook.route``; Enclavis pushes each call as ``webhook.deliver``, and Connect answers it with a ``webhook.result`` request, which Enclavis acknowledges. */
export const webhookDeliveryCapabilityV1 = "webhook-delivery.v1" as const;
export interface WebhookRouteRequestV1 { readonly schema: "WebhookRouteRequestV1"; readonly requestId: string; readonly action: "create" | "remove"; readonly routeId?: string; readonly label?: string; readonly provider?: string }
export interface WebhookRouteResultV1 { readonly schema: "WebhookRouteResultV1"; readonly requestId: string; readonly status: "created" | "removed" | "refused"; readonly routeId?: string; readonly publicUrl?: string; readonly code?: string }
export interface WebhookDeliveryV1 { readonly schema: "WebhookDeliveryV1"; readonly deliveryId: string; readonly routeId: string; readonly method: string; readonly headers: Readonly<Record<string, string>>; readonly bodyBase64: string; readonly bodySha256: string; readonly receivedAt: string }
export type WebhookDeliveryCodeV1 = "bad_digest" | "unknown_route" | "bad_signature" | "replayed" | "too_large" | "queue_full" | "off";
export interface WebhookDeliveryResultV1 { readonly schema: "WebhookDeliveryResultV1"; readonly deliveryId: string; readonly status: "accepted" | "refused"; readonly code?: WebhookDeliveryCodeV1 }
/** ``settled`` false means Enclavis had already settled that call. */
export interface WebhookDeliveryResultAckV1 { readonly schema: "WebhookDeliveryResultAckV1"; readonly deliveryId: string; readonly settled: boolean }
export const catalogueServeKindsV1 = Object.freeze(["catalogue.search", "catalogue.describe", "invocation.start", "invocation.inspect", "invocation.resume", "invocation.cancel"] as const);
export type CatalogueServeKindV1 = typeof catalogueServeKindsV1[number];
export interface RoomWakeStageV1 { readonly schema: "RoomWakeStageV1"; readonly wakeId: string; readonly stage: "started" | "reading" | "command" | "writing" }
export type RoomWakeRequestKindV1 = "agents.report" | "wake.claim" | "wake.output" | "wake.settle" | "projects.list" | "wake.outcome" | "levels.ack" | "wake.stage" | "wake.decided" | "wake.room";
export const roomWakeLimitsV1 = Object.freeze({ prompt: 16_000, chunk: 16_384, output: 262_144, finalText: 262_144, errorText: 1_000, agents: 32, displayName: 80, version: 64, timeoutMs: 24 * 60_000 });
/** What a woken agent may do (read < edit < run < full) and what happens to its change (ask < branch < merge). */
export interface RoomWakeLevelV1 { readonly work: "read" | "edit" | "run" | "full"; readonly finish: "ask" | "branch" | "merge" }
/** The owner's stored levels for one agent, as stored on this Mac and not resolved for any room. */
export interface RoomWakeAgentLevelsV1 { readonly teammates: RoomWakeLevelV1; readonly own: RoomWakeLevelV1; readonly rules: readonly (RoomWakeLevelV1 & { readonly accountId: string })[]; readonly works?: { readonly teammates: readonly RoomWakeLevelV1["work"][]; readonly own: readonly RoomWakeLevelV1["work"][] } }
export interface RoomWakeAgentV1 { readonly agentKey: string; readonly displayName: string; readonly version: string; readonly canWake: boolean; readonly allowProposals?: boolean; readonly levels?: RoomWakeAgentLevelsV1 }
/** The owner's Enclavis account lowers one agent's level or pauses its room wake. Nothing can raise, clear or unpause. */
export interface RoomWakeLevelsLowerV1 { readonly schema: "RoomWakeLevelsLowerV1"; readonly lowerId: string; readonly agentId: string; readonly audience: "teammates" | "own" | { readonly accountId: string }; readonly work?: RoomWakeLevelV1["work"]; readonly finish?: RoomWakeLevelV1["finish"]; readonly pause?: true }
export type RoomWakeLevelsRefusalV1 = "malformed" | "unknown_agent" | "unknown_teammate" | "too_many_rules" | "would_raise" | "unsupported_level" | "busy" | "not_saved";
export type RoomWakeLevelsAckV1 = { readonly schema: "RoomWakeLevelsAckV1"; readonly lowerId: string; readonly status: "lowered"; readonly levels: RoomWakeAgentLevelsV1 } | { readonly schema: "RoomWakeLevelsAckV1"; readonly lowerId: string; readonly status: "refused"; readonly reason: RoomWakeLevelsRefusalV1 };
export interface RoomWakeAgentsReportV1 { readonly schema: "RoomWakeAgentsReportV1"; readonly installationIdentity: string; readonly agents: readonly RoomWakeAgentV1[]; readonly projectIds?: readonly string[]; readonly deviceName?: string }
export type RoomWakeModeV1 = "act" | "propose" | "ask";
export interface RoomWakeJobProjectV1 { readonly mode: RoomWakeModeV1; readonly projectId: string; readonly displayName: string }
export interface RoomWakeSettleProjectV1 { readonly startCommit: string; readonly resultCommit: string | null; readonly branch: string | null; readonly filesChanged: number; readonly dirty: boolean; readonly landed?: { readonly result: "branch" | "merged"; readonly into: string | null }; readonly files?: readonly string[]; readonly diff?: string; readonly diffCut?: boolean; readonly proposalId?: string; readonly landingId?: string }
export interface RoomWakeProjectsV1 { readonly schema: "RoomWakeProjectsV1"; readonly projects: readonly { readonly projectId: string; readonly name: string }[] }
export interface RoomWakeOfferV1 { readonly schema: "RoomWakeOfferV1"; readonly wakeId: string; readonly agentKey: string }
export interface RoomWakeCancelV1 { readonly schema: "RoomWakeCancelV1"; readonly wakeId: string }
export interface RoomWakeClaimV1 { readonly schema: "RoomWakeClaimV1"; readonly wakeId: string }
export interface RoomWakeJobV1 { readonly schema: "RoomWakeJobV1"; readonly wakeId: string; readonly agentKey: string; readonly prompt: string; readonly conversationId: string; readonly runId: string; readonly requestedBy: { readonly displayName: string; readonly accountId?: string }; readonly leaseSeconds: number; readonly project?: RoomWakeJobProjectV1; readonly roomBinding?: RoomWakeBindingV1 }
export interface RoomWakeBindingV1 {
  readonly bindingId: string;
  readonly conversationId: string;
  readonly participantId: string;
  readonly agentId: string;
}
export interface RoomWakeOutputV1 { readonly schema: "RoomWakeOutputV1"; readonly wakeId: string; readonly seq: number; readonly text: string }
export interface RoomWakeOutcomeV1 { readonly schema: "RoomWakeOutcomeV1"; readonly wakeId: string; readonly decision: "accepted" | "discarded" | "undone"; readonly filesChanged?: number }
export interface RoomWakeOutcomeResultV1 { readonly schema: "RoomWakeOutcomeResultV1"; readonly wakeId: string; readonly decision: RoomWakeOutcomeV1["decision"] }
export interface RoomWakeDecideV1 { readonly schema: "RoomWakeDecideV1"; readonly requestId: string; readonly wakeId: string; readonly decision: "accept" | "discard" | "undo"; readonly requestedBy: string; readonly requestedByName: string }
export interface RoomWakeDecidedV1 { readonly schema: "RoomWakeDecidedV1"; readonly requestId: string; readonly wakeId: string; readonly decision: RoomWakeDecideV1["decision"]; readonly status: "waiting" | "done" | "refused" | "declined" | "expired"; readonly message?: string; readonly filesChanged?: number; readonly undone?: "deleted" | "reverted" }
export interface RoomWakeSettleV1 { readonly schema: "RoomWakeSettleV1"; readonly wakeId: string; readonly status: "completed" | "failed" | "refused" | "cancelled"; readonly finalText?: string; readonly errorText?: string; readonly project?: RoomWakeSettleProjectV1 }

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
  /** Present only when ``invocation-input.v1`` was granted. */
  readonly invocationInput?: RemoteAuthorityInvocationInputLimitsV1;
}

export interface RemoteAuthorityInvocationInputLimitsV1 { readonly maximumTotalBytes: number; readonly maximumPieceBytes: number; readonly maximumPendingInputs: number }
/** One piece of a model request body, sent in order before the start that names the pieces. */
export interface RemoteAuthorityInvocationInputV1 { readonly schema: "RemoteAuthorityInvocationInputV1"; readonly invocationId: string; readonly index: number; readonly count: number; readonly totalBytes: number; readonly contentBase64: string }
export interface RemoteAuthorityInvocationInputAcceptedV1 { readonly schema: "RemoteAuthorityInvocationInputAcceptedV1"; readonly invocationId: string; readonly index: number; readonly receivedBytes: number }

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
  readonly request: { readonly path: string; readonly search: string; readonly body: string } | { readonly path: string; readonly search: string; readonly bodyPieces: { readonly count: number; readonly totalBytes: number } };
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
