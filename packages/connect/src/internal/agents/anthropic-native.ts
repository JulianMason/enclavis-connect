import { randomBytes } from "node:crypto";
import type { ModelConnectionRow } from "../persistence/model-connection-store.js";
import type { IncrementalModelEventV1 } from "./model-contract.js";
import { chatCitation, eventRewriter, type ModelConversionFailure, type ModelStreamRewriter, type RewriterState } from "./opencode-responses-compat.js";
import { chatImage, isWireArray, isWireNumber, isWireObject, isWireText, parseWireObject, type WireObject, type WireValue } from "./wire-value.js";

/** A connection that only speaks the Messages API takes Chat Completions and Responses through this adapter. */
export const speaksMessagesOnly = (connection: Pick<ModelConnectionRow, "wireProfile" | "subscriptionProfile">): boolean =>
  connection.wireProfile === "anthropic_api" || connection.subscriptionProfile === "claude_subscription";
export const translatedToMessages = (path: string): boolean => path === "/v1/chat/completions" || path === "/v1/responses";

/** Claude on Vertex AI, as Google's and Anthropic's pages give it: the model named in the path, rawPredict or streamRawPredict, and the version in the body. Token counting keeps the model in the body. */
export const vertexClaudeCall = (path: string, body: string): { readonly path: string; readonly body: string } => {
  const asked = parseWireObject(JSON.parse(body));
  if (asked === undefined || !isWireText(asked.model)) throw new Error("the request named no model");
  if (path === "/messages/count_tokens") return { path: "/models/count-tokens:rawPredict", body };
  const { model, ...rest } = asked;
  return { path: `/models/${encodeURIComponent(model).replace(/%40/g, "@")}:${rest.stream === true ? "streamRawPredict" : "rawPredict"}`, body: JSON.stringify({ anthropic_version: "vertex-2023-10-16", ...rest }) };
};

const defaultMaxTokens = 8192;

const contentText = (value: WireValue | undefined): string | undefined => {
  if (value === null || value === undefined) return "";
  if (isWireText(value)) return value;
  if (!isWireArray(value)) return undefined;
  const text: string[] = [];
  for (const part of value) {
    if (!isWireObject(part) || (part.type !== "text" && part.type !== "input_text" && part.type !== "output_text") || !isWireText(part.text)) return undefined;
    text.push(part.text);
  }
  return text.join("");
};

/** Text and image blocks in the order the parts came; the text joined into one block when there is no image. */
const contentBlocks = (value: WireValue | undefined): WireObject[] | undefined => {
  if (!isWireArray(value) || !value.some((part) => isWireObject(part) && part.type === "image_url")) {
    const text = contentText(value);
    return text === undefined ? undefined : text.length === 0 ? [] : [{ type: "text", text }];
  }
  const blocks: WireObject[] = [];
  for (const part of value) {
    const image = isWireObject(part) ? chatImage(part) : undefined;
    if (image !== undefined) { blocks.push({ type: "image", source: "url" in image ? { type: "url", url: image.url } : { type: "base64", media_type: image.mediaType, data: image.data } }); continue; }
    const text = contentText([part]);
    if (text === undefined) return undefined;
    if (text.length > 0) blocks.push({ type: "text", text });
  }
  return blocks;
};

const toolInput = (value: WireValue | undefined): WireObject | undefined => {
  if (!isWireText(value)) return undefined;
  try { const parsed = parseWireObject(JSON.parse(value.length === 0 ? "{}" : value)); return parsed; } catch { return undefined; }
};

const toolChoice = (value: WireValue | undefined): WireObject | null | undefined => {
  if (value === undefined || value === "auto") return null;
  if (value === "required") return { type: "any" };
  if (value === "none") return { type: "none" };
  if (isWireObject(value) && value.type === "function" && isWireObject(value.function) && isWireText(value.function.name)) return { type: "tool", name: value.function.name };
  return undefined;
};

/** The cache marker a Chat client put on a message or on any of its parts. */
const markerOf = (entry: WireObject): WireValue | undefined => {
  let marker = entry.cache_control;
  if (isWireArray(entry.content)) for (const part of entry.content) if (isWireObject(part) && part.cache_control !== undefined) marker = part.cache_control;
  return marker;
};

