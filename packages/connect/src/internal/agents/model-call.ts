import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { listCatalogueModels, listModelConnections } from "../persistence/model-connection-store.js";
import { readDefaultModelRoute } from "../persistence/model-route-store.js"; import { catalogueRouteId, modelRouteFor, modelSwitchedOffText } from "../persistence/model-switch-store.js";
import { findLiveAttachment, type AttachmentRow } from "../persistence/attachment-store.js";
import { OutboundTransportError } from "../upstream/http-request.js";
import { chatToAnthropic, speaksMessagesOnly, translatedToMessages } from "./anthropic-native.js";
import { chatRequestToResponses, completedCodexResponse } from "./codex-chat-compat.js";
import { hasAdditionalTools, lowerOllamaAdditionalTools, messagesToChat, needsChatCompatibility, responsesToChat, type ModelConversionFailure } from "./opencode-responses-compat.js";
import { parseWireObject, type WireObject } from "./wire-value.js";
import { createOllamaAdditionalToolsStreamRewriter } from "./ollama-additional-tools.js";
import { GeminiDialectRefusal, geminiNativeUpstream, chatToGemini, geminiTokenCount, type GeminiNativeCallV1 } from "./gemini-native.js";
import { geminiToChatRequest } from "./gemini-inbound.js";
import { canonicalJson } from "../canonical-json.js";
import { ModelDispatchabilityError, type ModelDeliveryOwnerV1, type ModelPhysicalResultV1 } from "../../catalogue/model-delivery.js";
import { currentModelAttempt, markConnectionCheck } from "../persistence/invocation-store.js";
import { answerCompatible, answerNative, type TranslatedCallV1 } from "./model-endpoint-translated.js";
import { askStreamUsage, refusesStreamUsage, relayModelAnswer } from "./model-endpoint-relay.js";
import { EndpointRefusal, refuses, maximumCallsAtOnce, claudeLocalModelAlias, affinityPattern, headers, send, sendRaw, sendArtifact, failure, countsTokensOnly, type AuthenticatedPrincipal, type ModelEndpointOptions, type UpstreamCallV1 } from "./model-endpoint-primitives.js";
import { providerErrorCode, providerRequestId, retryAfterMs, usageFromBody } from "./model-usage.js";
import { anthropicDialect, carriedFrom, normalizeCodexSubscriptionRequest, openCodeSessionHeaders, type createUpstreamForward } from "./model-upstream.js";
import type { createHostedModelRelay } from "./model-endpoint-hosted.js";
import type { CallSlots } from "./model-endpoint-mcp.js";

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
}

type ModelCallOptions = Pick<ModelEndpointOptions, "database" | "grants" | "modelDelivery" | "artifacts" | "witness"> & {
  readonly forward: ReturnType<typeof createUpstreamForward>;
  readonly slots: CallSlots;
  readonly relayHostedModel: ReturnType<typeof createHostedModelRelay>["relayHostedModel"];
};

