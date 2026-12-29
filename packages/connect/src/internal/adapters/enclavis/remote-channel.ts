import { createHash, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { connect as connectTls, type ConnectionOptions, type TLSSocket } from "node:tls";
import WebSocket, { type ClientOptions } from "ws";
import { roomWakeBindingCapabilityV1 } from "@enclavis/connect-sdk/contracts";
import { catalogueServeCapabilityV1, catalogueServeKindsV1, decodeRemoteAuthorityServerEnvelopeV1, encodeRemoteAuthorityClientEnvelopeV1, invocationInputCapabilityV1, remoteAuthorityCapabilitiesV1, remoteAuthorityContractDigestV1, remoteAuthorityProtocolVersionV1, roomWakeCancelCapabilityV1, roomWakeCapabilityV1, webhookDeliveryCapabilityV1, roomWakeDeviceCapabilityV1, roomWakeLevelsCapabilityV1, roomWakeOutcomeCapabilityV1, roomWakeProjectCapabilityV1, roomWakeStageCapabilityV1, roomWakeLandedCapabilityV1, roomWakeWorksCapabilityV1, roomWakeDecideCapabilityV1, roomWakeDiffCapabilityV1, type CatalogueServeKindV1, type RemoteAuthorityClientEnvelopeV1, type RemoteAuthorityInvocationInputLimitsV1, type RemoteAuthorityRequestKindV1, type RemoteAuthorityRegistrationV1, type RemoteAuthorityServerEnvelopeV1, type RemoteAuthorityStreamEventV1 } from "@enclavis/connect-sdk/contracts";
import type { JsonV1 } from "@enclavis/connect-sdk/contracts";
import type { EnclavisAccountSession } from "./account-session.js";
import { pressKeyOf } from "./press.js";
import { openAttemptMs, stepClock } from "../../upstream/http-request.js";
import { onWake } from "../../wake-clock.js";

export type RemoteChannelStateV1 = "idle" | "connecting" | "handshaking" | "replaying" | "ready" | "refreshing_auth" | "reauth_required" | "reconnecting" | "draining" | "closed";
export interface RemoteChannelSnapshotV1 { readonly schema: "RemoteChannelSnapshotV1"; readonly poolId: string; readonly state: RemoteChannelStateV1; readonly socketGeneration: number; readonly registrations: number; readonly reconnects: number; readonly registrationReplayCycles: number; readonly acknowledgedRegistrations: number; readonly refusal?: RemoteRegistrationRefusalV1; readonly queue: { readonly ordinaryDepth: number; readonly priorityDepth: number; readonly inflight: number; readonly ordinaryHighWaterMark: number; readonly priorityHighWaterMark: number; readonly inflightHighWaterMark: number; readonly completedRequests: number }; readonly stream: { readonly replayCycles: number; readonly replayedFrames: number; readonly deliveredSequenceTotal: number; readonly deliveredEvents: number; readonly deliveredTerminals: number; readonly contiguousFrames: number; readonly observedSequenceGaps: number; readonly digestChain: string }; readonly roundTripMs?: number }
/** Enclavis answered a registration with a refusal. Connect keeps it out until sign in changes or the owner asks again. */
export interface RemoteRegistrationRefusalV1 { readonly code: string; readonly registrations: number; readonly attachmentIds: readonly string[] }
export interface RemoteStreamResultV1 { readonly streamId: string; readonly terminal: JsonV1 }
/** What the current socket's handshake allows: every message stays within maximumFrameBytes; input is set only when invocation-input.v1 was granted. */
export interface RemoteChannelLimitsV1 { readonly maximumFrameBytes: number; readonly input?: RemoteAuthorityInvocationInputLimitsV1 }
/** Enclavis refused one request, or Connect did before sending it. The socket stays up; the message is Connect's own words. */
export class RemoteRefusalError extends Error { constructor(readonly code: string, message: string) { super(message); } }
type Waiter = { readonly generation: number; readonly resolve: (value: JsonV1) => void; readonly reject: (error: Error) => void; readonly timer: NodeJS.Timeout };
type Stream = { generation: number; readonly streamId: string; readonly cancelKind: "invocation.cancel" | "artifact.cancel"; lastSequence: number; readonly digests: Map<number, string>; readonly onEvent: (value: JsonV1) => void; readonly resolve: (value: RemoteStreamResultV1) => void; readonly reject: (error: Error) => void };
type Queued = { readonly generation: number; readonly requestId: string; readonly bytes: string };

export interface RemoteChannel {
  snapshot(): RemoteChannelSnapshotV1;
  acquireLease(): () => void;
  replaceRegistrations(registrations: readonly RemoteAuthorityRegistrationV1[]): Promise<void>;
  request(kind: RemoteAuthorityRequestKindV1, payload: JsonV1, timeoutMs?: number, priority?: boolean, expectedGeneration?: number): Promise<JsonV1>;
  roomLive(expectedGeneration: number): boolean;
  /** opened runs once Enclavis has answered the open, whatever the answer. */
  stream(kind: "invocation.start" | "stream.replay" | "artifact.open", payload: JsonV1, onEvent: (value: JsonV1) => void, signal?: AbortSignal, opened?: () => void): Promise<RemoteStreamResultV1>;
  /** The limits of the ready socket, after connecting if needed. */
  limits(): Promise<RemoteChannelLimitsV1>;
  /** Declares refused registrations again, once, because the owner asked. */
  retryRefused(): Promise<void>;
  /** The registrations Enclavis refused with this code, as they were declared. */
  refusedRegistrations(code: string): readonly RemoteAuthorityRegistrationV1[];
  /** Enclavis refused a call this agent made: it is taken out and waits, as if its declaration had been refused. */
  refuse(attachmentId: string, code: string): void;
  /** Drops the socket so the next one carries the new sign in; the old one still speaks for the old session family. */
  reconnect(): void;
  signOut(): Promise<void>;
  close(): Promise<void>;
  /** True when the current socket's handshake negotiated this optional capability. */
  negotiated(capability: string): boolean;
  /** Room wake hears each opted in handshake and each server pushed offer and cancel. */
  onRoomWake(handler: RoomWakeChannelHandlerV1): void;
  /** Answers what Enclavis asks of this Mac's catalogue. The capability is asked for only once a handler is set. */
  onServe(handler: CatalogueServeHandlerV1): void;
  /** Answers each webhook call Enclavis forwards. The capability is asked for only once a handler is set. */
  onWebhook(handler: WebhookDeliveryHandlerV1): void;
  /** Runs each time a socket becomes ready. */
  onReady(handler: () => void): void;
  /** Runs each time Enclavis acknowledges one attachment's registration. */
  onAcknowledged(handler: (attachmentId: string) => void): void;
}
/** Takes one WebhookDeliveryV1 Enclavis pushed; the handler sends its webhook.result itself. */
export type WebhookDeliveryHandlerV1 = (payload: JsonV1) => Promise<void>;
export interface RoomWakeChannelHandlerV1 { ready(): void; lost(generation: number): void; offer(payload: JsonV1): void; cancel(payload: JsonV1): void; lower(payload: JsonV1): void; decide(payload: JsonV1): void }
/** One answer per ask. It must always settle with the kind's own shape; the signal ends when the socket that asked is gone. */
/** pressKey is the key of the socket the ask came on, so a press checks against that socket alone. */
export type CatalogueServeHandlerV1 = (kind: CatalogueServeKindV1, payload: JsonV1, signal: AbortSignal, pressKey: Buffer | undefined) => Promise<JsonV1>;
const serveKinds: ReadonlySet<string> = new Set(catalogueServeKindsV1);

const maximumQueue = 256;
const maximumPriorityQueue = 32;
const maximumWaiters = 256;
const maximumStreamDigests = 1024;
const requestTimeoutMs = 30_000;
const stabilityWindowMs = 30_000;
const baseReconnectMs = 250;
const maximumReconnectMs = 15_000;
const maximumIdleMs = 90_000;
const maximumEarlyPushes = 16;
// A server that refuses an optional capability gets the next smaller set; the full set is asked
// again on the first connect after an hour.
const optionalCapabilityTiers: readonly (readonly string[])[] = [[roomWakeCapabilityV1, roomWakeCancelCapabilityV1, roomWakeProjectCapabilityV1, roomWakeDeviceCapabilityV1, roomWakeOutcomeCapabilityV1, roomWakeLevelsCapabilityV1, roomWakeWorksCapabilityV1, roomWakeStageCapabilityV1, roomWakeLandedCapabilityV1, catalogueServeCapabilityV1, invocationInputCapabilityV1, webhookDeliveryCapabilityV1, roomWakeDiffCapabilityV1, roomWakeDecideCapabilityV1], [roomWakeCapabilityV1, roomWakeCancelCapabilityV1, roomWakeProjectCapabilityV1, roomWakeDeviceCapabilityV1, roomWakeOutcomeCapabilityV1, roomWakeLevelsCapabilityV1, roomWakeWorksCapabilityV1, roomWakeStageCapabilityV1, roomWakeLandedCapabilityV1, catalogueServeCapabilityV1, invocationInputCapabilityV1, webhookDeliveryCapabilityV1, roomWakeDiffCapabilityV1], [roomWakeCapabilityV1, roomWakeCancelCapabilityV1, roomWakeProjectCapabilityV1, roomWakeDeviceCapabilityV1, roomWakeOutcomeCapabilityV1, roomWakeLevelsCapabilityV1, roomWakeWorksCapabilityV1, roomWakeStageCapabilityV1, roomWakeLandedCapabilityV1, catalogueServeCapabilityV1, invocationInputCapabilityV1, webhookDeliveryCapabilityV1], [roomWakeCapabilityV1, roomWakeCancelCapabilityV1, roomWakeProjectCapabilityV1, roomWakeDeviceCapabilityV1, roomWakeOutcomeCapabilityV1, roomWakeLevelsCapabilityV1, roomWakeWorksCapabilityV1, roomWakeStageCapabilityV1, roomWakeLandedCapabilityV1, catalogueServeCapabilityV1, invocationInputCapabilityV1], [roomWakeCapabilityV1, roomWakeCancelCapabilityV1, roomWakeProjectCapabilityV1, roomWakeDeviceCapabilityV1, roomWakeOutcomeCapabilityV1, roomWakeLevelsCapabilityV1, roomWakeWorksCapabilityV1, roomWakeStageCapabilityV1, roomWakeLandedCapabilityV1, catalogueServeCapabilityV1], [roomWakeCapabilityV1, roomWakeCancelCapabilityV1, roomWakeProjectCapabilityV1, roomWakeDeviceCapabilityV1, roomWakeOutcomeCapabilityV1, roomWakeLevelsCapabilityV1, roomWakeWorksCapabilityV1, roomWakeStageCapabilityV1, roomWakeLandedCapabilityV1], [roomWakeCapabilityV1, roomWakeCancelCapabilityV1, roomWakeProjectCapabilityV1, roomWakeDeviceCapabilityV1, roomWakeOutcomeCapabilityV1, roomWakeLevelsCapabilityV1, roomWakeWorksCapabilityV1, roomWakeStageCapabilityV1], [roomWakeCapabilityV1, roomWakeCancelCapabilityV1, roomWakeProjectCapabilityV1, roomWakeDeviceCapabilityV1, roomWakeOutcomeCapabilityV1, roomWakeLevelsCapabilityV1], [roomWakeCapabilityV1, roomWakeCancelCapabilityV1, roomWakeProjectCapabilityV1, roomWakeDeviceCapabilityV1, roomWakeOutcomeCapabilityV1], [roomWakeCapabilityV1, roomWakeCancelCapabilityV1, roomWakeProjectCapabilityV1, roomWakeDeviceCapabilityV1], [roomWakeCapabilityV1, roomWakeCancelCapabilityV1, roomWakeProjectCapabilityV1], [roomWakeCapabilityV1, roomWakeCancelCapabilityV1], [roomWakeCapabilityV1], []];
const wakeTiers = [[...optionalCapabilityTiers[0]!, roomWakeBindingCapabilityV1], ...optionalCapabilityTiers];
const optionalCapabilityRetryMs = 60 * 60_000;
const defaultFrameBytes = 256 * 1024;
const sizeWords = (bytes: number): string => bytes % (1024 * 1024) === 0 ? `${bytes / (1024 * 1024)} MiB` : `${Math.floor(bytes / 1024)} KiB`;
const positive = (value: JsonV1 | undefined): value is number => Number.isSafeInteger(value) && Number(value) > 0;
class RemoteStreamReplayUnavailableError extends Error {}
class RemoteRegistrationRefusedError extends Error {}
const increment = (value: number): number => Math.min(Number.MAX_SAFE_INTEGER, value + 1);
const add = (left: number, right: number): number => Math.min(Number.MAX_SAFE_INTEGER, left + right);
const asText = (data: WebSocket.RawData): string | undefined => typeof data === "string" ? data : Buffer.isBuffer(data) ? data.toString("utf8") : Array.isArray(data) ? Buffer.concat(data).toString("utf8") : data instanceof ArrayBuffer ? Buffer.from(data).toString("utf8") : undefined;
const object = (value: JsonV1): value is { readonly [key: string]: JsonV1 } => value !== null && !Array.isArray(value) && typeof value === "object";
const errorMessage = (payload: JsonV1): string => object(payload) && typeof payload.message === "string" ? payload.message : "Enclavis remote authority request failed";
const registrationKey = (value: RemoteAuthorityRegistrationV1): string => [value.attachmentId, value.attachmentGeneration, value.toolkitId, value.toolkitGeneration].join("\u0000");
const deploymentSocketUrl = (deployment: string): string => {
  const url = new URL(deployment); url.protocol = url.protocol === "https:" ? "wss:" : "ws:"; url.pathname = `${url.pathname.replace(/\/$/, "")}/v1/connect/remote-authority`; url.search = ""; url.hash = ""; return url.toString();
};

/**
 * Opens the socket as ws does, server name from the host, and logs a slow
 * lookup, connect or TLS step. Measured: ws's own clock let a silent TLS
 * handshake hold the channel for 60 s, so opening gets the outbound open clock
 * and the channel's reconnect makes the next try.
 */
const timedTlsConnect = (options: ConnectionOptions): TLSSocket => {
  const host = options.host ?? "";
  const socket = connectTls({ ...options, path: undefined, servername: options.servername ?? (isIP(host) === 0 ? host : "") });
  const steps = stepClock(host);
  steps.watch(socket);
  setTimeout(() => { if (steps.phase !== "request_written") socket.destroy(Object.assign(new Error("Enclavis did not open a connection in time"), { code: "open_timeout" })); }, openAttemptMs).unref();
  socket.once("secureConnect", () => steps.noteSlow("opened"));
  socket.once("close", () => { if (steps.phase !== "request_written") steps.noteSlow("failed"); });
  return socket;
};

export const createRemoteChannel = (account: EnclavisAccountSession, releaseId: string): RemoteChannel => {
  const poolId = randomBytes(16).toString("base64url");
  let state: RemoteChannelStateV1 = "idle";
  let generation = 0;
  let socket: WebSocket | undefined;
  let connectFlight: Promise<void> | undefined;
  let reconnectTimer: NodeJS.Timeout | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  let woke: (() => void) | undefined;
  let stableTimer: NodeJS.Timeout | undefined;
  let reconnectAttempts = 0;
  let reconnects = 0;
  let roundTripMs: number | undefined;
  let leases = 0;
  let negotiatedInflight = 64;
  let negotiatedHeartbeatMs = 15_000;
  let refreshing = false;
  let closed = false;
  let registrationReplayCycles = 0;
  let acknowledgedRegistrations = 0;
  let ordinaryHighWaterMark = 0;
  let priorityHighWaterMark = 0;
  let inflightHighWaterMark = 0;
  let completedRequests = 0;
  let streamReplayCycles = 0;
  let replayedStreamFrames = 0;
  let deliveredSequenceTotal = 0;
  let deliveredStreamEvents = 0;
  let deliveredStreamTerminals = 0;
  let contiguousStreamFrames = 0;
  let observedStreamGaps = 0;
  let streamDigestChain = createHash("sha256").update(poolId).digest("hex");
  const ordinary: Queued[] = [];
  const priority: Queued[] = [];
  const waiters = new Map<string, Waiter>();
  const streams = new Map<string, Stream>();
  let registrations = new Map<string, RemoteAuthorityRegistrationV1>();
  // A refusal is an answer, not an outage: the socket stays up, the registration stays out, and it
  // is asked again only when sign in changes or the owner retries.
  const refused = new Map<string, string>();
  let refusedSession = "";
  let retryAt = 0;
  let retrying: Promise<void> | undefined;
  let roomWake: RoomWakeChannelHandlerV1 | undefined;
  let serveHandler: CatalogueServeHandlerV1 | undefined;
  let pressKey: Buffer | undefined;
  let webhookHandler: WebhookDeliveryHandlerV1 | undefined;
  let readyHandler = (): void => undefined;
  let acknowledgedHandler = (_attachmentId: string): void => undefined;
  // What Enclavis asked of this Mac and has not had answered. A closed socket ends each one; its answer is never sent.
  const serving = new Map<string, { readonly generation: number; readonly controller: AbortController }>();
  let capabilityTier = 0;
  let capabilityRetryAt = 0;
  // The tier the last ready connection used. A refused top tier after a ready connection drops straight back to it, so an old Enclavis costs one extra handshake an hour.
  let readyTier: number | undefined;
  // A handshake refused for its optional capabilities is asked again at once with the smaller set, so an old Enclavis never waits on backoff.
  let tierLowered = false;
  let negotiated = new Set<string>();
  let limits: RemoteChannelLimitsV1 = { maximumFrameBytes: defaultFrameBytes };
  let lastFrameAt = 0;
  let pingPending = false;
  let pingFailures = 0;
  // Enclavis may push as soon as it answers the handshake; pushes that land before ready wait for it.
  let early: RemoteAuthorityServerEnvelopeV1[] = [];
  // What the current socket last asked and the protocol.error code Enclavis last sent on it, for the close line.
  let lastRequestKind: string | undefined;
  let protocolErrorCode: string | undefined;
  const applyCancel = (cancel: JsonV1): void => {
    if (!negotiated.has(roomWakeCapabilityV1) || !negotiated.has(roomWakeCancelCapabilityV1) ||
        !object(cancel) || cancel.schema !== "RoomWakeCancelV1" || typeof cancel.wakeId !== "string") return;
    early = early.filter(frame => frame.kind !== "wake.offer" || !object(frame.payload) || frame.payload.wakeId !== cancel.wakeId);
    roomWake?.cancel(cancel);
  };

  const observeQueue = (): void => {
    ordinaryHighWaterMark = Math.max(ordinaryHighWaterMark, ordinary.length);
    priorityHighWaterMark = Math.max(priorityHighWaterMark, priority.length);
    inflightHighWaterMark = Math.max(inflightHighWaterMark, waiters.size + streams.size);
  };
  const snapshot = (): RemoteChannelSnapshotV1 => ({ schema: "RemoteChannelSnapshotV1", poolId, state, socketGeneration: generation, registrations: registrations.size, reconnects, registrationReplayCycles, acknowledgedRegistrations, ...(refused.size === 0 ? {} : { refusal: { code: [...refused.values()][0]!, registrations: refused.size, attachmentIds: [...new Set([...refused.keys()].flatMap((key) => registrations.get(key)?.attachmentId ?? []))] } }), queue: { ordinaryDepth: ordinary.length, priorityDepth: priority.length, inflight: waiters.size + streams.size, ordinaryHighWaterMark, priorityHighWaterMark, inflightHighWaterMark, completedRequests }, stream: { replayCycles: streamReplayCycles, replayedFrames: replayedStreamFrames, deliveredSequenceTotal, deliveredEvents: deliveredStreamEvents, deliveredTerminals: deliveredStreamTerminals, contiguousFrames: contiguousStreamFrames, observedSequenceGaps: observedStreamGaps, digestChain: streamDigestChain }, ...(roundTripMs === undefined ? {} : { roundTripMs }) });
  const rejectGeneration = (actorGeneration: number, error: Error, preserveStreams = false): void => {
    roomWake?.lost(actorGeneration);
    for (const [id, waiter] of waiters) if (waiter.generation === actorGeneration) { waiters.delete(id); clearTimeout(waiter.timer); waiter.reject(error); }
    if (!preserveStreams) for (const [id, stream] of streams) if (stream.generation === actorGeneration) { streams.delete(id); stream.reject(error); }
    for (let index = ordinary.length - 1; index >= 0; index -= 1) if (ordinary[index]?.generation === actorGeneration) ordinary.splice(index, 1);
    for (let index = priority.length - 1; index >= 0; index -= 1) if (priority[index]?.generation === actorGeneration) priority.splice(index, 1);
    for (const [id, open] of serving) if (open.generation === actorGeneration) { serving.delete(id); open.controller.abort(); }
  };
  const stopClocks = (): void => { woke?.(); woke = undefined; if (heartbeat) clearInterval(heartbeat); if (stableTimer) clearTimeout(stableTimer); heartbeat = undefined; stableTimer = undefined; };
  const flush = (): void => {
    if (state !== "ready" && state !== "replaying" || socket?.readyState !== WebSocket.OPEN) return;
    // Liveness and cancellation never wait behind ordinary saturated work.
    while (priority.length > 0) { const next = priority.shift()!; if (next.generation === generation) socket.send(next.bytes); }
    while (ordinary.length > 0) {
      const sentInflight = waiters.size + streams.size - ordinary.length;
      if (sentInflight >= negotiatedInflight) return;
      const next = ordinary.shift()!;
      if (next.generation === generation) socket.send(next.bytes);
    }
  };
  const enqueue = (frame: RemoteAuthorityClientEnvelopeV1, important: boolean): void => {
    const queue = important ? priority : ordinary;
    const limit = important ? maximumPriorityQueue : maximumQueue;
    if (queue.length >= limit) throw new Error(important ? "Enclavis priority queue is full" : "Enclavis request queue is full");
    // Enclavis closes the socket on a message over its frame size, which would end every other call on it, so Connect never sends one.
    const bytes = encodeRemoteAuthorityClientEnvelopeV1(frame);
    if (Buffer.byteLength(bytes) > limits.maximumFrameBytes) throw new RemoteRefusalError("frame_too_large", `Enclavis accepts messages up to ${sizeWords(limits.maximumFrameBytes)}.`);
    queue.push({ generation: frame.socketGeneration, requestId: frame.requestId, bytes }); observeQueue(); flush();
  };
  // A request that timed out while still queued is never sent, so it neither holds a slot nor skews the in flight count.
  const unqueue = (requestId: string): void => { for (const queue of [ordinary, priority]) { const index = queue.findIndex((entry) => entry.requestId === requestId); if (index >= 0) queue.splice(index, 1); } };
  const frame = (kind: RemoteAuthorityRequestKindV1, payload: JsonV1, requestId = randomBytes(24).toString("base64url")): RemoteAuthorityClientEnvelopeV1 => ({ schema: "RemoteAuthorityClientEnvelopeV1", protocolVersion: remoteAuthorityProtocolVersionV1, socketGeneration: generation, requestId, kind, payload });
  const exchangeReady = (kind: RemoteAuthorityRequestKindV1, payload: JsonV1, timeout = requestTimeoutMs, important = false): Promise<JsonV1> => {
    if (waiters.size >= maximumWaiters) return Promise.reject(new Error("Enclavis has too many requests in flight"));
    const requestId = randomBytes(24).toString("base64url"); const actorGeneration = generation; lastRequestKind = kind;
    return new Promise<JsonV1>((resolve, reject) => {
      const timer = setTimeout(() => { const current = waiters.get(requestId); if (current?.generation !== actorGeneration) return; waiters.delete(requestId); unqueue(requestId); reject(new Error("Enclavis remote authority request timed out")); flush(); }, timeout); timer.unref();
      waiters.set(requestId, { generation: actorGeneration, resolve, reject, timer }); observeQueue();
      try { enqueue(frame(kind, payload, requestId), important); } catch (error) { waiters.delete(requestId); clearTimeout(timer); reject(error); }
    });
  };
  const declareRegistration = async (registration: RemoteAuthorityRegistrationV1): Promise<void> => {
    const acknowledgement = await exchangeReady("registration.declare", registration as unknown as JsonV1, requestTimeoutMs, state === "replaying");
    if (object(acknowledgement) && acknowledgement.schema === "RemoteAuthorityErrorV1" && acknowledgement.status === "error") throw new RemoteRegistrationRefusedError(errorMessage(acknowledgement).slice(0, 120));
    if (!object(acknowledgement) || acknowledgement.schema !== "RemoteAuthorityRegistrationResultV1" || acknowledgement.attachmentId !== registration.attachmentId || !Number.isSafeInteger(acknowledgement.referenceCount) || Number(acknowledgement.referenceCount) < 1) throw new Error("Enclavis did not acknowledge remote registration");
    acknowledgedRegistrations = increment(acknowledgedRegistrations);
  };
  /** True when Enclavis declared it; false when Enclavis refused it. Any other failure throws. */
  const declareOrRefuse = async (key: string, registration: RemoteAuthorityRegistrationV1): Promise<boolean> => {
    try {
      await declareRegistration(registration);
      if (refused.has(key)) {
        if (state === "replaying") throw new Error("Registration refused during replay");
        return false;
      }
      console.error(JSON.stringify({ event: "remote_registration_acknowledged", refused: refused.size }));
      acknowledgedHandler(registration.attachmentId);
      return true;
    }
    catch (error) {
      if (!(error instanceof RemoteRegistrationRefusedError)) throw error;
      refused.set(key, error.message);
      console.error(JSON.stringify({ event: "remote_registration_refused", code: error.message, refused: refused.size }));
      return false;
    }
  };
  const replayRegistrations = async (): Promise<Set<string>> => {
    state = "replaying";
    const declared = new Set<string>();
    for (const [key, registration] of registrations) if (!refused.has(key) && await declareOrRefuse(key, registration)) declared.add(key);
    registrationReplayCycles = increment(registrationReplayCycles);
    return declared;
  };
  const replayStream = async (active: Stream): Promise<void> => {
    const replay = await exchangeReady("stream.replay", { schema: "RemoteAuthorityStreamReplayRequestV1", streamId: active.streamId, afterSequence: active.lastSequence }, requestTimeoutMs, true);
    if (object(replay) && replay.schema === "RemoteAuthorityErrorV1" && replay.status === "error") throw new RemoteStreamReplayUnavailableError(errorMessage(replay));
    if (!object(replay) || replay.schema !== "RemoteAuthorityStreamReplayResultV1" || replay.streamId !== active.streamId || !Number.isSafeInteger(replay.replayed) || Number(replay.replayed) < 0 || typeof replay.terminal !== "boolean") throw new Error("Enclavis did not acknowledge stream replay");
    streamReplayCycles = increment(streamReplayCycles);
    replayedStreamFrames = add(replayedStreamFrames, Number(replay.replayed));
  };
  const replayStreams = async (): Promise<void> => {
    for (const active of streams.values()) {
      active.generation = generation;
      try { await replayStream(active); }
      catch (error) {
        if (!(error instanceof RemoteStreamReplayUnavailableError)) throw error;
        streams.delete(active.streamId); active.reject(error);
        console.error(JSON.stringify({ event: "remote_stream_replay_unavailable", socketGeneration: generation }));
      }
    }
  };
  const startHeartbeat = (): void => {
    stopClocks();
    lastFrameAt = Date.now(); pingPending = false; pingFailures = 0;
    // A busy server answers late but still answers. Only silence for three beats, or three failed pings in a row, ends the socket.
    const idleLimitMs = Math.min(maximumIdleMs, 3 * negotiatedHeartbeatMs); const actorGeneration = generation;
    const beat = (): void => {
      if (state !== "ready") return;
      if (Date.now() - lastFrameAt > idleLimitMs) { socket?.terminate(); return; }
      if (pingPending) return;
      const sentAt = Date.now(); pingPending = true;
      void exchangeReady("ping", { schema: "RemoteAuthorityPingV1", sentAt }, idleLimitMs, true)
        .then(() => { roundTripMs = Date.now() - sentAt; pingFailures = 0; }, () => { if (actorGeneration === generation && (pingFailures += 1) >= 3) socket?.terminate(); })
        .finally(() => { if (actorGeneration === generation) pingPending = false; });
    };
    // After a wake the socket checks itself at once, not a beat later.
    heartbeat = setInterval(beat, negotiatedHeartbeatMs); woke = onWake(beat);
    heartbeat.unref(); stableTimer = setTimeout(() => { reconnectAttempts = 0; }, stabilityWindowMs); stableTimer.unref();
  };
  const scheduleReconnect = (): void => {
    if (closed) return;
    const accountState = account.snapshot().state;
    if (accountState === "reauth_required") { state = "reauth_required"; return; }
    if (accountState !== "ready") { state = "idle"; return; }
    const unused = leases === 0 && registrations.size === 0 && streams.size === 0;
    // A reconnect already set keeps its time, but the state still says the socket is gone.
    if (reconnectTimer !== undefined) { state = unused ? "idle" : "reconnecting"; return; }
    // Every failed attempt pushes the next one out, so a page that polls cannot turn backoff into a loop.
    const cap = Math.min(maximumReconnectMs, baseReconnectMs * 2 ** Math.min(reconnectAttempts, 8)); reconnectAttempts += 1;
    const delay = Math.floor(Math.random() * cap); retryAt = Date.now() + delay;
    if (unused) { state = "idle"; return; }
    state = "reconnecting"; reconnects += 1;
    reconnectTimer = setTimeout(() => { reconnectTimer = undefined; retryAt = 0; void ensureReady().catch(() => undefined); }, delay); reconnectTimer.unref();
  };
  const onClose = (actorGeneration: number): void => {
    if (actorGeneration !== generation) return;
    stopClocks(); socket = undefined; connectFlight = undefined;
    rejectGeneration(actorGeneration, new Error("Enclavis remote authority connection closed"), true);
    scheduleReconnect();
  };
  const push = (incoming: RemoteAuthorityServerEnvelopeV1): void => {
    if (incoming.kind === "wake.offer") roomWake?.offer(incoming.payload);
    else if (negotiated.has(roomWakeLevelsCapabilityV1)) roomWake?.lower(incoming.payload);
  };
  const serve = (actorGeneration: number, kind: CatalogueServeKindV1, requestId: string, payload: JsonV1, handler: CatalogueServeHandlerV1): void => {
    const controller = new AbortController(); serving.set(requestId, { generation: actorGeneration, controller });
    void handler(kind, payload, controller.signal, pressKey).catch(() => undefined).then((answer) => {
      if (serving.get(requestId)?.controller !== controller) return;
      serving.delete(requestId);
      if (answer === undefined || actorGeneration !== generation || socket?.readyState !== WebSocket.OPEN) return;
      socket.send(encodeRemoteAuthorityClientEnvelopeV1(frame("response", answer, requestId)));
    });
  };
  const onMessage = (actorGeneration: number, raw: WebSocket.RawData): void => {
    if (actorGeneration !== generation) return;
    lastFrameAt = Date.now();
    const text = asText(raw); const incoming = text === undefined ? undefined : decodeRemoteAuthorityServerEnvelopeV1(text);
    // Before the handshake a server does not know this socket's generation and stamps its protocol.error 1.
    if (incoming === undefined || (incoming.socketGeneration !== actorGeneration && !(state === "handshaking" && incoming.kind === "protocol.error"))) { socket?.close(1002, "invalid remote authority frame"); return; }
    if (incoming.kind === "auth.required") { if (!refreshing) { refreshing = true; state = "refreshing_auth"; roomWake?.lost(actorGeneration); void account.accessToken(true).then((token) => { refreshing = false; if (token === undefined) { state = "reauth_required"; socket?.close(1000, "reauth required"); } else socket?.close(4001, "refresh authentication"); }); } return; }
    if (incoming.kind === "protocol.error") {
      const message = errorMessage(incoming.payload); protocolErrorCode = object(incoming.payload) && typeof incoming.payload.code === "string" ? incoming.payload.code.slice(0, 64) : "none";
      if (state === "handshaking" && message.includes("capabilities") && capabilityTier < wakeTiers.length - 1) {
        capabilityTier = readyTier !== undefined && capabilityTier < readyTier ? readyTier : capabilityTier + 1; capabilityRetryAt = Date.now() + optionalCapabilityRetryMs; tierLowered = true;
        console.error(JSON.stringify({ event: "remote_capabilities_refused", retryWith: wakeTiers[capabilityTier] }));
      }
      socket?.close(1002, message.slice(0, 120)); return;
    }
    if (incoming.kind === "stream.event" || incoming.kind === "stream.terminal") {
      if (!object(incoming.payload) || typeof incoming.payload.streamId !== "string" || !Number.isSafeInteger(incoming.payload.sequence) || typeof incoming.payload.digest !== "string" || !/^[a-f0-9]{64}$/.test(incoming.payload.digest)) { socket?.close(1002, "invalid stream frame"); return; }
      const active = streams.get(incoming.payload.streamId); if (active === undefined || active.generation !== actorGeneration) return;
      const payload = incoming.payload.payload as JsonV1;
      const contentDigest = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
      if (contentDigest !== incoming.payload.digest) { socket?.close(1002, "stream payload digest mismatch"); return; }
      const sequence = Number(incoming.payload.sequence); const prior = active.digests.get(sequence);
      if (prior !== undefined) { if (prior !== incoming.payload.digest) socket?.close(1002, "stream digest conflict"); return; }
      if (sequence !== active.lastSequence + 1) { observedStreamGaps = increment(observedStreamGaps); void replayStream(active).catch(() => socket?.terminate()); return; }
      active.lastSequence = sequence; active.digests.set(sequence, incoming.payload.digest); while (active.digests.size > maximumStreamDigests) active.digests.delete(active.digests.keys().next().value!);
      deliveredSequenceTotal = add(deliveredSequenceTotal, sequence); contiguousStreamFrames = increment(contiguousStreamFrames);
      streamDigestChain = createHash("sha256").update(streamDigestChain).update("\u0000").update(String(sequence)).update("\u0000").update(incoming.payload.digest).update("\u0000").update(incoming.kind).digest("hex");
      if (incoming.kind === "stream.terminal") { deliveredStreamTerminals = increment(deliveredStreamTerminals); streams.delete(incoming.payload.streamId); active.resolve({ streamId: incoming.payload.streamId, terminal: payload }); flush(); }
      else {
        deliveredStreamEvents = increment(deliveredStreamEvents);
        try { active.onEvent(payload); }
        catch (error) {
          streams.delete(incoming.payload.streamId);
          active.reject(error instanceof Error ? error : new Error("Enclavis stream consumer refused an event"));
          void exchangeReady(active.cancelKind, { schema: "RemoteAuthorityStreamCancelV1", streamId: incoming.payload.streamId }, requestTimeoutMs, true).catch(() => undefined);
          flush();
        }
      }
      return;
    }
    if (incoming.kind === "wake.cancel") {
      if (closed || socket?.readyState !== WebSocket.OPEN) return;
      if (state === "replaying" || state === "ready") applyCancel(incoming.payload);
      else if (state === "handshaking" && early.length < maximumEarlyPushes) early.push(incoming);
      else socket.terminate();
      return;
    }
    if (incoming.kind === "wake.offer" || incoming.kind === "levels.lower") {
      if (state === "ready") push(incoming);
      else if (early.length < maximumEarlyPushes) early.push(incoming);
      else { early = []; socket?.terminate(); }
      return;
    }
    // A decide this socket never agreed to is dropped unread, with one line saying why.
    if (incoming.kind === "wake.decide") {
      const why = state !== "ready" ? "not_ready" : !negotiated.has(roomWakeDecideCapabilityV1) ? "not_negotiated" : roomWake === undefined ? "no_handler" : undefined;
      if (why === undefined) roomWake?.decide(incoming.payload); else console.error(JSON.stringify({ event: "room_wake_decide_ignored", why }));
      return;
    }
    if (serveKinds.has(incoming.kind)) {
      // An ask this socket never agreed to, or one with no request to answer, breaks the protocol.
      if (!negotiated.has(catalogueServeCapabilityV1) || serveHandler === undefined || incoming.requestId === undefined || serving.has(incoming.requestId)) { socket?.close(1002, "unexpected catalogue serve frame"); return; }
      serve(actorGeneration, incoming.kind as CatalogueServeKindV1, incoming.requestId, incoming.payload, serveHandler); return;
    }
    // Enclavis pushes a held call right after the handshake, so one may come before this socket is ready; its answer waits for ready.
    if (incoming.kind === "webhook.deliver") {
      if (webhookHandler === undefined || state === "ready" && !negotiated.has(webhookDeliveryCapabilityV1)) { socket?.close(1002, "unexpected webhook frame"); return; }
      void webhookHandler(incoming.payload).catch(() => undefined); return;
    }
    if (incoming.requestId !== undefined) {
      const waiter = waiters.get(incoming.requestId); if (waiter === undefined || waiter.generation !== actorGeneration) return;
      waiters.delete(incoming.requestId); clearTimeout(waiter.timer); completedRequests = increment(completedRequests);
      if (incoming.kind === "overload") waiter.reject(new Error(errorMessage(incoming.payload))); else waiter.resolve(incoming.payload);
      flush();
    }
  };
  const connect = async (): Promise<void> => {
    roomWake?.lost(generation);
    const accountSnapshot = account.snapshot();
    if (accountSnapshot.state !== "ready" || accountSnapshot.principal === undefined) { state = accountSnapshot.state === "reauth_required" ? "reauth_required" : "idle"; throw new Error("Enclavis account is not signed in"); }
    const token = await account.accessToken();
    if (token === undefined) {
      const refreshed = account.snapshot(); state = refreshed.state === "reauth_required" ? "reauth_required" : "reconnecting";
      throw new Error(refreshed.state === "reauth_required" ? "Enclavis account needs sign-in" : "Enclavis account refresh is temporarily unavailable");
    }
    const session = `${accountSnapshot.principal}\u0000${accountSnapshot.sessionGeneration}`;
    if (session !== refusedSession) { refused.clear(); refusedSession = session; }
    generation += 1; const actorGeneration = generation; pressKey = pressKeyOf(token); state = "connecting"; negotiated = new Set(); early = []; limits = { maximumFrameBytes: defaultFrameBytes }; lastRequestKind = undefined; protocolErrorCode = undefined;
    if (capabilityTier > 0 && Date.now() >= capabilityRetryAt) capabilityTier = 0;
    // A forwarded webhook call carries up to 1 MiB of body as base64, about 1.4 MiB, so a frame from Enclavis may be up to 2 MiB.
    const address = deploymentSocketUrl(accountSnapshot.deployment!);
    const ws = new WebSocket(address, { headers: { authorization: `Bearer ${token}` }, maxPayload: 2 * 1024 * 1024, perMessageDeflate: false, handshakeTimeout: openAttemptMs, ...(address.startsWith("wss:") ? { createConnection: timedTlsConnect as unknown as ClientOptions["createConnection"] } : {}) }); socket = ws;
    // Every close Connect makes goes through these, so the close line can say who ended the socket.
    let ours: { readonly code: number; readonly reason: string } | undefined; let readyAt = 0;
    const closeSocket = ws.close.bind(ws); const terminateSocket = ws.terminate.bind(ws);
    ws.close = (code?: number, reason?: string | Buffer) => { ours ??= { code: code ?? 1005, reason: String(reason ?? "") }; closeSocket(code, reason); };
    ws.terminate = () => { ours ??= { code: 1006, reason: "terminated" }; terminateSocket(); };
    const onSocketClose = (code: number, reason: Buffer): void => {
      if (readyAt > 0) {
        const current = actorGeneration === generation; const error = current ? protocolErrorCode : undefined;
        console.error(JSON.stringify({ event: "remote_channel_closed", socketGeneration: actorGeneration, code: ours?.code ?? code, reason: (ours?.reason ?? reason.toString("utf8")).slice(0, 120), by: error !== undefined ? "enclavis" : ours !== undefined ? "connect" : code === 1006 ? "unknown" : "enclavis", readyMs: Date.now() - readyAt, ...(error === undefined ? {} : { protocolError: error }), ...(current && lastRequestKind !== undefined ? { lastRequestKind } : {}) }));
      }
      onClose(actorGeneration);
    };
    try {
      await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
      if (actorGeneration !== generation || closed) { ws.close(); throw new Error("stale Enclavis socket generation"); }
      ws.on("message", (data) => onMessage(actorGeneration, data)); ws.once("close", onSocketClose); ws.once("error", () => undefined); ws.on("ping", () => { if (actorGeneration === generation) lastFrameAt = Date.now(); });
      state = "handshaking";
      // Handshake is the one exchange allowed before ready; send directly after installing its waiter.
      const handshakeId = randomBytes(24).toString("base64url");
      const handshake = await new Promise<JsonV1>((resolve, reject) => {
        const timer = setTimeout(() => { waiters.delete(handshakeId); reject(new Error("Enclavis handshake timed out")); }, requestTimeoutMs); timer.unref(); waiters.set(handshakeId, { generation: actorGeneration, resolve, reject, timer }); observeQueue();
        ws.send(encodeRemoteAuthorityClientEnvelopeV1(frame("handshake", { schema: "RemoteAuthorityHandshakeRequestV1", releaseId, contractDigest: remoteAuthorityContractDigestV1, capabilities: [...remoteAuthorityCapabilitiesV1, ...wakeTiers[capabilityTier]!.filter((capability) => (capability !== catalogueServeCapabilityV1 || serveHandler !== undefined) && (capability !== webhookDeliveryCapabilityV1 || webhookHandler !== undefined))], requestedHeartbeatMs: negotiatedHeartbeatMs }, handshakeId)));
      });
      const capabilities = object(handshake) && Array.isArray(handshake.capabilities) ? handshake.capabilities : undefined;
      if (!object(handshake) || handshake.schema !== "RemoteAuthorityHandshakeResultV1" || handshake.protocolVersion !== remoteAuthorityProtocolVersionV1 || handshake.principal !== accountSnapshot.principal || handshake.accountSessionGeneration !== accountSnapshot.sessionGeneration || capabilities === undefined || !remoteAuthorityCapabilitiesV1.every((capability) => capabilities.includes(capability)) || !Number.isSafeInteger(handshake.maximumInflight) || Number(handshake.maximumInflight) < 1 || !Number.isSafeInteger(handshake.heartbeatMs) || Number(handshake.heartbeatMs) < 1_000) { ws.close(1002, "incompatible handshake"); throw new Error("Enclavis remote authority handshake is incompatible"); }
      if (closed || actorGeneration !== generation || socket !== ws || ws.readyState !== WebSocket.OPEN || snapshot().state !== "handshaking") throw new Error("Channel ended during handshake");
      negotiated = new Set(capabilities.filter((capability): capability is string => typeof capability === "string"));
      const cancellations = early.filter(frame => frame.kind === "wake.cancel");
      early = early.filter(frame => frame.kind !== "wake.cancel");
      for (const frame of cancellations) applyCancel(frame.payload);
      negotiatedInflight = Math.min(256, Number(handshake.maximumInflight)); negotiatedHeartbeatMs = Math.min(60_000, Number(handshake.heartbeatMs));
      // An announced frame size below 16 KiB is not usable and is read as the V1 size. Input limits count only when the capability was granted.
      const input = negotiated.has(invocationInputCapabilityV1) && object(handshake.invocationInput) ? handshake.invocationInput : undefined;
      limits = { maximumFrameBytes: Number.isSafeInteger(handshake.maximumFrameBytes) && Number(handshake.maximumFrameBytes) >= 16 * 1024 ? Number(handshake.maximumFrameBytes) : defaultFrameBytes, ...(input !== undefined && positive(input.maximumTotalBytes) && positive(input.maximumPieceBytes) && positive(input.maximumPendingInputs) ? { input: { maximumTotalBytes: input.maximumTotalBytes, maximumPieceBytes: input.maximumPieceBytes, maximumPendingInputs: input.maximumPendingInputs } } : {}) };
      // A refused tier stays refused for the hour, ready or not, so each reconnect goes straight to the tier Enclavis takes; the full set is asked again after it, in case Enclavis has a newer release.
      const declared = await replayRegistrations();
      await replayStreams();
      const desired = [...registrations.keys()].filter(key => !refused.has(key));
      if (desired.length !== declared.size || desired.some(key => !declared.has(key))) throw new Error("Registrations changed during replay");
      if (actorGeneration !== generation || socket !== ws || ws.readyState !== WebSocket.OPEN || snapshot().state !== "replaying") throw new Error("Channel ended during replay");
      // A reconnect set by a refused handshake before this one belongs to that attempt, not to this socket.
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer); reconnectTimer = undefined; retryAt = 0;
      state = "ready"; readyTier = capabilityTier; readyAt = Date.now(); startHeartbeat(); flush(); if (negotiated.has(roomWakeCapabilityV1)) roomWake?.ready(); readyHandler();
      for (const incoming of early.splice(0)) push(incoming);
    } catch (error) {
      if (actorGeneration === generation) {
        stopClocks();
        if (socket === ws) socket = undefined;
        rejectGeneration(actorGeneration, error instanceof Error ? error : new Error("Enclavis remote authority connection setup failed"), true);
      }
      if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
      throw error;
    }
  };
  const ensureReady = async (): Promise<void> => {
    if (closed) throw new Error("Enclavis remote authority channel is closed");
    if (state === "ready" && socket?.readyState === WebSocket.OPEN) return;
    if (connectFlight === undefined && Date.now() < retryAt) throw new Error("Enclavis is reconnecting");
    // Each lowering moves to a smaller tier, so this asks at most once per tier.
    const attempt = async (): Promise<void> => { tierLowered = false; try { await connect(); } catch (error) { if (!tierLowered || closed) throw error; await attempt(); } };
    return connectFlight ??= attempt().catch((error: unknown) => { scheduleReconnect(); throw error; }).finally(() => { connectFlight = undefined; });
  };
  const roomLive = (expected: number) => !closed && generation === expected && state === "ready" && socket?.readyState === WebSocket.OPEN && negotiated.has(roomWakeCapabilityV1);
  const request = async (kind: RemoteAuthorityRequestKindV1, payload: JsonV1, timeout = requestTimeoutMs, important = false, expected?: number): Promise<JsonV1> => {
    if (expected === undefined) await ensureReady();
    else if (!roomLive(expected)) throw new Error("The room connection ended.");
    return exchangeReady(kind, payload, timeout, important);
  };
  return {
    snapshot,
    roomLive,
    acquireLease: () => { leases += 1; let released = false; void ensureReady().catch(() => undefined); return () => { if (released) return; released = true; leases = Math.max(0, leases - 1); if (leases === 0 && registrations.size === 0 && streams.size === 0) { state = "idle"; socket?.close(1000, "idle"); } }; },
    // Local attach never waits on Enclavis: a refusal is recorded and an outage reconnects with backoff.
    replaceRegistrations: async (next) => {
      const future = new Map(next.map((entry) => [registrationKey(entry), entry])); const before = registrations; registrations = future;
      const dropped = new Set([...refused.keys()].filter((key) => !future.has(key))); for (const key of dropped) refused.delete(key);
      if (state !== "ready") {
        if (future.size > 0) await ensureReady().catch(() => undefined);
        return;
      }
      try {
        for (const [key, registration] of before) if (!future.has(key) && !dropped.has(key)) await exchangeReady("registration.undeclare", registration as unknown as JsonV1, requestTimeoutMs, true).catch(() => undefined);
        for (const [key, registration] of future) if (!before.has(key)) await declareOrRefuse(key, registration);
      } catch { socket?.terminate(); }
    },
    // Callers that overlap share one retry, so none reads the refusal as gone mid declare.
    retryRefused: () => retrying ??= (async () => {
      if (refused.size === 0) return;
      const asked = [...refused.keys()]; refused.clear(); retryAt = 0;
      if (state !== "ready") { await ensureReady().catch(() => undefined); return; }
      try { for (const key of asked) { const registration = registrations.get(key); if (registration !== undefined) await declareOrRefuse(key, registration); } }
      catch { socket?.terminate(); }
    })().finally(() => { retrying = undefined; }),
    refusedRegistrations: (code) => [...refused].flatMap(([key, value]) => { const registration = registrations.get(key); return value === code && registration !== undefined ? [registration] : []; }),
    refuse: (attachmentId, code) => {
      for (const [key, registration] of registrations) {
        if (registration.attachmentId !== attachmentId || refused.has(key)) continue;
        refused.set(key, code);
        console.error(JSON.stringify({ event: "remote_registration_refused", code, refused: refused.size }));
        if (state === "ready") void exchangeReady("registration.undeclare", registration as unknown as JsonV1, requestTimeoutMs, true).catch(() => undefined);
      }
    },
    request,
    stream: async (kind, payload, onEvent, signal, onOpened) => {
      await ensureReady();
      const opened = await exchangeReady(kind, payload).finally(onOpened);
      // A refusal with a code is an answer for this request only.
      if (object(opened) && opened.schema === "RemoteAuthorityErrorV1" && typeof opened.code === "string") throw new RemoteRefusalError(opened.code.slice(0, 64), "Enclavis refused this request.");
      if (!object(opened) || typeof opened.streamId !== "string" || opened.streamId.length === 0 || opened.streamId.length > 256) throw new Error("Enclavis did not return a valid stream identity");
      const streamId = opened.streamId; const actorGeneration = generation;
      return new Promise<RemoteStreamResultV1>((resolve, reject) => {
        let active: Stream;
        const cleanup = (): void => signal?.removeEventListener("abort", cancel);
        const settle = (value: RemoteStreamResultV1): void => { cleanup(); resolve(value); };
        const fail = (error: Error): void => { cleanup(); reject(error); };
        const cancel = (): void => {
          if (streams.get(streamId) !== active) return;
          streams.delete(streamId); cleanup();
          fail(new Error("Enclavis remote stream was cancelled"));
          void exchangeReady(active.cancelKind, { schema: "RemoteAuthorityStreamCancelV1", streamId }, requestTimeoutMs, true).catch(() => undefined);
          flush();
        };
        active = { generation: actorGeneration, streamId, cancelKind: kind === "artifact.open" ? "artifact.cancel" : "invocation.cancel", lastSequence: -1, digests: new Map(), onEvent, resolve: settle, reject: fail };
        streams.set(streamId, active); observeQueue();
        if (signal?.aborted === true) cancel(); else signal?.addEventListener("abort", cancel, { once: true });
      });
    },
    negotiated: (capability) => state === "ready" && negotiated.has(capability),
    limits: async () => { await ensureReady(); return limits; },
    onRoomWake: (handler) => { roomWake = handler; if (state === "ready" && negotiated.has(roomWakeCapabilityV1)) handler.ready(); },
    onServe: (handler) => { serveHandler = handler; },
    onWebhook: (handler) => { webhookHandler = handler; },
    onReady: (handler) => { readyHandler = handler; },
    onAcknowledged: (handler) => { acknowledgedHandler = handler; },
    reconnect: () => { roomWake?.lost(generation); socket?.close(1000, "signed in again"); },
    signOut: async () => { await account.signOut(); state = "draining"; if (reconnectTimer) clearTimeout(reconnectTimer); reconnectTimer = undefined; rejectGeneration(generation, new Error("Enclavis account signed out")); registrations.clear(); refused.clear(); socket?.close(1000, "signed out"); state = "idle"; },
    close: async () => { if (closed) return; closed = true; state = "draining"; stopClocks(); if (reconnectTimer) clearTimeout(reconnectTimer); rejectGeneration(generation, new Error("Enclavis remote authority channel closed")); const active = socket; socket = undefined; if (active !== undefined && active.readyState !== WebSocket.CLOSED) await new Promise<void>((resolve) => { active.once("close", resolve); active.close(1000, "shutdown"); setTimeout(() => { active.terminate(); resolve(); }, 1_000).unref(); }); state = "closed"; },
  };
};
