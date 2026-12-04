import { canonicalJson } from "../canonical-json.js";
import type { ModelConnectionRow } from "../persistence/model-connection-store.js";
import {
  anthropicToChatCompletion,
  chatToAnthropic,
  createAnthropicToChatStreamRewriter,
  speaksMessagesOnly,
  translatedToMessages,
} from "./anthropic-native.js";
import {
  chatRequestToResponses,
  completedCodexResponse,
  createResponsesToChatCompletionsStreamRewriter,
  hasResponsesTerminal,
  responsesToChatCompletion,
  responsesToChatCompletions,
} from "./codex-chat-compat.js";
import { chatSseToGemini, createChatToGeminiStreamRewriter, geminiToChatRequest } from "./gemini-inbound.js";
import {
  chatCompletionToSse,
  chatToGemini,
  createGeminiToChatStreamRewriter,
  geminiLostSignature,
  geminiToChatCompletion,
} from "./gemini-native.js";
import { refuses } from "./model-endpoint-primitives.js";
import { createOllamaAdditionalToolsStreamRewriter } from "./ollama-additional-tools.js";
import {
  chatToMessage,
  chatToResponse,
  createChatToMessagesStreamRewriter,
  createChatToResponsesStreamRewriter,
  hasAdditionalTools,
  lowerOllamaAdditionalTools,
  messagesToChat,
  needsChatCompatibility,
  responsesToChat,
  type ModelConversionFailure,
  type ModelConversionState,
  type ModelStreamRewriter,
} from "./opencode-responses-compat.js";
import { isWireArray, isWireBoolean, isWireObject, isWireText, parseWireObject, type WireObject } from "./wire-value.js";

/** What one translated call needs to read and write its answer in either dialect. */
export interface DialectCallV1 {
  /** The request as the client asked it, after the door read it. */
  readonly asked: WireObject;
  readonly model: string;
  readonly usageKey: string;
  readonly streaming: boolean;
  /** The Chat stream carries usage on to the client. */
  readonly withUsage: boolean;
  readonly oneCall: boolean;
}

/** What writing one request for its upstream reads besides the request. */
export interface RequestCallV1 extends Pick<DialectCallV1, "usageKey" | "streaming"> {
  /** The conversation's stable session value, named to upstreams that cache by it. */
  readonly session?: string;
  /** The upstream keeps a cached prefix for an hour when asked. */
  readonly longCache?: boolean;
  /** The Chat upstream takes Anthropic cache marks. */
  readonly cacheMarks?: boolean;
}

/** A whole upstream answer read as one Chat stream. */
export type WholeChatV1 =
  | { readonly kind: "chat"; readonly sse: string; readonly completion?: () => unknown }
  | { readonly kind: "lost" }
  | { readonly kind: "rejected"; readonly failure: ModelConversionFailure | undefined };

/** A whole answer in the client's dialect, or why there is none. */
export type WholeAnswerV1 =
  | { readonly kind: "json"; readonly json: string }
  | { readonly kind: "failed"; readonly reason: "connection_lost" | "process_crash" };

/** One wire dialect, read and written through Chat. */
export interface ModelDialectV1 {
  /** A request asked in this dialect, as Chat for the upstream it goes to. */
  readonly toChat: (request: WireObject, upstream?: ModelDialectV1, call?: RequestCallV1) => WireObject;
  /** A Chat request as this upstream takes it, or undefined when it has no field for a part of it. */
  readonly fromChat: (chat: WireObject, call: RequestCallV1) => WireObject | undefined;
  /** This upstream's stream rewritten as Chat, when it is not Chat already. */
  readonly decoder: (call: DialectCallV1) => ModelStreamRewriter | undefined;
  /** A Chat stream rewritten in this client dialect, when it is not Chat already. */
  readonly encoder: (call: DialectCallV1) => ModelStreamRewriter | undefined;
  /** This upstream's whole answer read as a Chat stream. */
  readonly decodeWhole: (body: string, call: DialectCallV1) => WholeChatV1;
  /** A whole Chat answer written in this client dialect. */
  readonly encodeWhole: (whole: Extract<WholeChatV1, { kind: "chat" }>, call: DialectCallV1) => WholeAnswerV1;
  /** The upstream path this dialect is asked on. */
  readonly upstreamPath: (upstreamModelId: string, streaming: boolean) => string;
  /** This upstream's own query, or undefined to carry the client's. */
  readonly search: ((streaming: boolean) => string) | undefined;
  /** Whether this client's query is carried upstream. */
  readonly carriesSearch: boolean;
  /** The end of a whole answer asked for as a stream, or undefined when it is asked for as JSON. */
  readonly wholeTerminal: ((body: string) => boolean) | undefined;
  /** Connect asks this upstream for the usage of a streamed call. */
  readonly asksStreamUsage: boolean;
  /** Connect speaks this provider's own API: no session headers, and a request it cannot carry is refused before it is sent. */
  readonly native: boolean;
  readonly takesTopK: boolean;
  /** This upstream's answer goes out with the Anthropic headers. */
  readonly anthropic: boolean;
  /** This upstream's failure, when it stated one, is shown to the client in its own words. */
  readonly showsFailure: boolean;
  /** The cause a refusal by this upstream names, typed as a dialect gap. */
  readonly refusal: ((label: string, status: number, body: string) => string | undefined) | undefined;
  /** The refusal for a request this upstream has no field for. */
  readonly untranslatable?: (label: string) => string;
}