export const createModelCall = ({ database, grants, modelDelivery, artifacts, witness, forward, slots, relayHostedModel }: ModelCallOptions) => {
  // A connection that refused stream_options and then answered without it is
  // not asked again. This is held in memory only, so a restart asks once more.
  const refusingStreamUsage = new Set<string>();

  const answer = async (admitted: AdmittedModelCallV1): Promise<void> => {
    const { request, response, principal, attachment, token, watchedStagingCredential, search, upstreamPath, requestedModel } = admitted;
    let { path, geminiCall, asked } = admitted;
    const counted = countsTokensOnly(path);
    const affinityHeader = request.headers["x-enclavis-affinity-key"];
    const affinityKey = affinityHeader === undefined ? undefined : Array.isArray(affinityHeader) ? undefined : affinityPattern.test(affinityHeader) && principal.kind === "attachment" ? affinityHeader : undefined;
    if (affinityHeader !== undefined && affinityKey === undefined) { send(response, 400, failure("The affinity key is invalid.", "invalid_request")); return; }
    // Pi selects a custom provider as `provider/model`, but OpenAI wire
    // requests must name the model that Connect catalogued.  The provider
    // prefix is Connect-owned and has no upstream meaning.
    const routedModel = requestedModel.startsWith("enclavis-connect/") ? requestedModel.slice("enclavis-connect/".length) : requestedModel;
    const model = requestedModel === claudeLocalModelAlias && principal.agentId === "claude-code" && principal.kind === "attachment"
      ? attachment?.credentialModelKey ?? requestedModel
      : routedModel;
    if (model === undefined) { send(response, 404, failure("No connected model of that name.", "unknown_model")); return; }
    if (model.startsWith("enclavis/")) {
      if (counted) { send(response, 400, failure("Hosted token counting is not available through this contract.", "unsupported_model_dialect")); return; }
      if (slots.carrying >= maximumCallsAtOnce) { send(response, 503, failure("Connect is carrying as many model calls as it can. Ask again in a moment.", "too_many_calls")); return; }
      const idempotencyKeyHeader = request.headers["idempotency-key"];
      const idempotencyKey = Array.isArray(idempotencyKeyHeader) ? "" : idempotencyKeyHeader ?? "";
      const stop = new AbortController();
      const halt = (): void => { if (!response.writableEnded) stop.abort(); };
      response.once("close", halt);
      slots.carrying += 1;
      try { await relayHostedModel(response, principal, path, search, asked, model, token, idempotencyKey, stop.signal); }
      catch (error) { if (!response.headersSent) send(response, error instanceof EndpointRefusal ? error.status : 502, error instanceof EndpointRefusal ? failure(error.plain, error.kind) : failure("The hosted model did not answer.", "upstream_unavailable")); else if (!response.writableEnded) response.destroy(); }
      finally { response.off("close", halt); slots.carrying -= 1; }
      return;
    }
    const way = modelRouteFor(database, model); const route = way === "off" ? undefined : way;
    // A count goes where a call by this name would go: an owner's named route first, then the catalogue.
    const named = counted && route !== undefined && route.routeId !== "default" && route.routeId !== catalogueRouteId ? route.targets[0] : undefined;
    const countModel = named?.upstreamModelId ?? model;
    const connection = named !== undefined ? listModelConnections(database).find((row) => row.connectionId === named.connectionId && row.generation === named.connectionGeneration && row.lifecycleState === "connected" && row.enabled) : counted ? (() => {
      const offeredModels = listCatalogueModels(database).filter((row) => row.operationKey === model);
      const legacyRoute = readDefaultModelRoute(database);
      const offered = legacyRoute === undefined
        ? (offeredModels.length === 1 ? offeredModels[0] : undefined)
        : offeredModels.find((row) => row.connectionId === legacyRoute.connectionId && row.connectionGeneration === legacyRoute.connectionGeneration) ?? (offeredModels.length === 1 ? offeredModels[0] : undefined);
      return offered === undefined ? undefined : listModelConnections(database).find((row) => row.connectionId === offered.connectionId && row.generation === offered.connectionGeneration && row.lifecycleState === "connected" && row.enabled);
    })() : undefined;
    if (way === "off" || route === undefined && connection === undefined) { send(response, way === "off" ? 403 : 404, way === "off" ? failure(modelSwitchedOffText, "model_disabled") : failure("No connected model of that name.", "unknown_model")); return; }
    if (model !== requestedModel) asked = { ...asked, model };
    if (counted && connection === undefined) { send(response, 404, failure("No connected model of that name.", "unknown_model")); return; }
    // A native Gemini call to a model no Gemini connection serves is asked as Chat and answered as Gemini.
    const geminiAnswer = geminiCall !== undefined && !counted && route !== undefined && !route.targets.some((target) => listModelConnections(database).some((row) => row.connectionId === target.connectionId && row.wireProfile === "gemini_api")) ? geminiCall : undefined;
    if (geminiAnswer !== undefined) { try { asked = geminiToChatRequest(asked); } catch (error) { send(response, 400, failure(`Connect cannot carry ${error instanceof GeminiDialectRefusal ? error.message : "this request"} from a Gemini request to ${model}, so it did not send it.`, "unsupported_model_dialect")); return; } path = "/v1/chat/completions"; geminiCall = undefined; }
    if (slots.carrying >= maximumCallsAtOnce) { send(response, 503, failure("Connect is carrying as many model calls as it can. Ask again in a moment.", "too_many_calls")); return; }
    // An agent that walks away must not leave a call running upstream in
    // its name, so its going stops the call it started.
    const stop = new AbortController();
    const halt = (): void => { if (!response.writableEnded) stop.abort(); };
    response.once("close", halt);
    if (!counted) {
      let observedCodexFailure: ModelConversionFailure | undefined;
      let refusedDialect: string | undefined;
      const idempotencyKeyHeader = request.headers["idempotency-key"];
      const attachmentId = principal.kind === "attachment" ? principal.attachmentId : (principal.agentId === undefined ? undefined : findLiveAttachment(database, principal.agentId)?.attachmentId) ?? `grant:${principal.agentId ?? "local"}`;
      const idempotencyKey = Array.isArray(idempotencyKeyHeader) ? "" : idempotencyKeyHeader ?? "";
      const invocationId = createHash("sha256").update(idempotencyKey.length > 0 ? `${attachmentId}:${idempotencyKey}` : `${attachmentId}:${Date.now()}:${randomBytes(16).toString("hex")}`).digest("hex");
      const delivery: Parameters<ModelDeliveryOwnerV1["deliver"]>[0] = {
        identity: { invocationId, request: { attachmentId, clientRequestId: idempotencyKey.length > 0 ? idempotencyKey : invocationId, catalogueRevision: route!.revision }, resourceAddress: JSON.stringify({ schema: "ModelRouteAddressV1", authorityId: "local", routeId: route!.routeId, routeGeneration: route!.generation, modelId: model }), inputDigest: createHash("sha256").update(JSON.stringify(asked)).digest("hex"), requestInline: null, policyContext: JSON.stringify({ schema: "InvocationPolicyContextV1", version: "no_toolkit", action: "allow", sourceMinimum: "allow" }) },
        modelId: model,
        routeId: route!.routeId,
        routeGeneration: route!.generation,
        attachmentId,
        attachmentGeneration: principal.kind === "attachment" ? principal.generation : 0,
        affinityKey,
        transport: async (lease, output): Promise<ModelPhysicalResultV1> => {
          if (watchedStagingCredential) markConnectionCheck(database, invocationId);
          const targetConnection = listModelConnections(database).find((candidate) => candidate.connectionId === lease.target.connectionId && candidate.generation === lease.target.connectionGeneration && candidate.lifecycleState === "connected" && candidate.enabled);
          if (targetConnection === undefined) return { outcome: "proved_not_dispatched", reason: "target_stale_before_send" };
          const assertDispatchable = (): void => { if (!principal.isCurrent() || (principal.kind === "grant" ? grants.remainingMs(token) <= 0 : principal.budgetMs <= 0)) throw new EndpointRefusal(401, "This request's Connect grant ended before the call went out.", "invalid_grant", "not_sent"); lease.assertDispatchable(); };
          const codexChatCompatibility = targetConnection.subscriptionProfile === "codex_subscription" && path === "/v1/chat/completions";
          const codexMessagesCompatibility = targetConnection.subscriptionProfile === "codex_subscription" && path === "/v1/messages" && principal.agentId === "claude-code";
          const codexCompatibility = codexChatCompatibility || codexMessagesCompatibility;
          const nativeGemini = targetConnection.wireProfile === "gemini_api" && geminiCall === undefined;
          const nativeMessages = !nativeGemini && speaksMessagesOnly(targetConnection) && translatedToMessages(path);
          const native = nativeGemini || nativeMessages;
          const outboundAsked = { ...asked, model: lease.target.upstreamModelId };
          const compatibility = codexCompatibility || !speaksMessagesOnly(targetConnection) && targetConnection.wireProfile !== "gemini_api" && (geminiAnswer !== undefined || needsChatCompatibility(targetConnection.provider, path, outboundAsked, targetConnection.endpoint));
          const directCodexResponses = targetConnection.subscriptionProfile === "codex_subscription" && path === "/v1/responses" && !compatibility;
          const upstreamRequest = codexCompatibility ? normalizeCodexSubscriptionRequest(codexMessagesCompatibility ? { ...chatRequestToResponses(messagesToChat(outboundAsked)), stream: true } : chatRequestToResponses(outboundAsked)) : directCodexResponses ? normalizeCodexSubscriptionRequest(outboundAsked) : targetConnection.provider === "ollama" ? lowerOllamaAdditionalTools(outboundAsked) : outboundAsked;
          const usageKey = `${targetConnection.connectionId}:${targetConnection.generation}`;
          const chatUpstream = geminiCall !== undefined || native || codexCompatibility ? undefined : compatibility ? path === "/v1/messages" ? messagesToChat(outboundAsked) : path === "/v1/chat/completions" ? upstreamRequest : responsesToChat(outboundAsked) : path === "/v1/chat/completions" ? upstreamRequest : undefined;
          const chatUsage = chatUpstream === undefined || refusingStreamUsage.has(usageKey) ? undefined : askStreamUsage(chatUpstream);
          // A streamed answer Connect rewrites carries the provider usage to the harness only when the harness asked for it.
          const harnessAsksUsage = !askStreamUsage(asked).added;
          let nativeRequest: WireObject | undefined;
          let oneCall = false;
          if (native) {
            try {
              const chat: WireObject = path === "/v1/messages" ? messagesToChat(outboundAsked, nativeGemini) : path === "/v1/chat/completions" ? outboundAsked : responsesToChat(outboundAsked);
              nativeRequest = nativeMessages ? chatToAnthropic(chat) : chatToGemini(chat, usageKey);
              oneCall = chat.parallel_tool_calls === false;
            } catch (error) {
              if (error instanceof GeminiDialectRefusal) refusedDialect = `The Gemini connection ${targetConnection.label} cannot take ${error.message}. Connect did not send the request.`;
              return { outcome: "proved_not_dispatched", reason: "unsupported_dialect_before_send", ...(refusedDialect === undefined ? {} : { message: refusedDialect }) };
            }
            if (nativeRequest === undefined) {
              refusedDialect = `The connection ${targetConnection.label} cannot take this request as it was asked, as the Messages API has no field for a part of it. Connect did not send the request.`;
              return { outcome: "proved_not_dispatched", reason: "unsupported_dialect_before_send", message: refusedDialect };
            }
          }
          const streaming = geminiAnswer === undefined ? asked.stream === true : geminiAnswer.method === "streamGenerateContent";
          if (nativeMessages && streaming) nativeRequest = { ...nativeRequest, stream: true };
          const call: UpstreamCallV1 = geminiCall !== undefined ? { connection: targetConnection, requestPath: path, ...geminiNativeUpstream(geminiCall, lease.target.upstreamModelId, outboundAsked), carried: {}, anthropic: false } : { connection: targetConnection, requestPath: path, path: nativeMessages ? "/messages" : nativeGemini ? `/models/${encodeURIComponent(lease.target.upstreamModelId)}:${nativeGemini && streaming ? "streamGenerateContent" : "generateContent"}` : codexCompatibility ? "/responses" : compatibility ? "/chat/completions" : upstreamPath, search: nativeGemini && streaming ? "?alt=sse" : native || geminiAnswer !== undefined ? "" : search, body: JSON.stringify(native ? nativeRequest : codexCompatibility ? upstreamRequest : chatUsage?.request ?? chatUpstream ?? upstreamRequest), carried: native ? {} : { ...(compatibility ? {} : carriedFrom(request)), ...openCodeSessionHeaders(targetConnection, request, invocationId) }, anthropic: nativeMessages || !nativeGemini && !compatibility && anthropicDialect(path) };
          // Sent once more without the usage Connect added, and only when the
          // provider named that field in a refusal before any byte went out.
          const withoutStreamUsage = (status: number | undefined, body: string | Buffer | undefined): UpstreamCallV1 | undefined =>
            chatUsage?.added === true && refusesStreamUsage(status, body) ? { ...call, body: JSON.stringify(chatUpstream) } : undefined;
          // Recorded only once the retry without it completed, so a cut retry leaves usage on.
          let usageRetried = false;
          const rememberRefusal = (): void => {
            if (!usageRetried) return;
            refusingStreamUsage.add(usageKey);
            console.error(JSON.stringify({ event: "model_stream_usage_refused", provider: targetConnection.provider }));
          };
          const translated: TranslatedCallV1 = { forward, response, call, token, principal, stop, output, assertDispatchable, witness, connection: targetConnection, asked, path, model, geminiAnswer, nativeGemini, nativeMessages, streaming, codexChatCompatibility, codexMessagesCompatibility, codexCompatibility, usageKey, harnessAsksUsage, oneCall, withoutStreamUsage, usageRetried: () => { usageRetried = true; }, rememberRefusal, refuse: (text) => { refusedDialect = text; }, observeCodexFailure: (seen) => { observedCodexFailure = seen; } };
          slots.carrying += 1;
          try {
          if (native) return await answerNative(translated);
          if (compatibility) return await answerCompatible(translated);
          if (asked.stream === true) {
              const rewriter = () => targetConnection.provider === "ollama" && hasAdditionalTools(asked) ? createOllamaAdditionalToolsStreamRewriter(asked) : undefined;
              let rewrite = rewriter();
              // Only the harness's own request decides this, so a retry or a connection known to refuse the field still hides usage the provider sends unasked; Catalogue still counts it.
              const hideUsage = chatUpstream !== undefined && !harnessAsksUsage;
              let relayed = await relayModelAnswer(forward, response, call, token, principal, stop, rewrite, false, output, assertDispatchable, hideUsage);
              const retry = relayed.outputStarted ? undefined : withoutStreamUsage(relayed.status, relayed.body);
              if (retry !== undefined) { rewrite = rewriter(); relayed = await relayModelAnswer(forward, response, retry, token, principal, stop, rewrite, false, output, assertDispatchable, hideUsage); usageRetried = true; }
              if (relayed.status !== undefined && (relayed.status < 200 || relayed.status > 299)) return { outcome: "provider_rejected", status: relayed.status, retryAfterMs: relayed.retryAfterMs, providerRequestId: relayed.providerRequestId, usage: relayed.usage, noEffectEvidence: providerErrorCode(targetConnection, call.path, relayed.body?.toString("utf8") ?? "") };
              if (relayed.completed && relayed.outputStarted && (rewrite === undefined || rewrite.succeeded())) { witness?.saw(token, "model", model); rememberRefusal(); return { outcome: "completed", completion: "stream", providerRequestId: relayed.providerRequestId, usage: relayed.usage }; }
              return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: relayed.outputStarted, providerRequestId: relayed.providerRequestId, usage: relayed.usage };
            }
            const answer = await forward(call, token, principal, stop, undefined, false, assertDispatchable);
            const answerProviderRequestId = providerRequestId(answer.headers);
            const answerUsage = usageFromBody(answer.body);
            const answerRetryAfterMs = retryAfterMs(answer.headers);
            if (answer.status < 200 || answer.status > 299) return { outcome: "provider_rejected", status: answer.status, retryAfterMs: answerRetryAfterMs, providerRequestId: answerProviderRequestId, usage: answerUsage, noEffectEvidence: providerErrorCode(targetConnection, call.path, answer.body) };
            let value: ReturnType<typeof parseWireObject>;
            try { value = directCodexResponses ? completedCodexResponse(answer.body) : parseWireObject(JSON.parse(answer.body)); }
            catch { return { outcome: "effect_unknown", reason: "process_crash", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage }; }
            if (value === undefined || refuses(value)) return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
            const canonical = canonicalJson(value);
            if (canonical === undefined) return { outcome: "effect_unknown", reason: "process_crash", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
            output.completeJson(canonical);
            witness?.saw(token, "model", model);
            return { outcome: "completed", completion: "json", providerRequestId: answerProviderRequestId, usage: answerUsage };
          } catch (error) {
            if (error instanceof OutboundTransportError) return error.dispatch === "not_sent" ? { outcome: "proved_not_dispatched", reason: "transport_not_sent", ...(error.phase === undefined || error.code === "stopped" ? {} : { message: `Connect could not reach ${targetConnection.label}. Check the network connection.` }) } : { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false };
            if (error instanceof ModelDispatchabilityError) return { outcome: "proved_not_dispatched", reason: error.reason };
            if (error instanceof EndpointRefusal && error.kind === "unsupported_model_dialect") refusedDialect = error.plain;
            if (error instanceof EndpointRefusal && error.dispatch === "not_sent") return { outcome: "proved_not_dispatched", reason: error.kind === "invalid_grant" ? "authority_changed_before_send" : error.kind === "credential_unavailable" || error.kind === "subscription_unavailable" ? "credential_unavailable_before_send" : error.kind === "unsupported_model_dialect" ? "unsupported_dialect_before_send" : "unsafe_endpoint_before_send", message: error.plain };
            return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false };
          } finally { slots.carrying -= 1; }
        },
      };
      const outcome = await modelDelivery.deliver(delivery);
      if (asked.stream === true && response.headersSent && !response.writableEnded) {
        if (outcome.status === "completed") response.end();
        else response.destroy();
      }
      if (outcome.status === "completed" && !response.headersSent) {
        if (outcome.output.kind === "inline_json") sendRaw(response, 200, outcome.output.canonicalJson);
        else sendArtifact(response, artifacts, outcome.output.artifactId, outcome.output.sha256, outcome.output.size);
      } else if (outcome.status === "failed" && !response.headersSent && refusedDialect !== undefined) send(response, 400, failure(refusedDialect, "unsupported_model_dialect"));
      else if (outcome.status === "failed" && !response.headersSent) {
        const settled = currentModelAttempt(database, outcome.invocationId);
        const status = settled?.providerStatus ?? 503;
        const retry = settled?.providerRetryAfterMs;
        const observed = observedCodexFailure;
        const body = JSON.stringify(observed === undefined ? failure(outcome.message, outcome.reason) : { error: { message: observed.message, type: observed.type, ...(observed.code === undefined ? {} : { code: observed.code }), ...(retry === undefined ? {} : { retry_after_ms: retry }) } });
        if (retry === undefined) response.writeHead(status, { ...headers, "content-length": Buffer.byteLength(body) });
        else response.writeHead(status, { ...headers, "retry-after": String(Math.ceil(retry / 1000)), "content-length": Buffer.byteLength(body) });
        response.end(body);
      }
      else if (outcome.status === "effect_unknown" && !response.headersSent) send(response, 502, failure("The model did not answer.", "upstream_unavailable"));
    } else if (connection !== undefined) {
      let call: UpstreamCallV1;
      if (geminiCall !== undefined) call = { connection, requestPath: path, ...geminiNativeUpstream(geminiCall, countModel, asked), carried: {}, anthropic: false };
      else if (connection.wireProfile === "gemini_api") {
        let geminiRequest: WireObject;
        try { geminiRequest = chatToGemini(messagesToChat(asked), `${connection.connectionId}:${connection.generation}`); } catch (error) { send(response, 400, failure(`The Gemini connection ${connection.label} cannot count ${error instanceof GeminiDialectRefusal ? error.message : "this request"}.`, "unsupported_model_dialect")); response.off("close", halt); return; }
        // countTokens takes a system instruction and tools only inside a whole generateContent request.
        call = { connection, requestPath: path, path: `/models/${encodeURIComponent(countModel)}:countTokens`, search: "", body: JSON.stringify({ generateContentRequest: { model: `models/${countModel}`, ...geminiRequest } }), carried: {}, anthropic: false };
      } else {
        call = { connection, requestPath: path, path: upstreamPath, search: search, body: JSON.stringify({ ...asked, model: countModel }), carried: carriedFrom(request), anthropic: anthropicDialect(path) };
      }
      try {
        const answer = await forward(call, token, principal, stop);
        if (answer.status < 200 || answer.status > 299) send(response, answer.status, failure("The model upstream rejected the request.", "upstream_rejected"));
        else if (connection.wireProfile !== "gemini_api" || geminiCall !== undefined) sendRaw(response, answer.status, answer.body);
        else {
          const total = geminiTokenCount(answer.body);
          if (total === undefined) send(response, 502, failure("The model answered with an invalid token count.", "upstream_unavailable"));
          else sendRaw(response, answer.status, JSON.stringify({ input_tokens: total }));
        }
      } catch (error) { if (error instanceof EndpointRefusal) send(response, error.status, failure(error.plain, error.kind)); else send(response, 502, failure("The model did not answer.", "upstream_unavailable")); }
    }
    response.off("close", halt);
    return;
  };

  return { answer };
};