/** Anthropic refuses a request with more cache breakpoints than this. */
const cacheBreakpoints = 4;

/**
 * Marks where Anthropic may cache the prompt: the last tool, the last system block and the
 * last message block, the prefix that every later turn of the conversation repeats. Markers
 * the client placed stay, the earliest are dropped past the limit, and Connect adds its own
 * only while the limit allows. The static part is kept an hour when the upstream takes that
 * and the client placed no marker of its own.
 */
const keepCacheWarm = (tools: readonly WireObject[], system: readonly WireObject[], messages: readonly WireObject[], longCache: boolean): void => {
  const blocks = [...tools, ...system, ...messages.flatMap((message) => isWireArray(message.content) ? message.content.filter(isWireObject) : [])];
  const marked = blocks.filter((block) => block.cache_control !== undefined);
  for (const block of marked.splice(0, Math.max(0, marked.length - cacheBreakpoints))) delete block.cache_control;
  // A shorter-lived marker may not come before a longer-lived one, so a client that chose lifetimes places every marker itself.
  if (marked.some((block) => isWireObject(block.cache_control) && block.cache_control.ttl !== undefined)) return;
  const lasting = longCache && marked.length === 0 ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
  const lastMessage = messages.at(-1)?.content;
  for (const [block, marker] of [[tools.at(-1), lasting], [system.at(-1), lasting], [isWireArray(lastMessage) ? lastMessage.at(-1) : undefined, { type: "ephemeral" }]] as const) {
    if (marked.length >= cacheBreakpoints || !isWireObject(block) || block.cache_control !== undefined) continue;
    block.cache_control = marker;
    marked.push(block);
  }
};