/** A Chat completion read as a stream, so each client dialect writes it from one form. */
const wholeFromChat = (chat: WireObject | undefined, call: DialectCallV1): WholeChatV1 => {
  const sse = chat === undefined ? undefined : chatCompletionToSse(chat, call.withUsage);
  if (chat === undefined || sse === undefined) return { kind: "lost" };
  return { kind: "chat", sse, completion: () => chat };
};

/** A value refused or not writable as canonical JSON is not an answer. */
const answerFrom = (value: unknown): WholeAnswerV1 => {
  if (refuses(value)) return { kind: "failed", reason: "connection_lost" };
  const json = canonicalJson(value);
  if (json === undefined) return { kind: "failed", reason: "process_crash" };
  return { kind: "json", json };
};

/**
 * A buffered chat-completions stream is complete only at its own terminal
 * marker. OpenCode-compatible upstreams may keep that HTTP socket alive after
 * `[DONE]`; waiting for close turns an already complete compatibility turn
 * into a later timeout.
 */
const hasChatCompletionTerminal = (body: string): boolean =>
  /(?:^|\n)data:\s*\[DONE\][ \t]*(?:\n|$)/.test(body.replace(/\r\n/g, "\n"));

/**
 * Codex's subscription Responses endpoint is stricter than its OpenAI-shaped
 * clients. Keep this seam local to that credential profile: ordinary API-key
 * and other provider requests retain the exact wire object their caller sent.
 */
const codexResponsesUnsupportedFields = [
  "max_output_tokens",
  "max_completion_tokens",
  "temperature",
  "top_p",
  "truncation",
  "prompt_cache_options",
  "context_management",
  "user",
  // The subscription stores no response (store is false), so there is none to continue from.
  "previous_response_id",
  "prompt_cache_retention",
] as const;

const hasModelTools = (value: WireObject): boolean =>
  isWireArray(value.tools) && value.tools.length > 0
  || isWireArray(value.input) && value.input.some((item) => isWireObject(item) && item.type === "additional_tools" && isWireArray(item.tools) && item.tools.length > 0);

const normalizeCodexSubscriptionRequest = (asked: WireObject, session: string | undefined): WireObject => {
  const normalized = { ...asked };
  // The subscription keeps a conversation's prefix cached under this key; the client's own key wins.
  if (!isWireText(normalized.prompt_cache_key) && session !== undefined) normalized.prompt_cache_key = session;
  for (const field of codexResponsesUnsupportedFields) delete normalized[field];
  if (normalized.service_tier !== "priority") delete normalized.service_tier;
  if (normalized.instructions === undefined || normalized.instructions === null) normalized.instructions = "";
  if (isWireText(normalized.input)) {
    normalized.input = [{ type: "message", role: "user", content: [{ type: "input_text", text: normalized.input }] }];
  } else if (isWireArray(normalized.input)) {
    normalized.input = normalized.input.map((item) => isWireObject(item) && item.role === "system" ? { ...item, role: "developer" } : item);
  }
  normalized.stream = true;
  normalized.store = false;
  // The subscription takes false: Codex 0.46 to 0.58 sent false with tools for its production models.
  if (hasModelTools(normalized)) normalized.parallel_tool_calls = isWireBoolean(asked.parallel_tool_calls) ? asked.parallel_tool_calls : true;
  else delete normalized.parallel_tool_calls;
  normalized.include = ["reasoning.encrypted_content"];
  return normalized;
};

