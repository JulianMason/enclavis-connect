import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import type { JsonV1, RemoteAuthorityArtifactReferenceV1, RemoteAuthorityRegistrationV1 } from "@enclavis/connect-sdk/contracts";
import type { Catalogue } from "../../../catalogue/index.js";
import type { Connections } from "../../../connections/index.js";
import type { ConnectionCommandV1, ConnectionPlanV1, ConnectionResultV1, ConnectionSnapshotV1, EnclavisAccountSnapshotV1, EnclavisHostedStopV1, EnclavisSignInChallengeV1, InvocationInspectRequestV1, InvocationInspectionV1, InvocationOutcomeV1, InvocationRequestV1, OwnerConfirmationV1, ResourceAddressV1, ResourceDescriptionV1, ResumeRequestV1, SearchPageV1, SearchQueryV1 } from "../../../contracts/types.js";
import { sendOutbound } from "../../upstream/http-request.js";
import type { EnclavisAccountSession, EnclavisSignInOutcomeV1 } from "./account-session.js";
import { createRemoteChannel, RemoteRefusalError, type CatalogueServeHandlerV1, type RemoteChannel } from "./remote-channel.js";
import { createRemoteInput } from "./remote-input.js";
import { catalogueServeBusy, startCatalogueServe, type CatalogueServeOptions } from "./catalogue-serve.js";
import { createRoomWakeOwner, type RoomWakeOwner } from "./room-wake.js";
import type { RoomWakeChangeV1 } from "./room-wake-project.js";
import { startWebhookRoutes, type WebhookRoutes, type WebhookRoutesOptions } from "./webhook-routes.js";

const allowAttempts = 5;
// A cold Enclavis took 18 seconds to park a request, so each allow call may take a minute. The whole press ends well inside the window's own seven minute wait.
const allowCallMs = 60_000; const allowPressMs = 5 * 60_000;
const notAnswering = "Enclavis is not answering. Select Try again in a moment.";
// An approve Enclavis wants made on its own page, and a request that ended before the approve, which Connect asks for once more.
const onPage = new Set(["route_missing", "insufficient_assurance", "connect_session_required", "missing_scope", "account_session_required", "commit_refused"]);
const endedRequest = new Set(["request_stale", "request_expired", "request_declined", "request_ended", "request_not_found"]);
/** The code of an Enclavis error answer, as `error.code`, `detail.code` or a bare `error`. */
const errorCode = (body: unknown): string | undefined => {
  const answer = typeof body === "object" && body !== null ? body as { error?: unknown; detail?: unknown } : {};
  const code = [answer.error, answer.detail].map((part) => typeof part === "object" && part !== null ? (part as { code?: unknown }).code : undefined).find((part) => typeof part === "string") ?? answer.error;
  return typeof code === "string" ? code : undefined;
};
const readTimeoutMs = 10_000; const lastGoodLimit = 32; const stopTimeoutMs = 10_000;
// After Allow, Connect asks again on its own: every 5 seconds for 10 minutes, then every minute for a day, until the agent is allowed.
const allowFastMs = 5_000; const allowSlowMs = 60_000; const allowFastFor = 10 * 60_000; const allowWatchFor = 24 * 60 * 60_000;
const object = (value: JsonV1): value is { readonly [key: string]: JsonV1 } => value !== null && !Array.isArray(value) && typeof value === "object";
const failure = (message: string): InvocationOutcomeV1 => ({ schema: "InvocationResultV1", status: "failed", invocationId: createHash("sha256").update(message).digest("hex"), reason: "dispatch_failed", message });
const inactiveConnections = (state: EnclavisAccountSnapshotV1["state"]): ConnectionSnapshotV1 => state === "signed_out" || state === "authorizing"
  ? { schema: "ConnectionSnapshotV1", authorityId: "enclavis", status: "empty", models: [], toolSources: [], generation: 0 }
  : { schema: "ConnectionSnapshotV1", authorityId: "enclavis", status: "degraded", models: [], toolSources: [], generation: 0, degradation: "source_unavailable" };
const inactivePage = (state: EnclavisAccountSnapshotV1["state"]): SearchPageV1 => state === "signed_out" || state === "authorizing"
  ? { schema: "SearchPageV1", status: "empty", items: [], nextCursor: null, total: 0, authorityRevision: 0 }
  : { schema: "SearchPageV1", status: "degraded", items: [], nextCursor: null, total: 0, authorityRevision: 0, degradation: "authority_unavailable" };
