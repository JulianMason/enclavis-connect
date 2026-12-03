import type { ServerResponse } from "node:http";
import type { ModelOutputObserverV1, ModelPhysicalResultV1 } from "../../catalogue/model-delivery.js";
import type { ModelConnectionRow } from "../persistence/model-connection-store.js";
import { canonicalJson } from "../canonical-json.js";
import { anthropicToChatCompletion, createAnthropicToChatStreamRewriter } from "./anthropic-native.js";
import type { EndpointWitness } from "./canary-witness.js";
import { createResponsesToChatCompletionsStreamRewriter, responseFailureOf, responsesToChatCompletion, responsesToChatCompletions } from "./codex-chat-compat.js";
import { chatSseToGemini, createChatToGeminiStreamRewriter } from "./gemini-inbound.js";
import { chatCompletionToSse, createGeminiToChatStreamRewriter, geminiLostSignature, geminiToChatCompletion, type GeminiNativeCallV1 } from "./gemini-native.js";
import { relayModelAnswer, type ModelForward } from "./model-endpoint-relay.js";
import { refuses, type AuthenticatedPrincipal, type UpstreamCallV1 } from "./model-endpoint-primitives.js";
import { codexFailureEvidence, codexFailureStatus, providerErrorCode, providerRequestId, retryAfterMs, usageFromBody } from "./model-usage.js";
import { chatToMessage, chatToResponse, composeRewriters, createChatToMessagesStreamRewriter, createChatToResponsesStreamRewriter, type ModelConversionFailure, type ModelConversionState, type ModelStreamRewriter } from "./opencode-responses-compat.js";
import type { WireObject } from "./wire-value.js";

/** One model call Connect answers in a dialect other than the one its upstream speaks. */
export interface TranslatedCallV1 {
  readonly forward: ModelForward;
  readonly response: ServerResponse;
  readonly call: UpstreamCallV1;
  readonly token: string | undefined;
  readonly principal: AuthenticatedPrincipal;
  readonly stop: AbortController;
  readonly output: ModelOutputObserverV1;
  readonly assertDispatchable: () => void;
  readonly witness: EndpointWitness | undefined;
  readonly connection: ModelConnectionRow;
  readonly asked: WireObject;
  readonly path: string;
  readonly model: string;
  readonly geminiAnswer: GeminiNativeCallV1 | undefined;
  readonly nativeGemini: boolean;
  readonly nativeMessages: boolean;
  /** The client asked for a stream, so the answer is relayed as it arrives. */
  readonly streaming: boolean;
  readonly codexChatCompatibility: boolean;
  readonly codexMessagesCompatibility: boolean;
  readonly codexCompatibility: boolean;
  readonly usageKey: string;
  readonly harnessAsksUsage: boolean;
  readonly oneCall: boolean;
  readonly withoutStreamUsage: (status: number | undefined, body: string | Buffer | undefined) => UpstreamCallV1 | undefined;
  readonly usageRetried: () => void;
  readonly rememberRefusal: () => void;
  readonly refuse: (text: string | undefined) => void;
  readonly observeCodexFailure: (failure: ModelConversionFailure | undefined) => void;
}

const answerGemini = (c: TranslatedCallV1, chatSse: string, requestId: string | undefined, usage: ReturnType<typeof usageFromBody>): ModelPhysicalResultV1 => {
  const { output, witness, token, model } = c;
  const gemini = canonicalJson(chatSseToGemini(chatSse, model));
  if (gemini === undefined) return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false, providerRequestId: requestId, usage };
  output.completeJson(gemini);
  witness?.saw(token, "model", model);
  return { outcome: "completed", completion: "json", providerRequestId: requestId, usage };
};

/** The rewriter from the Chat stream to the dialect the client asked in, after `decoder` turns the upstream's stream into Chat. */
const clientRewriter = (c: TranslatedCallV1, decoder: ModelStreamRewriter | undefined): ModelStreamRewriter => {
  const encoder = c.geminiAnswer !== undefined ? createChatToGeminiStreamRewriter(c.model) : c.path === "/v1/chat/completions" ? undefined : c.path === "/v1/messages" ? createChatToMessagesStreamRewriter(c.asked) : createChatToResponsesStreamRewriter(c.asked);
  return quietFailure(encoder === undefined ? decoder! : decoder === undefined ? encoder : composeRewriters(decoder, encoder));
};