const chat: ModelDialectV1 = {
  toChat: (request) => request,
  fromChat: (request) => request,
  decoder: () => undefined,
  encoder: () => undefined,
  decodeWhole: (body) => ({ kind: "chat", sse: body }),
  encodeWhole: (whole) => answerFrom(whole.completion?.()),
  upstreamPath: () => "/chat/completions",
  search: undefined,
  carriesSearch: true,
  wholeTerminal: hasChatCompletionTerminal,
  asksStreamUsage: true,
  native: false,
  takesTopK: false,
  anthropic: false,
  showsFailure: false,
  refusal: undefined,
};

const messages: ModelDialectV1 = {
  toChat: (request, upstream, call) => messagesToChat(request, upstream?.takesTopK, upstream === chat && call?.cacheMarks === true),
  fromChat: (request, call) => {
    const anthropic = chatToAnthropic(request, call.longCache);
    return anthropic !== undefined && call.streaming ? { ...anthropic, stream: true } : anthropic;
  },
  decoder: (call) => createAnthropicToChatStreamRewriter(call.model, call.withUsage),
  encoder: (call) => createChatToMessagesStreamRewriter(call.asked),
  decodeWhole: (body, call) => wholeFromChat(anthropicToChatCompletion(body, call.model), call),
  encodeWhole: (whole, call) => answerFrom(chatToMessage(whole.sse, call.asked)),
  upstreamPath: () => "/messages",
  search: () => "",
  carriesSearch: true,
  wholeTerminal: undefined,
  asksStreamUsage: false,
  native: true,
  takesTopK: false,
  anthropic: true,
  showsFailure: false,
  refusal: undefined,
  untranslatable: (label) =>
    `The connection ${label} cannot take this request as it was asked, as the Messages API has no field for a part of it. Connect did not send the request.`,
};

const responses: ModelDialectV1 = {
  toChat: (request) => responsesToChat(request),
  fromChat: (request, call) => normalizeCodexSubscriptionRequest(chatRequestToResponses(request), call.session),
  decoder: (call) => createResponsesToChatCompletionsStreamRewriter(call.asked, call.withUsage),
  encoder: (call) => createChatToResponsesStreamRewriter(call.asked),
  decodeWhole: (body, call) => {
    const conversion: ModelConversionState = { done: false, succeeded: false, failed: false };
    const sse = responsesToChatCompletions(body, call.asked, conversion, call.withUsage);
    // The converter's bounded error is a controlled response, not a
    // successful model output. End this buffered call before
    // Catalogue's output observer or canary sees it.
    if (!conversion.done || !conversion.succeeded || conversion.failed) return { kind: "rejected", failure: conversion.failure };
    return { kind: "chat", sse, completion: () => responsesToChatCompletion(body, call.asked) };
  },
  encodeWhole: (whole, call) => answerFrom(chatToResponse(whole.sse, call.asked)),
  upstreamPath: () => "/responses",
  search: undefined,
  carriesSearch: true,
  wholeTerminal: hasResponsesTerminal,
  asksStreamUsage: false,
  native: false,
  takesTopK: false,
  anthropic: false,
  showsFailure: true,
  refusal: undefined,
};

const gemini: ModelDialectV1 = {
  toChat: (request) => geminiToChatRequest(request),
  fromChat: (request, call) => chatToGemini(request, call.usageKey),
  decoder: (call) => createGeminiToChatStreamRewriter(call.model, call.usageKey, call.withUsage, call.oneCall),
  encoder: (call) => createChatToGeminiStreamRewriter(call.model),
  decodeWhole: (body, call) => wholeFromChat(geminiToChatCompletion(body, call.model, call.usageKey, call.oneCall), call),
  encodeWhole: (whole, call) => {
    const json = canonicalJson(chatSseToGemini(whole.sse, call.model));
    return json === undefined ? { kind: "failed", reason: "connection_lost" } : { kind: "json", json };
  },
  upstreamPath: (upstreamModelId, streaming) =>
    `/models/${encodeURIComponent(upstreamModelId)}:${streaming ? "streamGenerateContent" : "generateContent"}`,
  search: (streaming) => streaming ? "?alt=sse" : "",
  carriesSearch: false,
  wholeTerminal: undefined,
  asksStreamUsage: false,
  native: true,
  takesTopK: true,
  anthropic: false,
  showsFailure: false,
  refusal: geminiLostSignature,
};

