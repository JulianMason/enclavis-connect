import { canonicalJson } from "../canonical-json.js";
import type { ModelConnectionRow } from "../persistence/model-connection-store.js";
import {
  anthropicToChatCompletion,
  chatToAnthropic,
  createAnthropicToChatStreamRewriter,
  pausedAnswer,
  pausedTurn,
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
  DialectRefusal,
  hasAdditionalTools,
  lowerOllamaAdditionalTools,
  messagesToChat,
  needsChatCompatibility,
  responsesToChat,
  searchOptions,
  type ModelConversionFailure,
  type ModelConversionState,
  type ModelStreamRewriter,
} from "./opencode-responses-compat.js";
import { openAiOnlyPaths } from "./model-contract.js";
import { isWireArray, isWireBoolean, isWireNumber, isWireObject, isWireText, parseWireObject, type WireObject, type WireValue } from "./wire-value.js";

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
  /** The upstream's address, which says what a Chat upstream takes for the reasoning effort. */
  readonly endpoint?: string;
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

// How hard the model thinks, carried through Chat's reasoning_effort to the field each provider's docs name,
// at a level that model takes. Levels run from least to most.
const efforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

/** The level the model takes nearest below the one asked, or its least when none is below. */
const nearest = (effort: WireValue | undefined, takes: readonly string[]): string | undefined => {
  const asked = isWireText(effort) ? efforts.indexOf(effort) : -1;
  return asked < 0 ? undefined : [...takes].reverse().find((level) => efforts.indexOf(level) <= asked) ?? takes[0];
};

/** A thinking budget in tokens as an effort, at the thresholds CLIProxyAPI reads it by. */
const budgetEffort = (budget: WireValue | undefined): string | undefined =>
  !isWireNumber(budget) || budget <= 0 ? undefined : budget <= 512 ? "minimal" : budget <= 1024 ? "low" : budget <= 8192 ? "medium" : budget <= 24576 ? "high" : "xhigh";

/** The effort a client asked in its own dialect, as Chat's reasoning_effort, when it names a level Chat has. */
const withEffort = (asChat: WireObject, effort: string | undefined): WireObject => {
  const level = effort?.toLowerCase();
  return level === undefined || !efforts.includes(level) || asChat.reasoning_effort !== undefined ? asChat : { ...asChat, reasoning_effort: level };
};

const hostOf = (endpoint: string | undefined): string => { try { return new URL(endpoint ?? "").hostname; } catch { return ""; } };

/** The efforts an Anthropic model takes in output_config.effort, by Anthropic's effort page; undefined for one that takes none. */
const anthropicEfforts = (model: string): readonly string[] | undefined =>
  /^claude-opus-4-5/.test(model) ? ["low", "medium", "high"]
    : /^claude-(opus-4-6|sonnet-4-6|mythos-preview)/.test(model) ? ["low", "medium", "high", "max"]
      : /^claude-(opus-4-[78]|opus-5|sonnet-5|haiku-5-5|fable|mythos)/.test(model) ? ["low", "medium", "high", "xhigh", "max"] : undefined;

/** Effort, and adaptive thinking where the model takes it and the request allows thinking at all. */
const anthropicThinking = (request: WireObject, effort: WireValue | undefined): WireObject => {
  const takes = isWireText(request.model) ? anthropicEfforts(request.model) : undefined;
  const level = takes === undefined ? undefined : nearest(effort, takes);
  if (level === undefined) return request;
  const output_config = { ...(isWireObject(request.output_config) ? request.output_config : {}), effort: level };
  // Thinking refuses a set temperature, top_p or top_k and a forced tool; Opus 4.5 thinks only on a budget.
  const choice = isWireObject(request.tool_choice) ? request.tool_choice.type : "auto";
  const thinks = effort !== "none" && !/^claude-opus-4-5/.test(String(request.model)) && request.temperature === undefined
    && request.top_p === undefined && request.top_k === undefined && (choice === "auto" || choice === "none");
  return { ...request, output_config, ...(thinks ? { thinking: { type: "adaptive" } } : {}) };
};

/** The thinking levels a Gemini model takes, by Gemini's thinking page. The first entry a model id starts with wins. */
const geminiLevels: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["gemini-4-neon", ["low", "medium", "high", "xhigh"]], ["gemini-4-hydrogen", ["low", "medium", "high", "xhigh"]],
  ["gemini-4-carbon", ["low", "medium", "high"]], ["gemini-4-argon", ["low", "medium", "high"]], ["gemini-3.8-flash", ["low", "medium", "high"]],
  ["gemini-3.6-flash", ["minimal", "low", "medium", "high"]], ["gemini-3.5-flash-lite", ["minimal", "low", "medium", "high"]],
  ["gemini-3.1-pro", ["low", "medium", "high"]], ["gemini-3.1-flash-lite-image", ["minimal", "high"]],
  ["gemini-3.1-flash-lite", ["minimal", "low", "medium", "high"]], ["gemini-3-flash", ["minimal", "low", "medium", "high"]],
  ["gemini-3-pro", ["low", "high"]], ["gemini-2.5-flash-lite", ["low", "medium", "high"]],
  ["gemini-robotics-er-2", ["minimal", "low", "medium", "high"]],
];

