import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { listCatalogueModels, listModelConnections, readModelTargetEligibility } from "../persistence/model-connection-store.js";
import type { ModelRouteTargetV1 } from "../../contracts/types.js";
import { listCurrentModelRoutes, readDefaultModelRoute } from "../persistence/model-route-store.js";
import { catalogueRouteId, modelRouteFor, modelSwitchedOffText } from "../persistence/model-switch-store.js";
import type { AttachmentRow } from "../persistence/attachment-store.js";
import { availableIn, projectLabel, projectRefusal } from "../persistence/project-store.js";
import { OutboundTransportError } from "../upstream/http-request.js";
import { DialectRefusal, takesCacheMarks, type ModelConversionFailure } from "./opencode-responses-compat.js";
import type { WireObject } from "./wire-value.js";
import { GeminiDialectRefusal, geminiNativeUpstream, geminiTokenCount, type GeminiNativeCallV1 } from "./gemini-native.js";
import { canonicalJson } from "../canonical-json.js";
import { priceAttempt, type AttemptPriceV1 } from "../persistence/model-prices.js";
import { ModelDispatchabilityError, plainWait, type ModelDeliveryOwnerV1, type ModelPhysicalResultV1, type ModelUsageV1 } from "../../catalogue/model-delivery.js";
import { currentModelAttempt, markConnectionCheck, settleModelInvocation } from "../persistence/invocation-store.js";
import { answerTranslated } from "./model-endpoint-translated.js";
import { dialectCallFor, modelDialects, passthroughFor, translateRequest, translationFor } from "./model-dialects.js";
import { askStreamUsage, refusesStreamUsage, relayModelAnswer } from "./model-endpoint-relay.js";
import {
  EndpointRefusal,
  refuses,
  claudeLocalModelAlias,
  affinityPattern,
  headers,
  send,
  sendRaw,
  retryLater,
  sendArtifact,
  failure,
  refuse,
  providerFailure,
  spokeOn,
  countsTokensOnly,
  type AuthenticatedPrincipal,
  type ModelEndpointOptions,
  type RealtimeBridgeV1,
  type UpstreamCallV1,
} from "./model-endpoint-primitives.js";
import { answerCost, pricedJson, providerErrorCode, providerRefusal, providerRequestId, retryAfterMs, usageFromBody, withoutSecrets } from "./model-usage.js";
import { anthropicDialect, carriedFrom, openCodeSessionHeaders, type createUpstreamForward } from "./model-upstream.js";
import { modelSessionFor } from "./model-session.js";
import { answerOf, captureMemoryTurn } from "./memory-capture.js";
import { resumeContext } from "./resume-context.js";
import { memoryCallFor } from "./memory-mode.js";
import { injectMemory, memoryStillCurrent, withoutMemoryOnRefusal } from "./memory-inject.js";
import type { createHostedModelRelay } from "./model-endpoint-hosted.js";
import { ownEndpoint, withUpstreamModel } from "./model-contract.js";
import { allowedContentType } from "./egress-guard.js";
import { modelFormFor, type ModelFormV1 } from "./model-form.js";
import { callerOf, continuesOthers, madeOn, noteMadeStreamed, noteMadeWhole } from "./gemini-interactions.js";

/**
 * The answer to a call that names a model this caller cannot reach: the name it asked for, and the
 * models it can use now, read the way a call is admitted (offered, not switched off, and in the
 * caller's project), so an agent pinned to a retired model can pick one that works.
 */
export const unknownModelText = (database: DatabaseSync, asked: string, projectId: string | undefined): string => {
  const shown = asked.replace(/[^\x20-\x7e]+/g, " ").trim().slice(0, 120) || "that name";
  const names = [...new Set([...listCatalogueModels(database).map((row) => row.operationKey), ...listCurrentModelRoutes(database).map((route) => route.modelId)])].sort();
  const usable = names.filter((name) => {
    const route = modelRouteFor(database, name);
    return typeof route === "object" && (route.routeId === catalogueRouteId || availableIn(database, "model_route", route.routeId, projectId))
      && route.targets.some((target) => availableIn(database, "model_connection", target.connectionId, projectId));
  });
  if (usable.length === 0) return `No connected model is named ${shown}, and no model is available to this harness now. The person can connect or turn on a model in Connect under Models.`;
  // Bounded by length, not by a count: the list stops near 600 characters and says how many it left out.
  let listed = "";
  let shownCount = 0;
  for (const name of usable) {
    if (listed.length + name.length > 600) break;
    listed += `${shownCount === 0 ? "" : ", "}${name}`;
    shownCount += 1;
  }
  const rest = usable.length - shownCount;
  return `No connected model is named ${shown}. Models you can use now: ${listed}${rest === 0 ? "" : ` and ${rest} more`}.`;
};

/** One model call the door has read and whose caller it knows, handed over to be run to a settled outcome. */
export interface AdmittedModelCallV1 {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly principal: AuthenticatedPrincipal;
  readonly attachment: AttachmentRow | undefined;
  readonly token: string | undefined;
  readonly watchedStagingCredential: boolean;
  readonly path: string;
  readonly search: string;
  readonly upstreamPath: string;
  readonly geminiCall: GeminiNativeCallV1 | undefined;
  readonly asked: WireObject;
  readonly requestedModel: string;
  readonly form?: ModelFormV1;
  /** The harness's Realtime websocket, waiting for the upstream's. */
  readonly realtime?: RealtimeBridgeV1;
}