/** Every dialect Connect reads and writes, by name. */
export const modelDialects = { chat, messages, responses, gemini } as const;

export const dialectOfPath = (path: string): ModelDialectV1 =>
  path === "/v1/chat/completions" ? chat : path === "/v1/messages" ? messages : responses;

/** The dialects one call is carried between. */
export interface DialectPlanV1 {
  /** The dialect the request is in once the door has read it. */
  readonly askedIn: ModelDialectV1;
  /** The dialect the client is answered in. */
  readonly answeredIn: ModelDialectV1;
  readonly upstream: ModelDialectV1;
}

/**
 * OpenCode's compatible endpoint speaks Chat Completions, while current Codex
 * speaks Responses. Direct OpenAI can also serve Claude Code's Messages route
 * through that same target dialect. These are explicit provider seams; other
 * providers retain their approved wire bytes unchanged.
 */
/** The dialects a call is carried between, or undefined when its bytes pass through as asked. */
export const translationFor = (
  connection: ModelConnectionRow,
  path: string,
  agentId: string | undefined,
  geminiCall: boolean,
  geminiAnswer: boolean,
  outbound: WireObject,
): DialectPlanV1 | undefined => {
  if (geminiCall) return undefined;
  const askedIn = dialectOfPath(path);
  const answeredIn = geminiAnswer ? gemini : askedIn;
  if (connection.wireProfile === "gemini_api") return { askedIn, answeredIn, upstream: gemini };
  if (speaksMessagesOnly(connection) && translatedToMessages(path)) return { askedIn, answeredIn, upstream: messages };
  const codex = connection.subscriptionProfile === "codex_subscription"
    && (path === "/v1/chat/completions" || path === "/v1/messages" && agentId === "claude-code");
  if (codex) return { askedIn, answeredIn, upstream: responses };
  const compatible = geminiAnswer || needsChatCompatibility(connection.provider, path, outbound, connection.endpoint);
  if (!speaksMessagesOnly(connection) && compatible) return { askedIn, answeredIn, upstream: chat };
  return undefined;
};

/** The call settings both sides of a translated call read. */
export const dialectCallFor = (
  plan: DialectPlanV1,
  call: Omit<DialectCallV1, "withUsage">,
  harnessAsksUsage: boolean,
): DialectCallV1 => ({ ...call, withUsage: plan.askedIn !== chat || harnessAsksUsage });

/** The request as the upstream takes it, or undefined when the upstream has no field for a part of it. */
export const translateRequest = (
  plan: DialectPlanV1,
  outbound: WireObject,
  call: RequestCallV1,
) => {
  const asChat = plan.askedIn.toChat(outbound, plan.upstream, call);
  return { request: plan.upstream.fromChat(asChat, call), oneCall: asChat.parallel_tool_calls === false };
};

/** A call whose bytes go upstream as asked, apart from the fixes its upstream needs. */
export interface PassthroughV1 {
  readonly request: WireObject;
  /** Connect asks the upstream for the usage of a streamed call. */
  readonly asksStreamUsage: boolean;
  readonly rewriter: () => ModelStreamRewriter | undefined;
  /** The whole JSON answer as the client is given it. Throws on a body that is not JSON. */
  readonly whole: (body: string) => WireObject | undefined;
}

export const passthroughFor = (
  connection: ModelConnectionRow,
  path: string,
  asked: WireObject,
  outbound: WireObject,
  session: string | undefined,
): PassthroughV1 => {
  const directCodexResponses = connection.subscriptionProfile === "codex_subscription" && path === "/v1/responses";
  const ollama = connection.provider === "ollama";
  return {
    request: directCodexResponses
      ? normalizeCodexSubscriptionRequest(outbound, session)
      : ollama ? lowerOllamaAdditionalTools(outbound) : outbound,
    asksStreamUsage: dialectOfPath(path).asksStreamUsage,
    rewriter: () => ollama && hasAdditionalTools(asked) ? createOllamaAdditionalToolsStreamRewriter(asked) : undefined,
    whole: (body) => directCodexResponses ? completedCodexResponse(body) : parseWireObject(JSON.parse(body)),
  };
};