/** Converts an OpenAI Chat Completions request into an Anthropic Messages request. */
export const chatToAnthropic = (asked: WireObject, longCache = false): WireObject | undefined => {
  if (!isWireArray(asked.messages) || !isWireText(asked.model)) return undefined;
  const system: WireObject[] = [];
  const messages: WireObject[] = [];
  const append = (role: "user" | "assistant", block: WireObject): void => {
    const last = messages.at(-1);
    if (last?.role === role && isWireArray(last.content)) last.content = [...last.content, block];
    else messages.push({ role, content: [block] });
  };
  for (const entry of asked.messages) {
    if (!isWireObject(entry) || !isWireText(entry.role)) return undefined;
    const marker = markerOf(entry);
    const mark = (block: WireObject): WireObject => marker === undefined ? block : { ...block, cache_control: marker };
    if (entry.role === "system" || entry.role === "developer" || entry.role === "tool") {
      const text = contentText(entry.content);
      if (text === undefined) return undefined;
      if (entry.role !== "tool") { if (text.length > 0) system.push(mark({ type: "text", text })); continue; }
      if (!isWireText(entry.tool_call_id)) return undefined;
      append("user", mark({ type: "tool_result", tool_use_id: entry.tool_call_id, content: text }));
      continue;
    }
    const role = entry.role;
    if (role !== "user" && role !== "assistant") return undefined;
    const blocks = contentBlocks(entry.content);
    if (blocks === undefined) return undefined;
    const calls: WireObject[] = [];
    if (role === "assistant" && entry.tool_calls !== undefined) {
      if (!isWireArray(entry.tool_calls)) return undefined;
      for (const call of entry.tool_calls) {
        const input = isWireObject(call) && isWireObject(call.function) ? toolInput(call.function.arguments) : undefined;
        if (!isWireObject(call) || !isWireText(call.id) || !isWireObject(call.function) || !isWireText(call.function.name) || input === undefined) return undefined;
        calls.push({ type: "tool_use", id: call.id, name: call.function.name, input });
      }
    }
    const own = [...blocks, ...calls];
    own.forEach((block, index) => append(role, index === own.length - 1 ? mark(block) : block));
  }
  if (messages.length === 0) return undefined;
  const request: WireObject = { model: asked.model, messages, max_tokens: isWireNumber(asked.max_completion_tokens) ? asked.max_completion_tokens : isWireNumber(asked.max_tokens) ? asked.max_tokens : defaultMaxTokens };
  if (system.length > 0) request.system = system;
  if (isWireNumber(asked.temperature)) request.temperature = asked.temperature;
  if (isWireNumber(asked.top_p)) request.top_p = asked.top_p;
  if (isWireText(asked.stop)) request.stop_sequences = [asked.stop];
  else if (isWireArray(asked.stop) && asked.stop.every(isWireText)) request.stop_sequences = asked.stop;
  if (asked.tools !== undefined) {
    if (!isWireArray(asked.tools)) return undefined;
    const tools: WireObject[] = [];
    for (const tool of asked.tools) {
      if (!isWireObject(tool) || tool.type !== "function" || !isWireObject(tool.function) || !isWireText(tool.function.name)) return undefined;
      tools.push({ name: tool.function.name, ...(isWireText(tool.function.description) ? { description: tool.function.description } : {}), input_schema: isWireObject(tool.function.parameters) ? tool.function.parameters : { type: "object", properties: {} }, ...(tool.cache_control === undefined ? {} : { cache_control: tool.cache_control }) });
    }
    if (tools.length > 0) request.tools = tools;
  }
  const choice = toolChoice(asked.tool_choice);
  if (choice === undefined) return undefined;
  if (choice !== null && request.tools !== undefined) request.tool_choice = choice;
  if (asked.parallel_tool_calls === false && request.tools !== undefined && choice?.type !== "none") request.tool_choice = { ...(choice ?? { type: "auto" }), disable_parallel_tool_use: true };
  const format = asked.response_format;
  if (isWireObject(format) && format.type === "json_schema" && isWireObject(format.json_schema) && isWireObject(format.json_schema.schema)) request.output_config = { format: { type: "json_schema", schema: format.json_schema.schema } };
  else if (format !== undefined && format !== null && !(isWireObject(format) && format.type === "text")) return undefined;
  // Parts that change what the answer is and that the Messages API has no field for.
  if (asked.n !== undefined && asked.n !== null && asked.n !== 1 || asked.logprobs === true || isWireNumber(asked.top_logprobs) && asked.top_logprobs > 0) return undefined;
  if (isWireObject(asked.logit_bias) && Object.keys(asked.logit_bias).length > 0 || isWireObject(asked.audio) || isWireArray(asked.modalities) && asked.modalities.some((kind) => kind !== "text")) return undefined;
  if (isWireArray(asked.functions) && asked.functions.length > 0) return undefined;
  keepCacheWarm(isWireArray(request.tools) ? request.tools.filter(isWireObject) : [], system, messages, longCache);
  // Chat's web search is Anthropic's basic web search tool, which Anthropic runs and answers in text.
  // It goes after the cache marks, so the marked prefix stays the client's own tools.
  const search = asked.web_search_options;
  if (isWireObject(search)) {
    // Anthropic takes sites to keep to or to leave out, one list at a time, and has no field for search_context_size.
    if (search.search_context_size !== undefined || search.allowed_domains !== undefined && search.blocked_domains !== undefined) return undefined;
    const place = isWireObject(search.user_location) && isWireObject(search.user_location.approximate) ? search.user_location.approximate : undefined;
    request.tools = [...(isWireArray(request.tools) ? request.tools : []), {
      type: "web_search_20250305",
      name: "web_search",
      ...(place === undefined ? {} : { user_location: { ...place, type: "approximate" } }),
      ...(search.allowed_domains === undefined ? {} : { allowed_domains: search.allowed_domains }),
      ...(search.blocked_domains === undefined ? {} : { blocked_domains: search.blocked_domains }),
    }];
  }
  return request;
};

/** Blocks Chat has no field for: thinking, and the search Anthropic ran, whose findings the text after it cites. */
const quietBlocks = new Set(["thinking", "redacted_thinking", "server_tool_use", "web_search_tool_result"]);

/**
 * Anthropic pauses a long search turn and waits for the paused message to come back unchanged. A client
 * answered through Chat cannot send it back, so the call fails in plain words rather than stopping short.
 */
export const pausedTurn: ModelConversionFailure = { type: "upstream_invalid", message: "The model paused its web search before it finished its answer. Ask again to go on." };

/** A whole answer Anthropic paused. */
export const pausedAnswer = (body: string): boolean => { try { return parseWireObject(JSON.parse(body))?.stop_reason === "pause_turn"; } catch { return false; } };

