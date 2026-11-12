import { createHash } from "node:crypto";
import type { JsonV1, RemoteAuthorityArtifactReferenceV1, RemoteAuthorityRegistrationV1 } from "@enclavis/connect-sdk/contracts";
import type { Catalogue } from "../../../catalogue/index.js";
import type { Connections } from "../../../connections/index.js";
import type { ConnectionCommandV1, ConnectionPlanV1, ConnectionResultV1, ConnectionSnapshotV1, EnclavisAccountSnapshotV1, EnclavisSignInChallengeV1, InvocationInspectRequestV1, InvocationInspectionV1, InvocationOutcomeV1, InvocationRequestV1, OwnerConfirmationV1, ResourceAddressV1, ResourceDescriptionV1, ResumeRequestV1, SearchPageV1, SearchQueryV1 } from "../../../contracts/types.js";
import type { EnclavisAccountSession } from "./account-session.js";
import { createRemoteChannel, type RemoteChannel } from "./remote-channel.js";
import { createRoomWakeOwner, type RoomWakeOwner } from "./room-wake.js";
import type { RoomWakeChangeV1 } from "./room-wake-project.js";

const object = (value: JsonV1): value is { readonly [key: string]: JsonV1 } => value !== null && !Array.isArray(value) && typeof value === "object";
const failure = (message: string): InvocationOutcomeV1 => ({ schema: "InvocationResultV1", status: "failed", invocationId: createHash("sha256").update(message).digest("hex"), reason: "dispatch_failed", message });
const inactiveConnections = (state: EnclavisAccountSnapshotV1["state"]): ConnectionSnapshotV1 => state === "signed_out" || state === "authorizing"
  ? { schema: "ConnectionSnapshotV1", authorityId: "enclavis", status: "empty", models: [], toolSources: [], generation: 0 }
  : { schema: "ConnectionSnapshotV1", authorityId: "enclavis", status: "degraded", models: [], toolSources: [], generation: 0, degradation: "source_unavailable" };
const inactivePage = (state: EnclavisAccountSnapshotV1["state"]): SearchPageV1 => state === "signed_out" || state === "authorizing"
  ? { schema: "SearchPageV1", status: "empty", items: [], nextCursor: null, total: 0, authorityRevision: 0 }
  : { schema: "SearchPageV1", status: "degraded", items: [], nextCursor: null, total: 0, authorityRevision: 0, degradation: "authority_unavailable" };

export interface EnclavisAuthorityAdapter {
  readonly connections: Connections;
  readonly catalogue: Catalogue;
  accountSnapshot(): EnclavisAccountSnapshotV1;
  beginSignIn(): Promise<EnclavisSignInChallengeV1>;
  signOut(): Promise<void>;
  retryRefused(): Promise<void>;
  replaceRegistrations(registrations: readonly RemoteAuthorityRegistrationV1[]): Promise<void>;
  streamModel(payload: JsonV1, onEvent: (event: JsonV1) => void, signal?: AbortSignal): Promise<JsonV1>;
  readArtifact(reference: RemoteAuthorityArtifactReferenceV1): Promise<Buffer>;
  startRoomWake(options: Omit<Parameters<typeof createRoomWakeOwner>[0], "channel" | "accountReady">): void;
  changeRoomWake(change: RoomWakeChangeV1): Promise<string | undefined>;
  close(): Promise<void>;
}