/** A stream that fails before it has said anything writes nothing, so the call ends as refused, as a buffered one does. */
const quietFailure = (inner: ModelStreamRewriter): ModelStreamRewriter => {
  let spoken = false;
  const pass = (bytes: Buffer): Buffer => {
    if (!spoken && inner.done() && !inner.succeeded()) return Buffer.alloc(0);
    spoken ||= bytes.byteLength > 0;
    return bytes;
  };
  return { push: (bytes) => pass(inner.push(bytes)), pushEvent: (event) => pass(inner.pushEvent(event)), finish: () => pass(inner.finish()), done: () => inner.done(), succeeded: () => inner.succeeded() };
};

/** A streamed answer relayed through its rewriters event by event, as the upstream sends it. */
const answerStreaming = async (c: TranslatedCallV1, decoder: () => ModelStreamRewriter | undefined): Promise<ModelPhysicalResultV1> => {
  const { forward, response, call, token, principal, stop, output, assertDispatchable, witness, connection, model, nativeGemini, codexCompatibility } = c;
  let rewrite = clientRewriter(c, decoder());
  let relayed = await relayModelAnswer(forward, response, call, token, principal, stop, rewrite, false, output, assertDispatchable);
  const retry = relayed.outputStarted ? undefined : c.withoutStreamUsage(relayed.status, relayed.body);
  if (retry !== undefined) { rewrite = clientRewriter(c, decoder()); relayed = await relayModelAnswer(forward, response, retry, token, principal, stop, rewrite, false, output, assertDispatchable); c.usageRetried(); }
  const { providerRequestId: requestId, usage } = relayed;
  if (relayed.status !== undefined && (relayed.status < 200 || relayed.status > 299)) {
    const body = relayed.body?.toString("utf8") ?? "";
    // A past tool call Gemini refuses for its lost signature is answered with that cause, typed as a dialect gap.
    const refusedDialect = nativeGemini ? geminiLostSignature(connection.label, relayed.status, body) : undefined;
    c.refuse(refusedDialect);
    return { outcome: "provider_rejected", status: relayed.status, retryAfterMs: relayed.retryAfterMs, providerRequestId: requestId, usage, noEffectEvidence: providerErrorCode(connection, call.path, body), ...(refusedDialect === undefined ? {} : { message: refusedDialect }) };
  }
  if (relayed.completed && relayed.outputStarted && rewrite.succeeded()) { witness?.saw(token, "model", model); c.rememberRefusal(); return { outcome: "completed", completion: "stream", providerRequestId: requestId, usage }; }
  // A stream that failed before any output went out is a refusal, as the buffered call reads it.
  if (!relayed.outputStarted && (relayed.failure !== undefined || rewrite.done() && !rewrite.succeeded())) {
    const failure = responseFailureOf(relayed.failure);
    if (codexCompatibility) c.observeCodexFailure(failure);
    return { outcome: "provider_rejected", status: codexFailureStatus(failure), message: "The model did not answer.", retryAfterMs: relayed.retryAfterMs ?? failure?.retryAfterMs, noEffectEvidence: codexFailureEvidence(connection, failure), providerRequestId: requestId, usage };
  }
  return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: relayed.outputStarted, providerRequestId: requestId, usage };
};