/** A text block's web search citations as Chat url citations over the block's span of the answer. */
const blockCitations = (citations: WireValue | undefined, start: number, end: number): WireObject[] =>
  (isWireArray(citations) ? citations : []).flatMap((cited) => isWireObject(cited) && cited.type === "web_search_result_location" && isWireText(cited.url)
    ? [chatCitation(cited.url, isWireText(cited.title) ? cited.title : "", start, end, isWireText(cited.cited_text) ? cited.cited_text : undefined)] : []);

const finishReason = (stop: WireValue | undefined): string =>
  stop === "max_tokens" ? "length" : stop === "tool_use" ? "tool_calls" : stop === "refusal" ? "content_filter" : "stop";

/**
 * Anthropic counts cache reads and cache writes apart from input_tokens; Chat counts every
 * prompt token in prompt_tokens. The cache reads are named in cached_tokens and the cache
 * writes in cache_write_tokens, as Chat gateways that cache name them.
 */
const chatUsage = (usage: WireValue | undefined): WireObject | undefined => {
  if (!isWireObject(usage) || !isWireNumber(usage.input_tokens) || !isWireNumber(usage.output_tokens)) return undefined;
  const read = isWireNumber(usage.cache_read_input_tokens) ? usage.cache_read_input_tokens : undefined;
  const written = isWireNumber(usage.cache_creation_input_tokens) ? usage.cache_creation_input_tokens : undefined;
  const prompt = usage.input_tokens + (read ?? 0) + (written ?? 0);
  const details = { ...(read === undefined ? {} : { cached_tokens: read }), ...(written === undefined ? {} : { cache_write_tokens: written }) };
  return { prompt_tokens: prompt, completion_tokens: usage.output_tokens, total_tokens: prompt + usage.output_tokens, ...(Object.keys(details).length === 0 ? {} : { prompt_tokens_details: details }) };
};

/** Converts a complete Anthropic Messages answer into a Chat Completion. */
export const anthropicToChatCompletion = (body: string, model: string): WireObject | undefined => {
  try {
    const answer = parseWireObject(JSON.parse(body));
    if (answer === undefined || answer.type !== "message" || !isWireArray(answer.content)) return undefined;
    const text: string[] = [];
    const toolCalls: WireObject[] = [];
    const cited: WireObject[] = [];
    let said = 0;
    for (const block of answer.content) {
      if (!isWireObject(block)) return undefined;
      if (block.type === "text" && isWireText(block.text)) { text.push(block.text); cited.push(...blockCitations(block.citations, said, said += block.text.length)); }
      else if (block.type === "tool_use" && isWireText(block.id) && isWireText(block.name) && isWireObject(block.input)) toolCalls.push({ id: block.id, type: "function", function: { name: block.name, arguments: JSON.stringify(block.input) } });
      else if (!quietBlocks.has(String(block.type))) return undefined;
    }
    const message: WireObject = { role: "assistant", content: text.length === 0 && toolCalls.length > 0 ? null : text.join("") };
    if (toolCalls.length > 0) message.tool_calls = toolCalls;
    if (cited.length > 0) message.annotations = cited;
    const completion: WireObject = { id: `chatcmpl-${isWireText(answer.id) ? answer.id : randomBytes(12).toString("hex")}`, object: "chat.completion", created: Math.floor(Date.now() / 1_000), model, choices: [{ index: 0, message, finish_reason: finishReason(answer.stop_reason) }] };
    const usage = chatUsage(answer.usage);
    if (usage !== undefined) completion.usage = usage;
    return completion;
  } catch { return undefined; }
};

/**
 * Rewrites an Anthropic Messages stream to a Chat Completion stream as it arrives. Thinking
 * and search blocks are dropped, as the whole answer drops them. With `withUsage`, the usage follows the
 * finish as its own chunk.
 */