export const createEnclavisAuthorityAdapter = (account: EnclavisAccountSession, releaseId: string): EnclavisAuthorityAdapter => {
  const channel: RemoteChannel = createRemoteChannel(account, releaseId);
  let desiredRegistrations: readonly RemoteAuthorityRegistrationV1[] = [];
  let roomWake: RoomWakeOwner | undefined;
  const synchronizeRegistrations = async (): Promise<void> => channel.replaceRegistrations(account.snapshot().state === "ready" ? desiredRegistrations : []);
  const remote = async <Result>(kind: Parameters<RemoteChannel["request"]>[0], payload: JsonV1): Promise<Result> => {
    await synchronizeRegistrations();
    return channel.request(kind, payload, undefined, kind === "invocation.cancel" || kind === "artifact.cancel").then((value) => value as unknown as Result);
  };
  const connections: Connections = {
    // Shared reads degrade instead of throwing, so an Enclavis outage never reads as a local one.
    snapshot: async () => { const state = account.snapshot().state; return state !== "ready" ? inactiveConnections(state) : remote<ConnectionSnapshotV1>("connections.snapshot", { schema: "ConnectionQueryV1", authorityId: "enclavis" }).catch(() => inactiveConnections("unavailable")); },
    prepare: (command: ConnectionCommandV1): Promise<ConnectionPlanV1> => remote("connections.command", { schema: "RemoteConnectionCommandV1", operation: "prepare", command: command as unknown as JsonV1 }),
    apply: (planId: string, confirmation: OwnerConfirmationV1): Promise<ConnectionResultV1> => remote("connections.command", { schema: "RemoteConnectionCommandV1", operation: "apply", planId, confirmation: confirmation as unknown as JsonV1 }),
  };
  const catalogue: Catalogue = {
    search: async (query: SearchQueryV1): Promise<SearchPageV1> => { const state = account.snapshot().state; return state !== "ready" ? inactivePage(state) : remote<SearchPageV1>("catalogue.search", query as unknown as JsonV1).catch(() => inactivePage("unavailable")); },
    describe: (address: ResourceAddressV1, revision: number, attachmentId?: string): Promise<ResourceDescriptionV1> => remote("catalogue.describe", { schema: "RemoteCatalogueDescribeV1", address: address as unknown as JsonV1, revision, ...(attachmentId === undefined ? {} : { attachmentId }) }),
    explainPolicy: (query) => remote("catalogue.describe", { schema: "RemotePolicyExplanationRequestV1", ...query as unknown as Record<string, JsonV1> }),
    invoke: async (request: InvocationRequestV1): Promise<InvocationOutcomeV1> => {
      try { await synchronizeRegistrations(); const result = await channel.stream("invocation.start", request as unknown as JsonV1, () => undefined); return result.terminal as unknown as InvocationOutcomeV1; }
      catch (error) {
        try { return await remote<InvocationOutcomeV1>("invocation.reconcile", { schema: "RemoteInvocationReconcileRequestV1", request: request as unknown as JsonV1 }); }
        catch { return failure(error instanceof Error ? error.message : "Enclavis invocation failed"); }
      }
    },
    execute: async () => failure("Conductor programs are local and invoke hosted children through the federated catalogue"),
    resume: (request: ResumeRequestV1): Promise<InvocationOutcomeV1> => remote("invocation.resume", request as unknown as JsonV1),
    inspect: (request: InvocationInspectRequestV1): Promise<InvocationInspectionV1> => remote("invocation.inspect", request as unknown as JsonV1),
    cancel: (request) => remote("invocation.cancel", request as unknown as JsonV1),
    retry: (request) => remote("invocation.retry", request as unknown as JsonV1),
    result: (invocationId, continuationId, attachmentId) => remote("invocation.inspect", { schema: "RemoteInvocationResultRequestV1", invocationId, continuationId, attachmentId }),
  };
  return {
    connections,
    catalogue,
    accountSnapshot: () => { const snapshot = account.snapshot(); const transport = channel.snapshot(); return { ...snapshot, channel: { poolId: transport.poolId, state: transport.state, socketGeneration: transport.socketGeneration, registrations: transport.registrations, reconnects: transport.reconnects, registrationReplayCycles: transport.registrationReplayCycles, acknowledgedRegistrations: transport.acknowledgedRegistrations, ...(transport.refusal === undefined ? {} : { refusal: transport.refusal }), queue: transport.queue, stream: transport.stream, ...(transport.roundTripMs === undefined ? {} : { roundTripMs: transport.roundTripMs }) }, ...(roomWake === undefined ? {} : { roomWake: roomWake.snapshot() }) }; },
    beginSignIn: () => account.beginSignIn(),
    signOut: () => channel.signOut(),
    retryRefused: () => channel.retryRefused(),
    replaceRegistrations: async (registrations) => { desiredRegistrations = [...registrations]; await synchronizeRegistrations(); },
    streamModel: async (payload, onEvent, signal) => {
      try { await synchronizeRegistrations(); return (await channel.stream("invocation.start", payload, onEvent, signal)).terminal; }
      catch (error) {
        if (signal?.aborted === true) throw error;
        return remote("invocation.reconcile", { schema: "RemoteInvocationReconcileRequestV1", request: payload });
      }
    },
    readArtifact: async (reference) => {
      const chunks: Buffer[] = []; let size = 0;
      await synchronizeRegistrations();
      await channel.stream("artifact.open", reference as unknown as JsonV1, (event) => { if (!object(event) || typeof event.contentBase64 !== "string") throw new Error("Enclavis artifact chunk is invalid"); const chunk = Buffer.from(event.contentBase64, "base64"); size += chunk.length; if (size > reference.size || size > 16 * 1024 * 1024) throw new Error("Enclavis artifact exceeded its declared bound"); chunks.push(chunk); });
      const bytes = Buffer.concat(chunks); if (bytes.length !== reference.size || createHash("sha256").update(bytes).digest("hex") !== reference.sha256) throw new Error("Enclavis artifact digest did not match its reference"); return bytes;
    },
    startRoomWake: (options) => { roomWake ??= createRoomWakeOwner({ ...options, channel, accountReady: () => account.snapshot().state === "ready" }); },
    changeRoomWake: async (change) => roomWake === undefined ? "Room wake is not running on this Mac." : roomWake.change(change),
    close: async () => { roomWake?.close(); await channel.close(); await account.close(); },
  };
};