const noInspection = { schema: "InvocationInspectionV1", status: "ready", continuations: [] } as const satisfies InvocationInspectionV1;
type ReadKind = "connections.snapshot" | "catalogue.search" | "invocation.inspect";
const showing = new AsyncLocalStorage<true>();
/** Runs work that shows the person what Connect knows. Its Enclavis reads never wait: they answer with what Connect last heard, or say it is not known yet. */
export const withoutWaitingOnEnclavis = <T>(work: () => Promise<T>): Promise<T> => showing.run(true, work);
type Fields = { readonly [key: string]: JsonV1 };
const text = (value: JsonV1 | undefined): boolean => typeof value === "string" && value.length > 0;
const count = (value: JsonV1 | undefined): boolean => Number.isSafeInteger(value) && Number(value) >= 0;
const rows = (value: JsonV1 | undefined, row: (entry: Fields) => boolean): boolean => Array.isArray(value) && value.every((entry) => object(entry) && row(entry));
const source = (entry: Fields): boolean => text(entry.connectionId) && text(entry.label) && entry.authorityId === "enclavis" && typeof entry.enabled === "boolean" && count(entry.generation);
const degradedHas = (value: Fields): boolean => value.status !== "degraded" || text(value.degradation);
// Only these shapes leave the adapter, so an Enclavis error or a changed answer never reaches the merge with this Mac's own.
const isConnectionSnapshot = (value: JsonV1): value is JsonV1 & ConnectionSnapshotV1 => object(value) && value.schema === "ConnectionSnapshotV1" && value.authorityId === "enclavis" && ["empty", "ready", "degraded"].includes(String(value.status)) && count(value.generation) && degradedHas(value)
  && rows(value.models, (model) => source(model) && text(model.provider)) && rows(value.toolSources, (tool) => source(tool) && text(tool.protocol))
  && (value.pendingAuthorizations === undefined || rows(value.pendingAuthorizations, (item) => text(item.connectionId) && text(item.label) && text(item.planId)));
const isSearchPage = (value: JsonV1): value is JsonV1 & SearchPageV1 => object(value) && value.schema === "SearchPageV1" && ["empty", "ready", "degraded", "catalogue_changed"].includes(String(value.status)) && count(value.total) && count(value.authorityRevision) && degradedHas(value)
  && (value.nextCursor === null || text(value.nextCursor))
  && rows(value.items, (item) => text(item.label) && typeof item.description === "string" && object(item.address) && item.address.authorityId === "enclavis" && text(item.address.connectionId) && count(item.address.connectionGeneration) && text(item.address.resourceKind) && text(item.address.operationKey));
const isInspection = (value: JsonV1): value is JsonV1 & InvocationInspectionV1 => object(value) && value.schema === "InvocationInspectionV1" && Array.isArray(value.continuations);

export interface EnclavisAuthorityAdapter {
  readonly connections: Connections;
  readonly catalogue: Catalogue;
  accountSnapshot(): EnclavisAccountSnapshotV1;
  /** The Enclavis access token while signed in, refreshed first when asked. */
  accessToken(forceRefresh?: boolean): Promise<string | undefined>;
  beginSignIn(): Promise<EnclavisSignInChallengeV1>;
  finishSignIn(code: string, state: string): Promise<EnclavisSignInOutcomeV1>;
  signOut(): Promise<void>;
  cancelSignIn(): void;
  retryRefused(): Promise<void>;
  /** Asks Enclavis once per agent it refused for want of the owner's yes. From the Connect window that press is the yes, so Connect approves each ask too.
   *  Returns the page where the owner decides the asks still open, or undefined when none is left. */
  allowRefused(agentName: (attachmentId: string) => string | undefined, window: boolean): Promise<string | undefined>;
  /** Lets Enclavis chat use this Mac's tools while the owner allows it; a change asks as the owner's trust settings say. */
  startCatalogueServe(options: Omit<CatalogueServeOptions, "channel" | "accountReady">): void;
  replaceRegistrations(registrations: readonly RemoteAuthorityRegistrationV1[]): Promise<void>;
  /** heard runs each time Enclavis answers a step of the call, before its first event. */
  streamModel(payload: JsonV1, onEvent: (event: JsonV1) => void, signal?: AbortSignal, heard?: () => void): Promise<JsonV1>;
  readArtifact(reference: RemoteAuthorityArtifactReferenceV1): Promise<Buffer>;
  startRoomWake(options: Omit<Parameters<typeof createRoomWakeOwner>[0], "channel" | "accountReady" | "principal">): void;
  requestRoom(bindingId: string, operation: "room_status" | "room_send" | "room_inbox", payload: JsonV1): Promise<JsonV1>;
  changeRoomWake(change: RoomWakeChangeV1, window: boolean): Promise<string | undefined>;
  publication: RoomWakeOwner["publication"];
  /** Asks Enclavis to revoke each grant it holds for an agent this Mac no longer has. Never waits on Enclavis. */
  stopDetached(): void;
  /** Runs each time Enclavis acknowledges one attachment's registration, which it does only once the owner has allowed it. */
  onAcknowledged(handler: (attachmentId: string) => void): void;
  /** Takes webhook calls Enclavis forwards from public addresses. */
  startWebhooks(options: Omit<WebhookRoutesOptions, "channel" | "accountReady">): void;
  readonly webhookRoutes: WebhookRoutes;
  close(): Promise<void>;
}