export const createAnthropicToChatStreamRewriter = (model: string, withUsage: boolean): ModelStreamRewriter => {
  const state: RewriterState = { finished: false, succeeded: false };
  const created = Math.floor(Date.now() / 1_000);
  const calls = new Map<number, number>();
  const quiet = new Set<number>();
  // Each text block's citations, with where its text begins in the answer; they go out when the block ends.
  const cited = new Map<number, { readonly start: number; citations: WireValue[] }>();
  let said = 0;
  let id = `chatcmpl-${randomBytes(12).toString("hex")}`;
  let usage: WireObject = {};
  let stop: WireValue | undefined;
  let role = false;
  const record = (value: WireObject): string => `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, ...value })}\n\n`;
  const delta = (value: WireObject, finish: string | null = null): string => {
    const shown = role || finish !== null ? value : { role: "assistant", ...value };
    role = true;
    return record({ choices: [{ index: 0, delta: shown, finish_reason: finish }] });
  };
  const fail = (failure?: ModelConversionFailure): string => {
    state.finished = true;
    state.failure = failure;
    return `data: ${JSON.stringify({ error: { message: failure?.message ?? "The model did not answer.", type: failure?.type ?? "upstream_invalid" } })}\n\ndata: [DONE]\n\n`;
  };
  const process = (event: IncrementalModelEventV1): string => {
    if (state.finished || event.kind === "comment") return "";
    if (event.kind === "malformed") return fail();
    const payload = event.payload ?? {};
    const index = isWireNumber(payload.index) ? payload.index : -1;
    if (payload.type === "message_start" && isWireObject(payload.message)) {
      if (isWireText(payload.message.id)) id = `chatcmpl-${payload.message.id}`;
      if (isWireObject(payload.message.usage)) usage = { ...usage, ...payload.message.usage };
      return "";
    }
    if (payload.type === "content_block_start" && isWireObject(payload.content_block)) {
      const block = payload.content_block;
      if (block.type === "tool_use" && isWireText(block.id) && isWireText(block.name)) {
        calls.set(index, calls.size);
        return delta({ tool_calls: [{ index: calls.get(index)!, id: block.id, type: "function", function: { name: block.name, arguments: "" } }] });
      }
      if (block.type === "text") {
        cited.set(index, { start: said, citations: isWireArray(block.citations) ? [...block.citations] : [] });
        if (!isWireText(block.text) || block.text.length === 0) return "";
        said += block.text.length;
        return delta({ content: block.text });
      }
      if (!quietBlocks.has(String(block.type))) return fail();
      quiet.add(index);
      return "";
    }
    if (payload.type === "content_block_delta" && isWireObject(payload.delta)) {
      const change = payload.delta;
      if (change.type === "citations_delta") { if (change.citation !== undefined) cited.get(index)?.citations.push(change.citation); return ""; }
      if (quiet.has(index) || change.type === "thinking_delta" || change.type === "signature_delta") return "";
      if (change.type === "text_delta" && isWireText(change.text)) { said += change.text.length; return change.text.length > 0 ? delta({ content: change.text }) : ""; }
      if (change.type === "input_json_delta" && isWireText(change.partial_json)) {
        const call = calls.get(index);
        if (call === undefined) return fail();
        return change.partial_json.length > 0 ? delta({ tool_calls: [{ index: call, function: { arguments: change.partial_json } }] }) : "";
      }
      return fail();
    }
    if (payload.type === "message_delta") {
      if (isWireObject(payload.delta) && payload.delta.stop_reason !== undefined) stop = payload.delta.stop_reason;
      if (isWireObject(payload.usage)) usage = { ...usage, ...Object.fromEntries(Object.entries(payload.usage).filter(([, value]) => value !== null)) };
      return "";
    }
    if (payload.type === "content_block_stop") {
      const block = cited.get(index);
      cited.delete(index);
      const annotations = block === undefined ? [] : blockCitations(block.citations, block.start, said);
      return annotations.length === 0 ? "" : delta({ annotations });
    }
    if (payload.type === "message_stop") {
      if (stop === "pause_turn") return fail(pausedTurn);
      state.finished = true;
      state.succeeded = true;
      const counted = withUsage ? chatUsage(usage) : undefined;
      return delta({}, finishReason(stop)) + (counted === undefined ? "" : record({ choices: [], usage: counted })) + "data: [DONE]\n\n";
    }
    return payload.type === "error" ? fail() : "";
  };
  return eventRewriter(state, process, () => "");
};
