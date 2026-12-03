import type { ServerResponse } from "node:http";
import type { ModelOutputObserverV1, ModelPhysicalResultV1 } from "../../catalogue/model-delivery.js";
import type { ModelConnectionRow } from "../persistence/model-connection-store.js";
import { canonicalJson } from "../canonical-json.js";
import { anthropicToChatCompletion } from "./anthropic-native.js";
import type { EndpointWitness } from "./canary-witness.js";
import { responsesToChatCompletion, responsesToChatCompletions } from "./codex-chat-compat.js";
import { chatSseToGemini } from "./gemini-inbound.js";
import { chatCompletionToSse, createGeminiToChatStreamRewriter, geminiLostSignature, geminiToChatCompletion, type GeminiNativeCallV1 } from "./gemini-native.js";
import { relayModelAnswer, type ModelForward } from "./model-endpoint-relay.js";
import { codexFailureEvidence, codexFailureStatus, providerErrorCode, providerRequestId, refuses, retryAfterMs, usageFromBody, type AuthenticatedPrincipal, type UpstreamCallV1 } from "./model-endpoint-primitives.js";
import { chatToMessage, chatToMessages, chatToResponse, chatToResponses, type ModelConversionFailure, type ModelConversionState } from "./opencode-responses-compat.js";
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
  readonly nativeGeminiStreaming: boolean;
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
  const { response, output, witness, token, model, geminiAnswer } = c;
  const gemini = canonicalJson(chatSseToGemini(chatSse, model));
  if (gemini === undefined) return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false, providerRequestId: requestId, usage };
  if (geminiAnswer?.method === "streamGenerateContent") { const body = `data: ${gemini}\r\n\r\n`; response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" }); output.emit(Buffer.from(body), () => response.write(body)); output.finishStream("text/event-stream"); }
  else output.completeJson(gemini);
  witness?.saw(token, "model", model);
  return { outcome: "completed", completion: geminiAnswer?.method === "streamGenerateContent" ? "stream" : "json", providerRequestId: requestId, usage };
};

/** A call to an upstream that speaks Anthropic Messages or Gemini natively. */
export const answerNative = async (c: TranslatedCallV1): Promise<ModelPhysicalResultV1> => {
  const { forward, response, call, token, principal, stop, output, assertDispatchable, witness, connection: targetConnection, asked, path, model, geminiAnswer, nativeGemini, nativeMessages, nativeGeminiStreaming, usageKey, harnessAsksUsage, oneCall } = c;
  if (nativeGeminiStreaming) {
    const rewrite = createGeminiToChatStreamRewriter(model, usageKey, harnessAsksUsage, oneCall);
    const relayed = await relayModelAnswer(forward, response, call, token, principal, stop, rewrite, false, output, assertDispatchable);
    if (relayed.status !== undefined && (relayed.status < 200 || relayed.status > 299)) {
      const refusedDialect = geminiLostSignature(targetConnection.label, relayed.status, relayed.body?.toString("utf8") ?? "");
      c.refuse(refusedDialect);
      return { outcome: "provider_rejected", status: relayed.status, retryAfterMs: relayed.retryAfterMs, providerRequestId: relayed.providerRequestId, usage: relayed.usage, noEffectEvidence: providerErrorCode(targetConnection, call.path, relayed.body?.toString("utf8") ?? ""), ...(refusedDialect === undefined ? {} : { message: refusedDialect }) };
    }
    if (relayed.completed && relayed.outputStarted && rewrite.succeeded()) { witness?.saw(token, "model", model); return { outcome: "completed", completion: "stream", providerRequestId: relayed.providerRequestId, usage: relayed.usage }; }
    return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: relayed.outputStarted, providerRequestId: relayed.providerRequestId, usage: relayed.usage };
  }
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
  const stream = chat === undefined ? undefined : chatCompletionToSse(chat, path !== "/v1/chat/completions" || harnessAsksUsage);
  if (chat === undefined || stream === undefined) return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
  if (geminiAnswer !== undefined) return answerGemini(c, stream, answerProviderRequestId, answerUsage);
  if (asked.stream === true) {
    const body = path === "/v1/chat/completions" ? stream : path === "/v1/messages" ? chatToMessages(stream, asked) : chatToResponses(stream, asked);
    response.writeHead(answer.status, { "content-type": "text/event-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    output.emit(Buffer.from(body), () => response.write(body));
    output.finishStream("text/event-stream");
    witness?.saw(token, "model", model);
    return { outcome: "completed", completion: "stream", providerRequestId: answerProviderRequestId, usage: answerUsage };
  }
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
  const { forward, response, call, token, principal, stop, output, assertDispatchable, witness, connection: targetConnection, asked, path, model, geminiAnswer, codexChatCompatibility, codexMessagesCompatibility, codexCompatibility, harnessAsksUsage, rememberRefusal } = c;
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
  if (asked.stream === true) {
    const body = codexChatCompatibility ? chatBody : codexMessagesCompatibility ? chatToMessages(chatBody, asked) : path === "/v1/messages" ? chatToMessages(chatBody, asked) : chatToResponses(chatBody, asked, conversion);
    const bytes = Buffer.from(body);
    if ((path === "/v1/responses" || path === "/v1/responses/compact") && !converted()) return rejected();
    response.writeHead(answer.status, { "content-type": "text/event-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    output.emit(bytes, () => response.write(bytes));
    output.finishStream("text/event-stream");
    witness?.saw(token, "model", model); rememberRefusal();
    return { outcome: "completed", completion: "stream", providerRequestId: answerProviderRequestId, usage: answerUsage };
  }
  const value = codexChatCompatibility ? responsesToChatCompletion(answer.body, asked) : codexMessagesCompatibility ? chatToMessage(chatBody, asked) : path === "/v1/messages" ? chatToMessage(answer.body, asked) : chatToResponse(answer.body, asked);
  if (refuses(value)) return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
  const canonical = canonicalJson(value);
  if (canonical === undefined) return { outcome: "effect_unknown", reason: "process_crash", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
  output.completeJson(canonical);
  witness?.saw(token, "model", model); rememberRefusal();
  return { outcome: "completed", completion: "json", providerRequestId: answerProviderRequestId, usage: answerUsage };
};