type ModelCallOptions = Pick<ModelEndpointOptions, "database" | "grants" | "modelDelivery" | "artifacts" | "witness"> & {
  readonly forward: ReturnType<typeof createUpstreamForward>;
  readonly relayHostedModel: ReturnType<typeof createHostedModelRelay>["relayHostedModel"];
};

export const createModelCall = ({ database, grants, modelDelivery, artifacts, witness, forward, relayHostedModel }: ModelCallOptions) => {
  const resume = resumeContext(database, grants);
  // A connection that refused stream_options and then answered without it is
  // not asked again. This is held in memory only, so a restart asks once more.
  const refusingStreamUsage = new Set<string>();
  // The calls being answered now, so a clean stop can settle each one rather than leave it dispatching.
  const inFlight = new Set<{ readonly invocationId: string }>();

  /** How long until the first resting target may be asked again, and why it rests; undefined while any target can be asked now. */
  const soonestRest = (targets: readonly ModelRouteTargetV1[]): { readonly ms: number; readonly reason: string } | undefined => {
    const at = new Date().toISOString();
    let soonest: { readonly until: string; readonly reason: string } | undefined;
    for (const target of targets) {
      const state = readModelTargetEligibility(database, target.connectionId, target.connectionGeneration, at, target.upstreamModelId);
      if (state.status === "eligible" || state.status === "expired_fence") return undefined;
      if (state.status === "active_fence" && (soonest === undefined || state.until < soonest.until)) soonest = state;
    }
    return soonest === undefined ? undefined : { ms: Math.max(1, Date.parse(soonest.until) - Date.parse(at)), reason: soonest.reason };
  };

  const connectedRow = (connectionId: string, generation: number) =>
    listModelConnections(database).find((row) =>
      row.connectionId === connectionId && row.generation === generation && row.lifecycleState === "connected" && row.enabled);

  const answer = async (admitted: AdmittedModelCallV1): Promise<void> => {
    const { request, response, principal, attachment, token, watchedStagingCredential, search, upstreamPath, requestedModel } = admitted;
    let { path, geminiCall, asked } = admitted;
    const counted = countsTokensOnly(path);
    const affinityHeader = request.headers["x-enclavis-affinity-key"];
    const affinityKey = affinityHeader === undefined
      ? undefined
      : Array.isArray(affinityHeader)
        ? undefined
        : affinityPattern.test(affinityHeader) && principal.kind === "attachment" ? affinityHeader : undefined;
    if (affinityHeader !== undefined && affinityKey === undefined) {
      send(response, 400, failure("The affinity key is invalid.", "invalid_request"));
      return;
    }
    // Pi selects a custom provider as `provider/model`, but OpenAI wire
    // requests must name the model that Connect catalogued.  The provider
    // prefix is Connect-owned and has no upstream meaning.
    const routedModel = requestedModel.startsWith("enclavis-connect/")
      ? requestedModel.slice("enclavis-connect/".length)
      : requestedModel;
    const alias = requestedModel === claudeLocalModelAlias && principal.agentId === "claude-code";
    const resumeRun = alias && principal.kind === "grant" && principal.runId && grants.resumeOf(principal.runId) ? principal.runId : undefined;
    const model = resumeRun ? grants.resumeModelOf(resumeRun) : alias && principal.kind === "attachment"
      ? attachment?.credentialModelKey ?? requestedModel : routedModel;
    if (!model || (resumeRun && model.startsWith("enclavis/"))) {
      send(response, 403, failure("The resume model is unavailable for this launch.", "invalid_grant"));
      return;
    }
    const headerLinked = request.headers["x-enclavis-linked-context"] !== undefined;
    // Header-linked context goes only to the models an OpenCode link may name: Astra, or Luna with its own consent.
    // A followed resume must match its durable/active model pin.
    const linkModelOk = (): boolean => {
      const pin = resume.pinOf(principal);
      return (!headerLinked || model === "gpt-6.3-astra" || model === "gpt-6-luna") && (pin === undefined || pin === model);
    };
    const linkedFollow = resume.follows(principal) || headerLinked;
    if (linkedFollow && !linkModelOk()) {
      send(response, 403, failure("Linked context requires the authorized model.", "model_not_delegated"));
      return;
    }
    if (principal.kind === "delegation" && principal.models !== null && !principal.models.includes(model)) {
      send(response, 403, failure("This delegation does not cover that model.", "model_not_delegated"));
      return;
    }
    if (model.startsWith("enclavis/")) {
      if (counted) {
        send(response, 400, failure("Hosted token counting is not available through this contract.", "unsupported_model_dialect"));
        return;
      }
      if (admitted.form !== undefined) {
        send(response, 400, failure("Hosted models do not take form uploads.", "unsupported_model_dialect"));
        return;
      }
      const idempotencyKeyHeader = request.headers["idempotency-key"];
      const idempotencyKey = Array.isArray(idempotencyKeyHeader) ? "" : idempotencyKeyHeader ?? "";
      const stop = new AbortController();
      const halt = (): void => { if (!response.writableEnded) stop.abort(); };
      response.once("close", halt);
      try {
        await relayHostedModel(response, principal, path, search, asked, model, token, idempotencyKey, stop.signal);
      } catch (error) {
        if (!response.headersSent) {
          send(
            response,
            error instanceof EndpointRefusal ? error.status : 502,
            error instanceof EndpointRefusal
              ? failure(error.plain, error.kind)
              : failure("The hosted model did not answer.", "upstream_unavailable"),
          );
        } else if (!response.writableEnded) response.destroy();
      } finally { response.off("close", halt); }
      return;
    }
    const projectId = principal.kind === "grant" ? principal.projectId : undefined;
    const way = modelRouteFor(database, model);
    const route = way === "off" ? undefined : way;
    // A count goes where a call by this name would go: an owner's named route first, then the catalogue.
    const named = counted && route !== undefined && route.routeId !== "default" && route.routeId !== catalogueRouteId
      ? route.targets[0]
      : undefined;
    const countModel = named?.upstreamModelId ?? model;
    const connection = named !== undefined ? connectedRow(named.connectionId, named.connectionGeneration) : counted ? (() => {
      const offeredModels = listCatalogueModels(database).filter((row) => row.operationKey === model);
      const legacyRoute = readDefaultModelRoute(database);
      const onlyOffered = offeredModels.length === 1 ? offeredModels[0] : undefined;
      const offered = legacyRoute === undefined
        ? onlyOffered
        : offeredModels.find((row) =>
          row.connectionId === legacyRoute.connectionId && row.connectionGeneration === legacyRoute.connectionGeneration) ?? onlyOffered;
      return offered === undefined ? undefined : connectedRow(offered.connectionId, offered.connectionGeneration);
    })() : undefined;
    if (way === "off" || route === undefined && connection === undefined) {
      if (way === "off") refuse(response, modelSwitchedOffText, "model_disabled");
      else refuse(response, unknownModelText(database, requestedModel, projectId), "unknown_model");
      return;
    }
    if (model !== requestedModel) asked = withUpstreamModel(path, asked, model) as WireObject;
    if (counted && connection === undefined) {
      refuse(response, unknownModelText(database, requestedModel, projectId), "unknown_model");
      return;
    }
    // A project only narrows: the owner's own route, and each model connection behind it, may be kept to named projects.
    const here = (target: { readonly connectionId: string }): boolean => availableIn(database, "model_connection", target.connectionId, projectId);
    const routeHere = () => route === undefined || route.routeId === catalogueRouteId || availableIn(database, "model_route", route.routeId, projectId);
    if (!routeHere() || (counted ? !here(connection!) : !route!.targets.some(here))) {
      refuse(response, projectRefusal(database, projectId), "project_scope");
      return;
    }
    // A native Gemini call to a model no Gemini connection serves is asked as Chat and answered as Gemini.
    const geminiServes = (targets: readonly { readonly connectionId: string }[]): boolean => targets.some((target) =>
      listModelConnections(database).some((row) => row.connectionId === target.connectionId && row.wireProfile === "gemini_api"));
    const geminiAnswer = geminiCall !== undefined && !counted && route !== undefined && !geminiServes(route.targets) ? geminiCall : undefined;
    if (geminiAnswer !== undefined) {
      try {
        asked = modelDialects.gemini.toChat(asked);
      } catch (error) {
        const what = error instanceof GeminiDialectRefusal ? error.message : "this request";
        send(response, 400, failure(
          `Connect cannot carry ${what} from a Gemini request to ${model}, so it did not send it.`,
          "unsupported_model_dialect",
        ));
        return;
      }
      path = "/v1/chat/completions";
      geminiCall = undefined;
    }
    // An agent that walks away must not leave a call running upstream in
    // its name, so its going stops the call it started.
    const stop = new AbortController();
    const halt = (): void => { if (!response.writableEnded) stop.abort(); };
    response.once("close", halt);
    const attachmentId = callerOf(database, principal);
    // An interaction continues only for the caller that made the one before, and on the connection that holds it.
    const interacting = path === "/v1beta/interactions";
    if (interacting && continuesOthers(database, principal, asked.previous_interaction_id)) {
      send(response, 404, failure("No interaction with that id was made by this caller through Connect.", "not_found"));
      response.off("close", halt);
      return;
    }
    const pinned = interacting ? madeOn(database, principal, asked.previous_interaction_id) : undefined;
    const session = modelSessionFor(request, asked, attachmentId);
    // The owner's Brain stays with the owner: a delegated call neither reads nor feeds it.
    // A shared prompt cache key is not a conversation ID. Match the harness
    // transcript for privacy and backfill without changing upstream affinity.
    const conversation = principal.agentId === "opencode" ? request.headers["x-opencode-session"]
      : principal.agentId === "claude-code" ? request.headers["x-claude-code-session-id"]
      : principal.agentId === "codex" ? request.headers["session-id"] ?? request.headers.session_id : undefined;
    const preparedLink = !counted && !admitted.form && !admitted.realtime && request.headers["x-enclavis-responses-socket"] === undefined && principal.kind === "grant" && principal.runId
      ? await resume.prepare(principal, request, model, path, asked).catch(() => undefined) : undefined;
    if (preparedLink === "busy") {
      response.off("close", halt);
      send(response, 409, failure("Another request is continuing this conversation. Wait for it to finish.", "resume_busy"));
      return;
    }
    using linked = preparedLink;
    const linkedContext = !!linked || resume.follows(principal) || request.headers["x-enclavis-linked-context"] !== undefined;
    if (linkedContext && (!linkModelOk() || (linked && linked.model !== model) || counted && countModel !== model)) {
      response.off("close", halt);
      send(response, 403, failure("Linked context cannot use a substitute model.", "model_not_delegated"));
      return;
    }
    const memory = ownEndpoint(path) !== undefined || principal.kind === "delegation" ? undefined : memoryCallFor(database, {
      asked, projectId, agentId: principal.agentId ?? "local", header: request.headers["x-enclavis-memory"], workspace: request.headers["x-enclavis-workspace"],
      linkedContext,
      sessionKey: typeof conversation === "string" && affinityPattern.test(conversation) ? conversation : session.key, cacheKey: session.key,
      launched: principal.agentId === undefined ? undefined : grants.launchedMemoryMode(principal.agentId),
    });
    if (linked) asked = linked.request;
    const remembered = linkedContext ? undefined : injectMemory(database, memory, path, asked, geminiCall !== undefined || geminiAnswer !== undefined);
    const live = () => principal.isCurrent() && (principal.kind === "grant" ? grants.remainingMs(token) > 0 : principal.budgetMs > 0);
    const allowed = (target: { connectionId: string }) => routeHere() && here(target) && (!resumeRun || grants.resumeModelOf(resumeRun) === model)
      && (linkedContext || !resume.follows(principal))
      && (!linkedContext || (linkModelOk() && (!linked || linked.model === model)));
    const checkMemory = () => {
      if (counted && (!live() || !allowed(connection!))) {
        throw new EndpointRefusal(409, "The resume changed before dispatch.", "invalid_grant", "not_sent");
      }
      if (remembered && memory && !memoryStillCurrent(database, memory, remembered.notes)) {
        throw new EndpointRefusal(409, "Brain's context changed before the call went out. Ask again.", "invalid_grant", "not_sent");
      }
    };
    if (!counted) {
      let observedFailure: ModelConversionFailure | undefined;
      // The one price an answer reported, which its attempt settles with when the usage is the same.
      let priced: { readonly usage: ModelUsageV1 | undefined; readonly price: AttemptPriceV1 | null } | undefined;
      let refusedDialect: string | undefined;
      let closedSignIn: string | undefined;
      let credentialLate = false;
      const idempotencyKeyHeader = request.headers["idempotency-key"];
      const idempotencyKey = Array.isArray(idempotencyKeyHeader) ? "" : idempotencyKeyHeader ?? "";
      const invocationSeed = idempotencyKey.length > 0
        ? `${attachmentId}:${idempotencyKey}`
        : `${attachmentId}:${Date.now()}:${randomBytes(16).toString("hex")}`;
      const invocationId = createHash("sha256").update(invocationSeed).digest("hex");
      // Admission can replay a completed answer without invoking transport. A
      // retry must still have the same grant scope and visible Brain context.
      const input = createHash("sha256");
      if (linked) input.update(linked.key);
      if (idempotencyKey) input.update(JSON.stringify([projectId, memory?.project, memory?.sessionHash, memory?.mode, remembered?.notes]));
      let dispatched = false;
      const carryPrice = (physical: ModelPhysicalResultV1): ModelPhysicalResultV1 =>
        (physical.outcome === "completed" || physical.outcome === "effect_unknown") && priced !== undefined && JSON.stringify(priced.usage) === JSON.stringify(physical.usage) ? { ...physical, price: priced.price } : physical;
      const delivery: Parameters<ModelDeliveryOwnerV1["deliver"]>[0] = {
        identity: {
          invocationId,
          request: {
            attachmentId,
            clientRequestId: idempotencyKey.length > 0 ? idempotencyKey : invocationId,
            catalogueRevision: route!.revision,
          },
          resourceAddress: JSON.stringify({
            schema: "ModelRouteAddressV1",
            authorityId: "local",
            routeId: route!.routeId,
            routeGeneration: route!.generation,
            modelId: model,
          }),
          inputDigest: input.update(JSON.stringify(asked)).update(admitted.form?.bytes ?? "").digest("hex"),
          requestInline: null,
          policyContext: JSON.stringify({ schema: "InvocationPolicyContextV1", version: "no_toolkit", action: "allow", sourceMinimum: "allow", ...(projectId === undefined ? {} : { projectId, projectName: projectLabel(database, projectId) }) }),
        },
        modelId: model,
        routeId: route!.routeId,
        routeGeneration: route!.generation,
        attachmentId,
        attachmentGeneration: principal.kind === "attachment" ? principal.generation : 0,
        affinityKey: affinityKey ?? session.key,
        allowsTarget: (target) => here(target) && (!linkedContext || target.upstreamModelId === model) && (pinned === undefined || target.connectionId === pinned),
        transport: async (lease, output) => carryPrice(await withoutMemoryOnRefusal(database, memory, remembered !== undefined, response, async (withMemory): Promise<ModelPhysicalResultV1> => {
          if (watchedStagingCredential) markConnectionCheck(database, invocationId);
          observedFailure = undefined;
          priced = undefined;
          const targetConnection = connectedRow(lease.target.connectionId, lease.target.connectionGeneration);
          if (targetConnection === undefined) return { outcome: "proved_not_dispatched", reason: "target_stale_before_send" };
          const assertDispatchable = (): void => {
            if (!live()) {
              throw new EndpointRefusal(401, "This request's Connect grant ended before the call went out.", "invalid_grant", "not_sent");
            }
            lease.assertDispatchable();
            if (!allowed(lease.target) || (linkedContext && lease.target.upstreamModelId !== model)
              || (linked && !linked.dispatch())) {
              throw new EndpointRefusal(409, "Linked history changed before dispatch. Check the conversation.", "invalid_grant", "not_sent");
            }
            if (withMemory) checkMemory();
            dispatched = true;
          };
          const upstreamModelId = lease.target.upstreamModelId;
          const cost = (usage: ModelUsageV1 | undefined): WireObject => {
            let price: AttemptPriceV1 | undefined;
            try { price = priceAttempt(database, lease.target.connectionId, upstreamModelId, usage); } catch { price = undefined; }
            priced = { usage, price: price ?? null };
            return answerCost(usage, price);
          };
          // A route may mix Gemini and other connections: a Gemini connection takes the native call, any other takes it as Chat.
          const native = geminiCall === undefined || targetConnection.wireProfile === "gemini_api";
          let targetAsked = asked;
          if (!native) {
            try { targetAsked = modelDialects.gemini.toChat(asked); }
            catch (error) {
              refusedDialect = `Connect cannot carry ${error instanceof GeminiDialectRefusal ? error.message : "this request"} from a Gemini request to ${model}, so it did not send it.`;
              return { outcome: "proved_not_dispatched", reason: "unsupported_dialect_before_send", message: refusedDialect };
            }
          }
          const targetPath = native ? path : "/v1/chat/completions";
          const targetGeminiCall = native ? geminiCall : undefined;
          const targetGeminiAnswer = native ? geminiAnswer : geminiCall;
          const outboundAsked = withUpstreamModel(targetPath, withMemory ? remembered!.request : targetAsked, upstreamModelId) as WireObject;
          const usageKey = `${targetConnection.connectionId}:${targetConnection.generation}`;
          const streaming = targetGeminiAnswer === undefined ? targetAsked.stream === true : targetGeminiAnswer.method === "streamGenerateContent";
          const plan = translationFor(targetConnection, targetPath, principal.agentId, targetGeminiCall !== undefined, targetGeminiAnswer !== undefined, outboundAsked);
          const passthrough = plan === undefined ? passthroughFor(targetConnection, targetPath, targetAsked, outboundAsked, session.key) : undefined;
          let upstreamRequest: WireObject;
          let oneCall = false;
          if (plan === undefined) upstreamRequest = passthrough!.request;
          else {
            let translated: ReturnType<typeof translateRequest>;
            try {
              translated = translateRequest(plan, outboundAsked, { usageKey, streaming, session: session.key, longCache: targetConnection.subscriptionProfile === "claude_subscription", cacheMarks: takesCacheMarks(targetConnection.endpoint), endpoint: targetConnection.endpoint });
            } catch (error) {
              if (error instanceof DialectRefusal) refusedDialect = `The connection ${targetConnection.label} cannot take ${error.message}. Connect did not send the request.`;
              else if (!plan.upstream.native) throw error;
              if (error instanceof GeminiDialectRefusal) {
                refusedDialect = `The Gemini connection ${targetConnection.label} cannot take ${error.message}. Connect did not send the request.`;
              }
              return {
                outcome: "proved_not_dispatched",
                reason: "unsupported_dialect_before_send",
                ...(refusedDialect === undefined ? {} : { message: refusedDialect }),
              };
            }
            if (translated.request === undefined) {
              refusedDialect = plan.upstream.untranslatable?.(targetConnection.label);
              return { outcome: "proved_not_dispatched", reason: "unsupported_dialect_before_send", message: refusedDialect };
            }
            upstreamRequest = translated.request;
            oneCall = translated.oneCall;
          }
          const asksStreamUsage = plan === undefined ? passthrough!.asksStreamUsage : plan.upstream.asksStreamUsage;
          const chatRequest = asksStreamUsage ? upstreamRequest : undefined;
          const chatUsage = chatRequest === undefined || refusingStreamUsage.has(usageKey) ? undefined : askStreamUsage(chatRequest);
          // A streamed answer Connect rewrites carries the provider usage to the harness only when the harness asked for it.
          const harnessAsksUsage = !askStreamUsage(targetAsked).added;
          const body = JSON.stringify(chatUsage?.request ?? upstreamRequest);
          const prepared: UpstreamCallV1 = targetGeminiCall !== undefined
            ? {
              connection: targetConnection,
              requestPath: targetPath,
              ...geminiNativeUpstream(targetGeminiCall, upstreamModelId, outboundAsked),
              carried: {},
              anthropic: false,
            }
            : plan !== undefined
              ? {
                connection: targetConnection,
                requestPath: targetPath,
                path: plan.upstream.upstreamPath(upstreamModelId, streaming),
                search: plan.upstream.search?.(streaming) ?? (plan.answeredIn.carriesSearch ? search : ""),
                body,
                carried: plan.upstream.native ? {} : openCodeSessionHeaders(targetConnection, session),
                anthropic: plan.upstream.anthropic,
                session,
              }
              : {
                connection: targetConnection,
                requestPath: targetPath,
                path: upstreamPath,
                search,
                body,
                carried: { ...carriedFrom(request), ...openCodeSessionHeaders(targetConnection, session) },
                anthropic: anthropicDialect(targetPath),
                session,
                ...(admitted.form === undefined ? {} : { form: await modelFormFor(admitted.form, upstreamModelId) }),
                ...(admitted.realtime === undefined ? {} : { socket: admitted.realtime }),
              };
          const call = linkedContext ? { ...prepared, linkedContext } : prepared;
          // Sent once more without the usage Connect added, and only when the
          // provider named that field in a refusal before any byte went out.
          const withoutStreamUsage = (status: number | undefined, body: string | Buffer | undefined): UpstreamCallV1 | undefined =>
            chatUsage?.added === true && refusesStreamUsage(status, body) ? { ...call, body: JSON.stringify(chatRequest) } : undefined;
          // Recorded only once the retry without it completed, so a cut retry leaves usage on.
          let usageRetried = false;
          const rememberRefusal = (): void => {
            if (!usageRetried) return;
            refusingStreamUsage.add(usageKey);
            console.error(JSON.stringify({ event: "model_stream_usage_refused", provider: targetConnection.provider }));
          };
          try {
            if (plan !== undefined) {
              return await answerTranslated({
                forward,
                response,
                call,
                token,
                principal,
                stop,
                output,
                assertDispatchable,
                witness,
                connection: targetConnection,
                plan,
                dialect: dialectCallFor(plan, { asked: targetAsked, model, usageKey, streaming, oneCall }, harnessAsksUsage),
                withoutStreamUsage,
                usageRetried: () => { usageRetried = true; },
                rememberRefusal,
                refuse: (text) => { refusedDialect = text; },
                observeFailure: (seen) => { observedFailure = seen; },
                cost,
              });
            }
            const through = passthrough!;
            if (targetAsked.stream === true) {
              let rewrite = through.rewriter();
              // Only the harness's own request decides this, so a retry or a connection known to refuse the field still hides usage the provider sends unasked; Catalogue still counts it.
              const hideUsage = through.asksStreamUsage && !harnessAsksUsage;
              const watched = interacting ? noteMadeStreamed(database, principal, targetConnection.connectionId, targetConnection.generation, output) : output;
              const relay = (sent: UpstreamCallV1) =>
                relayModelAnswer(forward, response, sent, token, principal, stop, rewrite, watched, assertDispatchable, hideUsage, cost);
              let relayed = await relay(call);
              const retry = relayed.outputStarted ? undefined : withoutStreamUsage(relayed.status, relayed.body);
              if (retry !== undefined) {
                rewrite = through.rewriter();
                relayed = await relay(retry);
                usageRetried = true;
              }
              const streamed = { providerRequestId: relayed.providerRequestId, usage: relayed.usage };
              if (relayed.status !== undefined && (relayed.status < 200 || relayed.status > 299)) {
                const refusal = providerRefusal(targetConnection, relayed.body?.toString("utf8") ?? "");
                observedFailure = refusal.said;
                return {
                  outcome: "provider_rejected",
                  status: relayed.status,
                  accountLimited: refusal.accountLimited,
                  retryAfterMs: relayed.retryAfterMs,
                  ...streamed,
                  noEffectEvidence: providerErrorCode(targetConnection, call.path, relayed.body?.toString("utf8") ?? ""),
                };
              }
              if (relayed.completed && relayed.outputStarted && (rewrite === undefined || rewrite.succeeded())) {
                witness?.saw(token, "model", model);
                rememberRefusal();
                return { outcome: "completed", completion: "stream", ...streamed };
              }
              return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: relayed.outputStarted, ...streamed };
            }
            const answer = await forward(call, token, principal, stop, undefined, undefined, assertDispatchable);
            const answered = { providerRequestId: providerRequestId(answer.headers), usage: usageFromBody(answer.body) };
            const answerRetryAfterMs = retryAfterMs(answer.headers, targetConnection, answer.status, answer.body);
            if (answer.status < 200 || answer.status > 299) {
              const refusal = providerRefusal(targetConnection, answer.body);
              observedFailure = refusal.said;
              return {
                outcome: "provider_rejected",
                status: answer.status,
                accountLimited: refusal.accountLimited,
                retryAfterMs: answerRetryAfterMs,
                ...answered,
                noEffectEvidence: providerErrorCode(targetConnection, call.path, answer.body),
              };
            }
            // A provider's own endpoints answer as audio and text as well as JSON, so the answer is kept as it came, up to the answer bound.
            if (ownEndpoint(targetPath) !== undefined) {
              if (interacting) noteMadeWhole(database, principal, targetConnection.connectionId, targetConnection.generation, answer.body);
              output.emit(answer.media ?? Buffer.from(answer.body, "utf8"), () => true);
              output.finishStream(answer.media !== undefined ? answer.headers["content-type"]!.split(";")[0]!.trim().toLowerCase() : allowedContentType(answer.headers["content-type"]) ?? "text/plain; charset=utf-8");
              witness?.saw(token, "model", model);
              // Speech is billed by the characters of its input text on some models, and answers as bare audio.
              const spoken = targetPath === "/v1/audio/speech" && typeof targetAsked.input === "string" ? { inputCharacters: [...targetAsked.input].length } : undefined;
              return { outcome: "completed", completion: "stream", ...answered, ...(spoken === undefined ? {} : { usage: { ...answered.usage, ...spoken } }) };
            }
            let value: WireObject | undefined;
            try { value = through.whole(answer.body); }
            catch { return { outcome: "effect_unknown", reason: "process_crash", outputStarted: false, ...answered }; }
            if (value === undefined || refuses(value)) {
              return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false, ...answered };
            }
            const canonical = canonicalJson(value);
            if (canonical === undefined) return { outcome: "effect_unknown", reason: "process_crash", outputStarted: false, ...answered };
            output.completeJson(pricedJson(canonical, cost(answered.usage)));
            witness?.saw(token, "model", model);
            return { outcome: "completed", completion: "json", ...answered };
          } catch (error) {
            if (error instanceof OutboundTransportError) {
              if (error.dispatch !== "not_sent") return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false };
              return {
                outcome: "proved_not_dispatched",
                reason: "transport_not_sent",
                ...(error.phase === undefined || error.code === "stopped"
                  ? {}
                  : { message: error.message.startsWith("the proxy ") ? `Connect could not reach ${targetConnection.label}: ${error.message}.` : `Connect could not reach ${targetConnection.label}. Check the network connection.` }),
              };
            }
            if (error instanceof ModelDispatchabilityError) return { outcome: "proved_not_dispatched", reason: error.reason };
            if (error instanceof EndpointRefusal && error.kind === "unsupported_model_dialect") refusedDialect = error.plain;
            if (error instanceof EndpointRefusal && error.kind === "sign_in_unavailable") closedSignIn = error.plain;
            if (error instanceof EndpointRefusal && error.status === 503 && (error.kind === "credential_unavailable" || error.kind === "subscription_unavailable")) credentialLate = true;
            if (error instanceof EndpointRefusal && error.dispatch === "not_sent") {
              return {
                outcome: "proved_not_dispatched",
                reason: error.kind === "invalid_grant"
                  ? "authority_changed_before_send"
                  : error.kind === "credential_unavailable" || error.kind === "subscription_unavailable"
                    ? "credential_unavailable_before_send"
                    : error.kind === "unsupported_model_dialect" ? "unsupported_dialect_before_send"
                      : error.kind === "connection_busy" ? "connection_busy_before_send" : "unsafe_endpoint_before_send",
                message: error.plain,
              };
            }
            return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false };
          }
        })),
      };
      const held = { invocationId };
      inFlight.add(held);
      const outcome = await modelDelivery.deliver(delivery).finally(() => inFlight.delete(held));
      if (!dispatched && outcome.status === "completed") {
        const prior = currentModelAttempt(database, invocationId);
        if (!prior || !live() || !allowed(prior) || !connectedRow(prior.connectionId, prior.connectionGeneration)
          || (linkedContext && prior.upstreamModelId !== model) || (linked && !linked.valid())
          || (remembered && memory && !memoryStillCurrent(database, memory, remembered.notes))) {
          response.off("close", halt);
          send(response, 409, failure("The saved answer is no longer available for this request.", "invalid_grant"));
          return;
        }
      }
      if (asked.stream === true && response.headersSent && !response.writableEnded) {
        if (outcome.status === "completed") response.end();
        else response.destroy();
      }
      if (outcome.status === "completed" && !response.headersSent) {
        if (outcome.output.kind === "inline_json") sendRaw(response, 200, outcome.output.canonicalJson);
        else sendArtifact(response, artifacts, outcome.output.artifactId, outcome.output.sha256, outcome.output.size);
      } else if (outcome.status === "failed" && !response.headersSent && refusedDialect !== undefined) {
        send(response, 400, failure(refusedDialect, "unsupported_model_dialect"));
      } else if (outcome.status === "failed" && !response.headersSent && closedSignIn !== undefined) {
        refuse(response, closedSignIn, "sign_in_unavailable");
      } else if (outcome.status === "failed" && !response.headersSent) {
        const settled = currentModelAttempt(database, outcome.invocationId);
        const rest = settled?.providerStatus === undefined || settled.providerStatus === 429 ? soonestRest(route!.targets.filter(here)) : undefined;
        // Every connection for the model is held, from before this call or by it: one answer says why and the earliest time to try again.
        const held = settled === undefined || settled.providerStatus === 429 ? rest : undefined;
        const status = settled?.providerStatus ?? (held !== undefined && held.reason !== "provider_unavailable" ? 429 : 503);
        const retry = rest?.ms ?? settled?.providerRetryAfterMs ?? (settled?.providerStatus === undefined && credentialLate ? 1000 : undefined);
        const heldText = held === undefined ? undefined
          : `Every connection for ${model} is ${held.reason === "provider_unavailable" ? "resting because its provider could not be reached" : "held because its provider is limiting calls"}. Try again in ${plainWait(held.ms)}.`;
        // The provider's own words when it refused, in the error shape of the dialect the agent spoke; Connect's sentence when Connect was the cause.
        const said = settled?.providerStatus === undefined ? undefined : observedFailure;
        const body = JSON.stringify(providerFailure(spokeOn(admitted.path), status, said === undefined
          ? { message: heldText ?? outcome.message, type: outcome.reason }
          : { ...said, message: [withoutSecrets(said.message) || outcome.message, heldText].filter((part) => part !== undefined && part.length > 0).join(" ") },
        said === undefined ? undefined : retry));
        if (retry === undefined) response.writeHead(status, { ...headers, "content-length": Buffer.byteLength(body) });
        else response.writeHead(status, { ...headers, "retry-after": String(Math.ceil(retry / 1000)), "content-length": Buffer.byteLength(body) });
        response.end(body);
      } else if (outcome.status === "effect_unknown" && !response.headersSent) {
        send(response, 502, failure("The model did not answer.", "upstream_unavailable"));
      }
      if (dispatched && outcome.status === "completed" && linked) {
        try {
          const answer = answerOf({ artifacts, path, answeredGemini: false, output: outcome.output });
          if (answer) linked.completed(answer);
        } catch { /* An unverifiable reply leaves the page unread. */ }
      } else if (dispatched && !linkedContext && !resume.follows(principal) && outcome.status === "completed" && memory !== undefined) captureMemoryTurn({ database, artifacts, path, answeredGemini: geminiCall !== undefined || geminiAnswer !== undefined, output: outcome.output, memory });
    } else if (connection !== undefined) {
      let call: UpstreamCallV1;
      if (geminiCall !== undefined) {
        call = { connection, requestPath: path, ...geminiNativeUpstream(geminiCall, countModel, asked), carried: {}, anthropic: false };
      } else if (connection.wireProfile === "gemini_api") {
        let geminiRequest: WireObject;
        try {
          const usageKey = `${connection.connectionId}:${connection.generation}`;
          geminiRequest = modelDialects.gemini.fromChat(modelDialects.messages.toChat(asked), { usageKey, streaming: false })!;
        } catch (error) {
          const what = error instanceof GeminiDialectRefusal ? error.message : "this request";
          send(response, 400, failure(`The Gemini connection ${connection.label} cannot count ${what}.`, "unsupported_model_dialect"));
          response.off("close", halt);
          return;
        }
        // countTokens takes a system instruction and tools only inside a whole generateContent request.
        call = {
          connection,
          requestPath: path,
          path: `/models/${encodeURIComponent(countModel)}:countTokens`,
          search: "",
          body: JSON.stringify({ generateContentRequest: { model: `models/${countModel}`, ...geminiRequest } }),
          carried: {},
          anthropic: false,
        };
      } else {
        call = {
          connection,
          requestPath: path,
          path: upstreamPath,
          search: search,
          body: JSON.stringify({ ...(remembered?.request ?? asked), model: countModel }),
          carried: carriedFrom(request),
          anthropic: anthropicDialect(path),
        };
      }
      try {
        const answer = await forward(linkedContext ? { ...call, linkedContext } : call, token, principal, stop, undefined, undefined, checkMemory);
        if (answer.status < 200 || answer.status > 299) {
          const said = providerRefusal(connection, answer.body).said;
          send(response, answer.status, said === undefined
            ? failure("The model upstream rejected the request.", "upstream_rejected")
            : providerFailure(spokeOn(admitted.path), answer.status, { ...said, message: withoutSecrets(said.message) || "The model upstream rejected the request." }, undefined));
        } else if (connection.wireProfile !== "gemini_api" || geminiCall !== undefined) sendRaw(response, answer.status, answer.body);
        else {
          const total = geminiTokenCount(answer.body);
          if (total === undefined) send(response, 502, failure("The model answered with an invalid token count.", "upstream_unavailable"));
          else sendRaw(response, answer.status, JSON.stringify({ input_tokens: total }));
        }
      } catch (error) {
        if (error instanceof EndpointRefusal) send(response, error.status, failure(error.plain, error.kind), retryLater(error.status));
        else send(response, 502, failure("The model did not answer.", "upstream_unavailable"));
      }
    }
    response.off("close", halt);
    return;
  };

  /** Settles every call still in flight as effect unknown after a process crash, as the restart sweep would. */
  const settleInFlight = (): void => {
    const at = new Date().toISOString();
    for (const { invocationId } of inFlight) {
      const attempt = currentModelAttempt(database, invocationId);
      if (attempt?.status === "admitted") settleModelInvocation(database, invocationId, attempt.attemptId, { outputStarted: false, terminalClass: "effect_unknown", effectReason: "process_crash" }, at);
    }
  };

  return { answer, settleInFlight };
};