export interface AttachedOnThisMacV1 { readonly installationIdentity: string; readonly attachmentIds: () => readonly string[] }

export const createEnclavisAuthorityAdapter = (account: EnclavisAccountSession, releaseId: string, deviceName: () => Promise<string | undefined> = async () => undefined, changed: () => void = () => undefined, attached: AttachedOnThisMacV1): EnclavisAuthorityAdapter => {
  const channel: RemoteChannel = createRemoteChannel(account, releaseId);
  const input = createRemoteInput(channel);
  let desiredRegistrations: readonly RemoteAuthorityRegistrationV1[] = [];
  let roomWake: RoomWakeOwner | undefined;
  let catalogueServe: { serve: CatalogueServeHandlerV1; close(): void } | undefined;
  // The route exists from the first handshake, so Enclavis is offered chat reads at once. Until they start, it hears that Connect is starting.
  channel.onServe(async (kind, payload, signal, pressKey) => catalogueServe === undefined ? catalogueServeBusy(kind, payload, "Connect is still starting on this Mac. Try again shortly.") : catalogueServe.serve(kind, payload, signal, pressKey));
  let webhooks: ReturnType<typeof startWebhookRoutes> | undefined;
  // Enclavis hands over held calls right after the handshake, which can come before webhooks start. Calls wait for the start
  // and are answered one at a time, so they run in the order Enclavis received them.
  let webhooksStarted = (): void => undefined;
  let webhookQueue = new Promise<void>((resolve) => { webhooksStarted = resolve; });
  channel.onWebhook(async (payload) => { webhookQueue = webhookQueue.then(async () => { await webhooks?.deliver(payload); }).catch(() => undefined); await webhookQueue; });
  const starting = "Connect is still starting on this Mac. Try again shortly.";
  const webhookRoutes: WebhookRoutes = { unavailable: () => webhooks === undefined ? starting : webhooks.unavailable(), create: async (label, provider) => webhooks === undefined ? starting : webhooks.create(label, provider), remove: async (routeId) => webhooks === undefined ? starting : webhooks.remove(routeId) };
  const unanswered = new Set<string>();
  // A park that got no answer may have been parked all the same. The next park for that agent sends the same key, so Enclavis answers with
  // that request instead of parking another. Any answer ends the key: Enclavis keeps a key's first outcome for good, even once its request has ended.
  const parkKeys = new Map<string, string>();
  const lastGood = new Map<string, JsonV1>();
  let allowWatch: NodeJS.Timeout | undefined; let shut = false;
  const watchAllow = (since = Date.now()): void => {
    if (allowWatch !== undefined) clearTimeout(allowWatch);
    const elapsed = Date.now() - since;
    if (shut || elapsed > allowWatchFor || channel.refusedRegistrations("hosted_grant_required").length === 0) { allowWatch = undefined; return; }
    allowWatch = setTimeout(() => { void channel.retryRefused().catch(() => undefined).then(() => watchAllow(since)); }, elapsed < allowFastFor ? allowFastMs : allowSlowMs);
    allowWatch.unref();
  };
  // A grant outlives the agent it was for until Enclavis revokes it. Each start and each detach owe a pass over this installation's grants,
  // and a pass that did not settle every one is asked again when the channel is next ready. The key is fixed per grant generation, so asking again
  // replays the one request Enclavis already holds instead of parking a new one.
  let stopOwed = true; let stopping = false; let hostedStop: EnclavisHostedStopV1 | undefined;
  const outcomes = ["done", "unreachable", "waiting", "refused"] as const;
  const revokeDetached = async ({ installationIdentity, attachmentIds }: AttachedOnThisMacV1): Promise<typeof outcomes[number]> => {
    const snapshot = account.snapshot(); const token = await account.accessToken().catch(() => undefined);
    if (snapshot.state !== "ready" || snapshot.deployment === undefined || token === undefined) return "unreachable";
    const url = `${snapshot.deployment}/v1/connect/hosted-agent-grants`;
    const headers = { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${token}` };
    const listed = await sendOutbound({ url, method: "GET", headers, timeoutMs: stopTimeoutMs, overallTimeoutMs: stopTimeoutMs, maximumBytes: 1024 * 1024 }).catch(() => undefined);
    let grants: unknown; try { grants = listed?.status === 200 ? (JSON.parse(listed.body) as { grants?: unknown }).grants : undefined; } catch { grants = undefined; }
    if (!Array.isArray(grants)) { console.error(JSON.stringify({ event: "hosted_stop_unread", status: listed?.status ?? 0 })); return "unreachable"; }
    const digest = createHash("sha256").update(installationIdentity.trim()).digest("hex"); const live = new Set(attachmentIds());
    let worst: typeof outcomes[number] = "done";
    for (const grant of grants as { readonly grant_id?: unknown; readonly generation?: unknown; readonly state?: unknown; readonly installation_identity_digest?: unknown; readonly public_attachment_id?: unknown }[]) {
      if (grant?.state !== "active" || grant.installation_identity_digest !== digest || typeof grant.public_attachment_id !== "string" || live.has(grant.public_attachment_id) || typeof grant.grant_id !== "string" || !Number.isSafeInteger(grant.generation)) continue;
      const answer = await sendOutbound({ url, method: "DELETE", headers: { ...headers, "idempotency-key": `connect-revoke-${grant.grant_id}-${String(grant.generation)}` }, body: JSON.stringify({ grant_id: grant.grant_id, generation: grant.generation }), timeoutMs: stopTimeoutMs, overallTimeoutMs: stopTimeoutMs, maximumBytes: 64 * 1024 }).catch(() => undefined);
      let body: unknown; try { body = answer === undefined ? undefined : JSON.parse(answer.body); } catch { body = undefined; }
      const code = errorCode(body);
      // Gone or changed since it was read: there is nothing left of this generation to revoke.
      if (answer?.status === 200 || code === "grant_not_found" || code === "generation_changed") continue;
      console.error(JSON.stringify({ event: "hosted_stop_owed", status: answer?.status ?? 0, ...(code === undefined ? {} : { code: code.slice(0, 64) }) }));
      const outcome = answer === undefined || answer.status === 401 || answer.status >= 500 ? "unreachable" : answer.status === 202 ? "waiting" : "refused";
      if (outcomes.indexOf(outcome) > outcomes.indexOf(worst)) worst = outcome;
    }
    return worst;
  };
  const stopDetached = (): void => {
    stopOwed = true;
    if (stopping) return;
    stopping = true;
    void (async () => {
      while (stopOwed && !shut) {
        stopOwed = false;
        const outcome = await revokeDetached(attached).catch(() => "unreachable" as const);
        if (outcome !== "done") stopOwed = true;
        const shown = outcome === "done" ? undefined : outcome === "unreachable" ? hostedStop : outcome;
        if (shown !== hostedStop) { hostedStop = shown; changed(); }
        if (outcome !== "done") break;
      }
    })().finally(() => { stopping = false; });
  };
  channel.onReady(() => { if (stopOwed) stopDetached(); });
  const synchronizeRegistrations = async (): Promise<void> => channel.replaceRegistrations(account.snapshot().state === "ready" ? desiredRegistrations : []);
  // Signing in again declares this Mac's agents for the new account without a restart.
  account.onSignedIn(() => { unanswered.clear(); lastGood.clear(); stopOwed = true; webhooks?.signedIn(); channel.reconnect(); void synchronizeRegistrations().catch(() => undefined); });
  // A call Enclavis refuses because the owner has not allowed this agent, or stopped it, puts the agent back to waiting.
  const refusedCall = (attachmentId: unknown, terminal: JsonV1): void => {
    if (typeof attachmentId !== "string" || !object(terminal)) return;
    let error: unknown; try { error = typeof terminal.bodyBase64 === "string" ? (JSON.parse(Buffer.from(terminal.bodyBase64, "base64").toString("utf8")) as { error?: unknown } | null)?.error : undefined; } catch { error = undefined; }
    if (terminal.code === "hosted_grant_required" || terminal.status === 403 && error === "hosted_grant_required") channel.refuse(attachmentId, "hosted_grant_required");
  };
  const remote = async <Result>(kind: Parameters<RemoteChannel["request"]>[0], payload: JsonV1, timeoutMs?: number): Promise<Result> => {
    await synchronizeRegistrations();
    return channel.request(kind, payload, timeoutMs, kind === "invocation.cancel" || kind === "invocation.retry" || kind === "artifact.cancel").then((value) => value as unknown as Result);
  };
  // A read Enclavis refuses, overloads or answers late shows the last good answer to the same question, and gives up well inside the window's own 30 second wait.
  // A read Enclavis answered with an error or an unknown shape: the account says Enclavis is not answering until a good answer comes back.
  // A lost line or an inspect answer is not counted here. One ask runs per question at a time, and reads of it share it.
  // A read that shows the person what Connect knows does not wait: a new answer to it, or Enclavis not answering, tells the window to read again.
  const asking = new Map<string, Promise<boolean>>();
  const ask = async (key: string, kind: ReadKind, payload: JsonV1, valid: (value: JsonV1) => boolean): Promise<boolean> => {
    const answer = await remote<JsonV1>(kind, payload, readTimeoutMs).catch(() => undefined);
    if (answer === undefined) return false;
    if (valid(answer)) {
      const recovered = unanswered.delete(kind); const news = recovered || JSON.stringify(lastGood.get(key)) !== JSON.stringify(answer);
      lastGood.delete(key); lastGood.set(key, answer);
      if (lastGood.size > lastGoodLimit) lastGood.delete(lastGood.keys().next().value as string);
      return news;
    }
    if (kind === "invocation.inspect" || unanswered.has(kind)) return false;
    console.error(JSON.stringify({ event: "enclavis_answer_unusable", kind, ...(object(answer) && answer.schema === "RemoteAuthorityErrorV1" && typeof answer.message === "string" ? { code: answer.message.slice(0, 120) } : {}) }));
    unanswered.add(kind);
    return true;
  };
  const read = async <Result extends JsonV1>(kind: ReadKind, payload: JsonV1, valid: (value: JsonV1) => value is Result, fallback: Result): Promise<Result> => {
    const key = `${kind} ${JSON.stringify(payload)}`;
    let asked = asking.get(key);
    // The ask runs outside the read's context, so the line it may open, and all that line later does, waits as usual.
    if (asked === undefined) { asked = showing.exit(() => ask(key, kind, payload, valid)).finally(() => asking.delete(key)); asking.set(key, asked); }
    if (showing.getStore() === undefined) await asked;
    else void asked.then((news) => { if (news) changed(); });
    return (lastGood.get(key) as Result | undefined) ?? fallback;
  };
  const connections: Connections = {
    // Shared reads degrade instead of throwing, so an Enclavis outage never reads as a local one.
    snapshot: async () => { const state = account.snapshot().state; return state !== "ready" ? inactiveConnections(state) : read("connections.snapshot", { schema: "ConnectionQueryV1", authorityId: "enclavis" }, isConnectionSnapshot, inactiveConnections("unavailable") as JsonV1 & ConnectionSnapshotV1); },
    prepare: (command: ConnectionCommandV1): Promise<ConnectionPlanV1> => remote("connections.command", { schema: "RemoteConnectionCommandV1", operation: "prepare", command: command as unknown as JsonV1 }),
    apply: (planId: string, confirmation: OwnerConfirmationV1): Promise<ConnectionResultV1> => remote("connections.command", { schema: "RemoteConnectionCommandV1", operation: "apply", planId, confirmation: confirmation as unknown as JsonV1 }),
  };
  const catalogue: Catalogue = {
    search: async (query: SearchQueryV1): Promise<SearchPageV1> => { const state = account.snapshot().state; return state !== "ready" ? inactivePage(state) : read("catalogue.search", query as unknown as JsonV1, isSearchPage, inactivePage("unavailable") as JsonV1 & SearchPageV1); },
    describe: (address: ResourceAddressV1, revision: number, attachmentId?: string): Promise<ResourceDescriptionV1> => remote("catalogue.describe", { schema: "RemoteCatalogueDescribeV1", address: address as unknown as JsonV1, revision, ...(attachmentId === undefined ? {} : { attachmentId }) }),
    explainPolicy: (query) => remote("catalogue.describe", { schema: "RemotePolicyExplanationRequestV1", ...query as unknown as Record<string, JsonV1> }),
    invoke: async (request: InvocationRequestV1): Promise<InvocationOutcomeV1> => {
      try { await synchronizeRegistrations(); const result = await channel.stream("invocation.start", request as unknown as JsonV1, () => undefined); refusedCall(request.attachmentId, result.terminal); return result.terminal as unknown as InvocationOutcomeV1; }
      catch (error) {
        try { return await remote<InvocationOutcomeV1>("invocation.reconcile", { schema: "RemoteInvocationReconcileRequestV1", request: request as unknown as JsonV1 }); }
        catch { return failure(error instanceof Error ? error.message : "Enclavis invocation failed"); }
      }
    },
    execute: async () => failure("Conductor programs are local and invoke hosted children through the federated catalogue"),
    resume: (request: ResumeRequestV1): Promise<InvocationOutcomeV1> => remote("invocation.resume", request as unknown as JsonV1),
    // Shown to the person, the whole list of hosted approvals is a read like the others.
    inspect: async (request: InvocationInspectRequestV1): Promise<InvocationInspectionV1> => request.invocationId !== undefined || showing.getStore() === undefined ? remote("invocation.inspect", request as unknown as JsonV1)
      : account.snapshot().state === "ready" ? read("invocation.inspect", request as unknown as JsonV1, isInspection, noInspection) : noInspection,
    cancel: (request) => remote("invocation.cancel", request as unknown as JsonV1),
    retry: (request) => remote("invocation.retry", request as unknown as JsonV1),
    result: (invocationId, continuationId, attachmentId) => remote("invocation.inspect", { schema: "RemoteInvocationResultRequestV1", invocationId, ...(continuationId === undefined ? {} : { continuationId }), attachmentId }),
  };
  return {
    connections,
    accessToken: (forceRefresh) => account.accessToken(forceRefresh),
    catalogue,
    accountSnapshot: () => { const snapshot = account.snapshot(); const transport = channel.snapshot(); return { ...snapshot, ...(snapshot.state === "ready" && unanswered.size > 0 ? { state: "unavailable", reason: "enclavis_not_answering" } as const : {}), channel: { poolId: transport.poolId, state: transport.state, socketGeneration: transport.socketGeneration, registrations: transport.registrations, reconnects: transport.reconnects, registrationReplayCycles: transport.registrationReplayCycles, acknowledgedRegistrations: transport.acknowledgedRegistrations, ...(transport.refusal === undefined ? {} : { refusal: transport.refusal }), queue: transport.queue, stream: transport.stream, ...(transport.roundTripMs === undefined ? {} : { roundTripMs: transport.roundTripMs }) }, ...(roomWake === undefined ? {} : { roomWake: roomWake.snapshot() }), ...(snapshot.state === "ready" && hostedStop !== undefined ? { hostedStop } : {}) }; },
    beginSignIn: () => account.beginSignIn(),
    finishSignIn: (code, state) => account.finishSignIn(code, state),
    signOut: () => { lastGood.clear(); hostedStop = undefined; return channel.signOut(); },
    cancelSignIn: () => account.cancelSignIn(),
    retryRefused: () => channel.retryRefused(),
    allowRefused: async (agentName, window) => {
      const waiting = new Map(channel.refusedRegistrations("hosted_grant_required").map((registration) => [registration.attachmentId, registration]));
      if (waiting.size === 0) return undefined;
      const token = await account.accessToken(); const snapshot = account.snapshot();
      if (snapshot.state === "ready" && token === undefined) throw new Error(notAnswering);
      if (snapshot.state !== "ready" || snapshot.deployment === undefined || snapshot.signInOrigin === undefined || token === undefined) throw new Error("Sign in to Enclavis first.");
      const device = await deviceName(); const page = new URL("/connect/agents/allow", snapshot.signInOrigin);
      const headers = { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${token}` };
      // Enclavis answers 409 request_in_progress at once while another ask of the Account holds its lock, before it reads the key or the body, so the same request is sent again after a short wait.
      const until = Date.now() + allowPressMs;
      const send = async (request: Omit<Parameters<typeof sendOutbound>[0], "timeoutMs">): Promise<{ readonly status: number; readonly body: unknown; readonly code: string | undefined }> => {
        for (let attempt = 1; ; attempt += 1) {
          const waitMs = Math.max(1, Math.min(allowCallMs, until - Date.now()));
          const response = await sendOutbound({ ...request, timeoutMs: waitMs, overallTimeoutMs: waitMs }); let body: unknown;
          try { body = JSON.parse(response.body); } catch { body = undefined; }
          const code = errorCode(body);
          if (response.status !== 409 || code !== "request_in_progress" || attempt >= allowAttempts) return { status: response.status, body, code };
          await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** (attempt - 1)));
        }
      };
      // No answer, a failed server or another ask still running leaves what Enclavis did unknown; any other answer settles it.
      const settled = (answer: Awaited<ReturnType<typeof send>> | undefined): answer is Awaited<ReturnType<typeof send>> => answer !== undefined && answer.status < 500 && answer.code !== "request_in_progress";
      // The installation identity goes in the body of an authenticated request, never in the page address.
      const park = async (registration: RemoteAuthorityRegistrationV1): Promise<string> => {
        const name = agentName(registration.attachmentId); const kept = parkKeys.get(registration.attachmentId); const key = kept ?? randomUUID();
        parkKeys.set(registration.attachmentId, key);
        const answer = await send({ url: `${snapshot.deployment}/v1/connect/hosted-agent-grants`, method: "POST", headers: { ...headers, "idempotency-key": key }, body: JSON.stringify({ attachment_id: registration.attachmentId, installation_identity: registration.installationIdentity, ...(name === undefined ? {} : { agent_name: name.slice(0, 255) }), ...(device === undefined ? {} : { device_name: device.slice(0, 255) }) }), maximumBytes: 64 * 1024 }).catch(() => undefined);
        if (!settled(answer)) throw new Error(notAnswering);
        parkKeys.delete(registration.attachmentId);
        const approvalId = answer.status === 202 && typeof answer.body === "object" && answer.body !== null ? (answer.body as { approval_id?: unknown }).approval_id : undefined;
        if (typeof approvalId === "string" && approvalId.length > 0 && approvalId.length <= 255) return approvalId;
        // The kept key named a request that has since ended or changed, so a new key asks again.
        if (kept !== undefined) return park(registration);
        throw new Error("Enclavis did not take the request. Select Allow again.");
      };
      // The owner's press in the Connect window is the yes, so Connect approves the request it just made. A route an older Enclavis lacks answers with no code.
      const approve = async (registration: RemoteAuthorityRegistrationV1, approvalId: string): Promise<string> => {
        const answer = await send({ url: `${snapshot.deployment}/v1/connect/hosted-agent-grants/requests/${encodeURIComponent(approvalId)}/approve`, method: "POST", headers, body: JSON.stringify({ attachment_id: registration.attachmentId, installation_identity: registration.installationIdentity }), maximumBytes: 64 * 1024 }).catch(() => undefined);
        if (!settled(answer)) return "unreachable";
        if (answer.status === 200 && (answer.body as { status?: unknown } | undefined)?.status === "allowed") return "allowed";
        if ((answer.status === 404 || answer.status === 405) && answer.code !== "request_not_found") return "route_missing";
        return answer.code ?? "refused";
      };
      // Only the window's own press approves. Any other caller, and an approve Enclavis wants made on its page, leaves the page.
      let browser = !window; let allowed = 0; const left: string[] = [];
      try {
        for (const registration of waiting.values()) {
          let approvalId = await park(registration);
          if (browser) { left.push(approvalId); continue; }
          let said = await approve(registration, approvalId);
          if (endedRequest.has(said)) { approvalId = await park(registration); said = await approve(registration, approvalId); }
          if (said === "allowed") { allowed += 1; continue; }
          if (onPage.has(said)) { browser = true; left.push(approvalId); continue; }
          if (said === "unreachable") throw new Error(notAnswering);
          throw new Error("Enclavis did not take the allow. Select Allow again. If it happens again, sign in to Enclavis again.");
        }
      } finally {
        if (allowed > 0) await channel.retryRefused().catch(() => undefined);
        if (allowed > 0 || left.length > 0) watchAllow();
      }
      if (left.length === 0) return undefined;
      for (const approvalId of left) page.searchParams.append("approval", approvalId);
      return page.toString();
    },
    replaceRegistrations: async (registrations) => { desiredRegistrations = [...registrations]; await synchronizeRegistrations(); },
    streamModel: async (payload, onEvent, signal, heard) => {
      const attachmentId = object(payload) && object(payload.identity) ? payload.identity.attachmentId : undefined;
      // An agent Enclavis refused waits for Allow here, so its calls never reach Enclavis until Allow declares it again.
      if (channel.refusedRegistrations("hosted_grant_required").some((registration) => registration.attachmentId === attachmentId)) throw new RemoteRefusalError("hosted_grant_required", "Enclavis waits for your Allow.");
      try {
        await synchronizeRegistrations(); const { terminal } = await input.startModel(payload, onEvent, signal, heard);
        refusedCall(attachmentId, terminal); return terminal;
      }
      catch (error) {
        // A refusal is an answer: Enclavis started nothing, so there is nothing to reconcile.
        if (signal?.aborted === true || error instanceof RemoteRefusalError) throw error;
        // Enclavis reads only the identity, and the request body may be too large for one message.
        return remote("invocation.reconcile", { schema: "RemoteInvocationReconcileRequestV1", request: { identity: (object(payload) ? payload.identity : undefined) ?? null } });
      }
    },
    readArtifact: async (reference) => {
      const chunks: Buffer[] = []; let size = 0;
      await synchronizeRegistrations();
      await channel.stream("artifact.open", reference as unknown as JsonV1, (event) => { if (!object(event) || typeof event.contentBase64 !== "string") throw new Error("Enclavis artifact chunk is invalid"); const chunk = Buffer.from(event.contentBase64, "base64"); size += chunk.length; if (size > reference.size || size > 16 * 1024 * 1024) throw new Error("Enclavis artifact exceeded its declared bound"); chunks.push(chunk); });
      const bytes = Buffer.concat(chunks); if (bytes.length !== reference.size || createHash("sha256").update(bytes).digest("hex") !== reference.sha256) throw new Error("Enclavis artifact digest did not match its reference"); return bytes;
    },
    startRoomWake: (options) => { roomWake ??= createRoomWakeOwner({ ...options, channel, accountReady: () => account.snapshot().state === "ready", principal: () => account.snapshot().principal }); },
    requestRoom: async (bindingId, operation, payload) => {
      const principal = account.snapshot().principal;
      const generation = channel.snapshot().socketGeneration;
      const current = () => !shut && !!principal && account.snapshot().state === "ready" && account.snapshot().principal === principal &&
        channel.snapshot().socketGeneration === generation && ["room-wake.binding.v1", "room-wake.project.v1", "room-wake.cancel.v1"].every(cap => channel.negotiated(cap));
      if (!current()) throw new Error("Room is unavailable.");
      const result = await channel.request("wake.room", { schema: "RoomWakeRoomV1", bindingId, operation, payload }, 15_000, false, generation);
      if (!current()) throw new Error("Room is unavailable.");
      return result;
    },
    changeRoomWake: async (change, window) => roomWake === undefined ? "Room wake is not running on this Mac." : roomWake.change(change, window),
    publication: (branch, review) => roomWake?.publication(branch, review),
    startCatalogueServe: (options) => { catalogueServe ??= startCatalogueServe({ ...options, channel, accountReady: () => account.snapshot().state === "ready" }); },
    startWebhooks: (options) => { webhooks ??= startWebhookRoutes({ ...options, channel, accountReady: () => account.snapshot().state === "ready" }); webhooksStarted(); },
    stopDetached,
    onAcknowledged: (handler) => channel.onAcknowledged(handler),
    webhookRoutes,
    close: async () => { shut = true; if (allowWatch !== undefined) clearTimeout(allowWatch); roomWake?.close(); catalogueServe?.close(); webhooks?.close(); await channel.close(); await account.close(); },
  };
};