/** A call to an upstream that speaks Anthropic Messages or Gemini natively. */
export const answerNative = async (c: TranslatedCallV1): Promise<ModelPhysicalResultV1> => {
  const { forward, call, token, principal, stop, output, assertDispatchable, witness, connection: targetConnection, asked, path, model, geminiAnswer, nativeGemini, nativeMessages, streaming, usageKey, harnessAsksUsage, oneCall } = c;
  const withUsage = path !== "/v1/chat/completions" || harnessAsksUsage;
  if (streaming) return answerStreaming(c, () => nativeMessages ? createAnthropicToChatStreamRewriter(model, withUsage) : createGeminiToChatStreamRewriter(model, usageKey, withUsage, oneCall));
  const answer = await forward(call, token, principal, stop, undefined, false, assertDispatchable);
  const answerProviderRequestId = providerRequestId(answer.headers);
  const answerUsage = usageFromBody(answer.body);
  const answerRetryAfterMs = retryAfterMs(answer.headers);
  if (answer.status < 200 || answer.status > 299) {
    // A past tool call Gemini refuses for its lost signature is answered with that cause, typed as a dialect gap.
    const refusedDialect = nativeGemini ? geminiLostSignature(targetConnection.label, answer.status, answer.body) : undefined;
    c.refuse(refusedDialect);
    return { outcome: "provider_rejected", status: answer.status, retryAfterMs: answerRetryAfterMs, providerRequestId: answerProviderRequestId, usage: answerUsage, noEffectEvidence: providerErrorCode(targetConnection, call.path, answer.body), ...(refusedDialect === undefined ? {} : { message: refusedDialect }) };
  }
  const chat = nativeMessages ? anthropicToChatCompletion(answer.body, model) : geminiToChatCompletion(answer.body, model, usageKey, oneCall);
  const stream = chat === undefined ? undefined : chatCompletionToSse(chat, withUsage);
  if (chat === undefined || stream === undefined) return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
  if (geminiAnswer !== undefined) return answerGemini(c, stream, answerProviderRequestId, answerUsage);
  const value = path === "/v1/chat/completions" ? chat : path === "/v1/messages" ? chatToMessage(stream, asked) : chatToResponse(stream, asked);
  if (refuses(value)) return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
  const canonical = canonicalJson(value);
  if (canonical === undefined) return { outcome: "effect_unknown", reason: "process_crash", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
  output.completeJson(canonical);
  witness?.saw(token, "model", model);
  return { outcome: "completed", completion: "json", providerRequestId: answerProviderRequestId, usage: answerUsage };
};

/** A call to a Chat or Codex upstream answered in the harness's own dialect. */
export const answerCompatible = async (c: TranslatedCallV1): Promise<ModelPhysicalResultV1> => {
  const { forward, call, token, principal, stop, output, assertDispatchable, witness, connection: targetConnection, asked, path, model, geminiAnswer, streaming, codexChatCompatibility, codexMessagesCompatibility, codexCompatibility, harnessAsksUsage, rememberRefusal } = c;
  if (streaming) return answerStreaming(c, () => codexCompatibility ? createResponsesToChatCompletionsStreamRewriter(asked, !codexChatCompatibility || harnessAsksUsage) : undefined);
  let answer = await forward(call, token, principal, stop, undefined, true, assertDispatchable);
  const retry = c.withoutStreamUsage(answer.status, answer.body);
  if (retry !== undefined) { answer = await forward(retry, token, principal, stop, undefined, true, assertDispatchable); c.usageRetried(); }
  const answerProviderRequestId = providerRequestId(answer.headers);
  const answerUsage = usageFromBody(answer.body);
  const answerRetryAfterMs = retryAfterMs(answer.headers);
  if (answer.status < 200 || answer.status > 299) return { outcome: "provider_rejected", status: answer.status, retryAfterMs: answerRetryAfterMs, providerRequestId: answerProviderRequestId, usage: answerUsage, noEffectEvidence: providerErrorCode(targetConnection, call.path, answer.body) };
  const conversion: ModelConversionState = { done: false, succeeded: false, failed: false };
  const chatBody = codexCompatibility ? responsesToChatCompletions(answer.body, asked, conversion, !codexChatCompatibility || harnessAsksUsage) : answer.body;
  // The converter's bounded error is a controlled response, not a
  // successful model output. End this buffered call before
  // Catalogue's output observer or canary sees it.
  const rejected = (): ModelPhysicalResultV1 => { c.observeCodexFailure(conversion.failure); return { outcome: "provider_rejected", status: codexFailureStatus(conversion.failure), message: "The model did not answer.", retryAfterMs: answerRetryAfterMs ?? conversion.failure?.retryAfterMs, noEffectEvidence: codexFailureEvidence(targetConnection, conversion.failure), providerRequestId: answerProviderRequestId, usage: answerUsage }; };
  const converted = (): boolean => conversion.done && conversion.succeeded && !conversion.failed;
  if (codexCompatibility && !converted()) return rejected();
  if (geminiAnswer !== undefined) return answerGemini(c, chatBody, answerProviderRequestId, answerUsage);
  const value = codexChatCompatibility ? responsesToChatCompletion(answer.body, asked) : codexMessagesCompatibility ? chatToMessage(chatBody, asked) : path === "/v1/messages" ? chatToMessage(answer.body, asked) : chatToResponse(answer.body, asked);
  if (refuses(value)) return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
  const canonical = canonicalJson(value);
  if (canonical === undefined) return { outcome: "effect_unknown", reason: "process_crash", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
  output.completeJson(canonical);
  witness?.saw(token, "model", model); rememberRefusal();
  return { outcome: "completed", completion: "json", providerRequestId: answerProviderRequestId, usage: answerUsage };
};