/** Gemini 3 and later take a thinking level; Gemini 2.5 a budget, at the tokens Gemini's OpenAI compatibility page maps each effort to. */
const geminiThinking = (request: WireObject, model: WireValue | undefined, effort: WireValue | undefined): WireObject => {
  const id = isWireText(model) ? model.replace(/^models\//, "") : "";
  const levels = geminiLevels.find(([prefix]) => id.startsWith(prefix))?.[1];
  const level = levels === undefined ? undefined : nearest(effort, levels);
  const budget = levels !== undefined || !id.startsWith("gemini-2.5-") || !isWireText(effort) ? undefined
    : effort === "none" ? (id.startsWith("gemini-2.5-pro") ? undefined : 0)
      : ({ minimal: 1024, low: 1024, medium: 8192 } as Record<string, number>)[effort] ?? (efforts.includes(effort) ? 24576 : undefined);
  const thinkingConfig = level !== undefined ? { thinkingLevel: level.toUpperCase() } : budget !== undefined ? { thinkingBudget: budget } : undefined;
  if (thinkingConfig === undefined) return request;
  return { ...request, generationConfig: { ...(isWireObject(request.generationConfig) ? request.generationConfig : {}), thinkingConfig } };
};

/**
 * The efforts Google's OpenAI compatible Chat endpoints take in reasoning_effort for a Gemini model. Gemini API's
 * compatibility page takes the model's thinking levels, and none on Gemini 2.5 but its Pro; Vertex AI's OpenAI page
 * takes minimal to high.
 */
const googleChatEfforts = (model: string, vertex: boolean): readonly string[] => {
  const id = model.replace(/^(models|google)\//, "");
  const levels = geminiLevels.find(([prefix]) => id.startsWith(prefix))?.[1];
  if (levels !== undefined) return vertex ? levels.filter((level) => level !== "xhigh") : levels;
  if (vertex || !id.startsWith("gemini-2.5-")) return ["low", "medium", "high"];
  return id.startsWith("gemini-2.5-pro") ? ["minimal", "low", "medium", "high"] : ["none", "minimal", "low", "medium", "high"];
};

/**
 * Effort and web search as each Chat upstream's docs name them. OpenAI's reasoning models take reasoning_effort as
 * asked; Google's endpoints at a level the model takes; OpenRouter as reasoning.effort. Other Chat upstreams are not
 * known to take it. Web search goes as OpenRouter's server tool, as Vertex AI's web_search_options with no
 * sub-options, or as asked to OpenAI; another Chat upstream runs no search, so the request is refused.
 */
const chatFromChat = (request: WireObject, call: RequestCallV1): WireObject => {
  const { reasoning_effort: effort, web_search_options: search, ...rest } = request;
  const host = hostOf(call.endpoint);
  const vertex = /(^|-)aiplatform\.googleapis\.com$/.test(host);
  const model = String(request.model);
  const level = effort === undefined ? undefined
    : host === "api.openai.com" && /^(o\d|gpt-5)/.test(model) ? { reasoning_effort: effort }
      : vertex || host === "generativelanguage.googleapis.com" ? { reasoning_effort: nearest(effort, googleChatEfforts(model, vertex)) }
        : host === "openrouter.ai" ? { reasoning: { effort } } : {};
  const searched = (): WireObject => {
    if (!isWireObject(search)) return {};
    if (host === "openrouter.ai") {
      const { user_location: place, blocked_domains: excluded_domains, ...parameters } = search;
      const where = isWireObject(place) && isWireObject(place.approximate) ? { user_location: { type: "approximate", ...place.approximate } } : {};
      return { tools: [...(isWireArray(rest.tools) ? rest.tools : []), { type: "openrouter:web_search", parameters: { ...parameters, ...where, ...(excluded_domains === undefined ? {} : { excluded_domains }) } }] };
    }
    if (vertex && Object.keys(search).length === 0) return { web_search_options: {} };
    if (vertex) throw new DialectRefusal("a web search with a place, sites or a context size, which Vertex AI's search takes without");
    if (host === "api.openai.com" && search.allowed_domains === undefined && search.blocked_domains === undefined) return { web_search_options: search };
    if (host === "api.openai.com") throw new DialectRefusal("a web search limited to chosen sites, which OpenAI's Chat search has no field for");
    throw new DialectRefusal("a request to search the web, which this provider's Chat API does not run");
  };
  return { ...rest, ...level, ...searched() };
};

const chat: ModelDialectV1 = {
  toChat: (request) => request,
  fromChat: chatFromChat,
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
  toChat: (request, upstream, call) => {
    const config = isWireObject(request.output_config) ? request.output_config : {};
    const thinking = isWireObject(request.thinking) ? request.thinking : {};
    const effort = isWireText(config.effort) ? config.effort : thinking.type === "enabled" ? budgetEffort(thinking.budget_tokens) : undefined;
    return withEffort(messagesToChat(request, upstream?.takesTopK, upstream === chat && call?.cacheMarks === true), effort);
  },
  fromChat: (request, call) => {
    const anthropic = chatToAnthropic(request, call.longCache);
    if (anthropic === undefined) return undefined;
    const thinking = anthropicThinking(anthropic, request.reasoning_effort);
    return call.streaming ? { ...thinking, stream: true } : thinking;
  },
  decoder: (call) => createAnthropicToChatStreamRewriter(call.model, call.withUsage),
  encoder: (call) => createChatToMessagesStreamRewriter(call.asked),
  decodeWhole: (body, call) => pausedAnswer(body) ? { kind: "rejected", failure: pausedTurn } : wholeFromChat(anthropicToChatCompletion(body, call.model), call),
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
  toChat: (request) => {
    const asChat = responsesToChat(request);
    const effort = isWireObject(request.reasoning) && isWireText(request.reasoning.effort) ? request.reasoning.effort : undefined;
    // Responses' hosted web search becomes Chat's; each upstream carries it or refuses it.
    const search = isWireArray(request.tools) ? request.tools.find((tool) => isWireObject(tool) && isWireText(tool.type) && tool.type.startsWith("web_search")) : undefined;
    if (!isWireObject(search)) return withEffort(asChat, effort);
    const filters = isWireObject(search.filters) ? search.filters : {};
    return withEffort({ ...asChat, web_search_options: searchOptions(search.user_location, filters.allowed_domains, undefined, search.search_context_size) }, effort);
  },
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
  toChat: (request) => {
    const config = isWireObject(request.generationConfig) && isWireObject(request.generationConfig.thinkingConfig) ? request.generationConfig.thinkingConfig : {};
    return withEffort(geminiToChatRequest(request), isWireText(config.thinkingLevel) ? config.thinkingLevel : budgetEffort(config.thinkingBudget));
  },
  fromChat: (request, call) => geminiThinking(chatToGemini(request, call.usageKey), request.model, request.reasoning_effort),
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

const dialectOfPath = (path: string): ModelDialectV1 =>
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
  if (geminiCall || openAiOnlyPaths[path] !== undefined) return undefined;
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

/**
 * Thinking Connect wrote from a Chat upstream's reasoning carries no signature, and Anthropic refuses a
 * conversation that sends one back. The text is the model's own scratch work, so it goes, as Anthropic
 * drops a block it cannot read. A citation Connect wrote has no encrypted index to a search Anthropic ran,
 * so it goes too and its text stays.
 */
const withoutUnsignedThinking = (asked: WireObject): WireObject => {
  if (!isWireArray(asked.messages)) return asked;
  const unsigned = (block: WireValue): boolean => isWireObject(block) && block.type === "thinking" && !(isWireText(block.signature) && block.signature.length > 0);
  const unindexed = (cited: WireValue): boolean => isWireObject(cited) && cited.type === "web_search_result_location" && !(isWireText(cited.encrypted_index) && cited.encrypted_index.length > 0);
  const cites = (block: WireValue): boolean => isWireObject(block) && isWireArray(block.citations) && block.citations.some(unindexed);
  if (!asked.messages.some((turn) => isWireObject(turn) && isWireArray(turn.content) && turn.content.some((block) => unsigned(block) || cites(block)))) return asked;
  return { ...asked, messages: asked.messages.map((turn) => {
    if (!isWireObject(turn) || !isWireArray(turn.content)) return turn;
    const kept = turn.content.filter((block) => !unsigned(block)).map((block) => {
      if (!isWireObject(block) || !cites(block) || !isWireArray(block.citations)) return block;
      const { citations, ...rest } = block;
      const indexed = isWireArray(citations) ? citations.filter((cited) => !unindexed(cited)) : [];
      return indexed.length === 0 ? rest : { ...rest, citations: indexed };
    });
    return kept.length === 0 ? turn : { ...turn, content: kept };
  }) };
};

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
      : ollama ? lowerOllamaAdditionalTools(outbound)
        : path === "/v1/messages" && speaksMessagesOnly(connection) ? withoutUnsignedThinking(outbound) : outbound,
    asksStreamUsage: dialectOfPath(path).asksStreamUsage,
    rewriter: () => ollama && hasAdditionalTools(asked) ? createOllamaAdditionalToolsStreamRewriter(asked) : undefined,
    whole: (body) => directCodexResponses ? completedCodexResponse(body) : parseWireObject(JSON.parse(body)),
  };
};
