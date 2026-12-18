import type { ToolProtocolV1 } from "./types.js";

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
/** Enclavis still lets in a harness this Mac detached: it turned the stop down, or holds it for the owner's approval. */
export type EnclavisHostedStopV1 = "refused" | "waiting";
export interface EnclavisAccountSnapshotV1 { readonly schema: "EnclavisAccountSnapshotV1"; readonly state: EnclavisAccountStateV1; readonly deployment?: string; readonly signInOrigin?: string; readonly principal?: string; readonly displayName?: string; readonly profile?: EnclavisAccountProfileV1; readonly hostedImpact?: EnclavisHostedImpactV1; readonly sessionGeneration: number; readonly accessTokenRefreshes: number; readonly channel?: EnclavisRemoteChannelEvidenceV1; readonly roomWake?: EnclavisRoomWakeSnapshotV1; readonly hostedStop?: EnclavisHostedStopV1; readonly reason?: string }
export interface EnclavisRoomWakeV1 { readonly requestedBy: string; readonly status: "claiming" | "running" | "completed" | "failed" | "refused" | "cancelled" | "effect_unknown"; readonly startedAt: string; readonly endedAt?: string; readonly message?: string; readonly signedOut?: true }
/** What a woken agent may do while it works: read only, edit files, edit and run commands in its own copy, or full access. */
export type EnclavisRoomWakeWorkV1 = "read" | "edit" | "run" | "full";
/** What happens to its change when it finishes: wait for the owner, add a branch, or merge into the checked out branch. */
export type EnclavisRoomWakeFinishV1 = "ask" | "branch" | "merge";
export interface EnclavisRoomWakeLevelsV1 { readonly work: EnclavisRoomWakeWorkV1; readonly finish: EnclavisRoomWakeFinishV1 }
/** A rule for one teammate, keyed by the Account id the room sent with the request. */
export interface EnclavisRoomWakeRuleV1 extends EnclavisRoomWakeLevelsV1 { readonly accountId: string; readonly name: string }
export interface EnclavisRoomWakeAgentV1 { readonly agentKey: string; readonly displayName: string; readonly enabled: boolean; readonly online: boolean; readonly running: boolean; readonly folder: string; readonly allowProposals: boolean; readonly teammatesUnset?: true; readonly works: readonly EnclavisRoomWakeWorkV1[]; readonly ownWorks: readonly EnclavisRoomWakeWorkV1[]; readonly teammates: EnclavisRoomWakeLevelsV1; readonly own: EnclavisRoomWakeLevelsV1; readonly rules: readonly EnclavisRoomWakeRuleV1[]; readonly lastWake?: EnclavisRoomWakeV1 }
/** One change Connect landed without a click: who asked, the agent, the Project, the levels and what happened. */
export interface EnclavisRoomWakeLandingV1 { readonly landingId: string; readonly wakeId: string; readonly agentKey: string; readonly projectId: string; readonly projectName: string; readonly requestedBy: string; readonly accountId?: string; readonly own: boolean; readonly work: EnclavisRoomWakeWorkV1; readonly finish: EnclavisRoomWakeFinishV1; readonly result: "branch" | "merged"; readonly branch: string; readonly into?: string; readonly mergeCommit?: string; readonly resultCommit: string; readonly fellBack?: string; readonly at: string; readonly undone?: "deleted" | "reverted"; readonly seen?: true; readonly request?: string; readonly filesChanged?: number }
export interface EnclavisRoomWakeSnapshotV1 { readonly deviceName?: string; readonly decides?: readonly { readonly wakeId: string; readonly decision: "accept" | "discard" | "undo"; readonly projectName?: string }[]; readonly agents: readonly EnclavisRoomWakeAgentV1[]; readonly teammates: readonly { readonly accountId: string; readonly name: string }[]; readonly landings: readonly EnclavisRoomWakeLandingV1[]; readonly links: readonly { readonly projectId: string; readonly name: string; readonly folder: string }[]; readonly projects: readonly { readonly projectId: string; readonly name: string }[]; readonly proposals: readonly { readonly proposalId: string; readonly agentKey: string; readonly projectId: string; readonly projectName: string; readonly requestedBy: string; readonly branch: string; readonly startCommit: string; readonly resultCommit: string; readonly files: readonly string[]; readonly diff: string; readonly createdAt: string; readonly wakeId?: string; readonly request?: string; readonly own?: boolean }[] }
export interface EnclavisSignInChallengeV1 { readonly schema: "EnclavisSignInChallengeV1"; readonly authorizationUrl: string; readonly expiresAt: string }
export interface EnclavisRoomWakeSnapshotV1 {
  readonly interruptedLandings?: readonly { landingId: string; projectId: string; branch: string; resultCommit: string; localProof?: string }[];
  readonly interruptedProposals?: readonly { proposalId: string; projectId: string; branch: string; resultCommit: string }[];
  readonly deliveries?: readonly { branch: string; projectId: string; resultCommit: string; verifiedAt?: string; destination?: string }[];
  readonly publication?: { projectId: string; branch: string; destination: string; ref: string; base: string; resultCommit: string; history: string; review?: string; present: boolean; verifiedAt?: string };
}
