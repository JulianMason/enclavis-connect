import { randomBytes } from "node:crypto";
import { createIncrementalModelEventParser, normalizeSseEvents, type IncrementalModelEventV1 } from "./model-contract.js";
import { isWireArray, isWireBoolean, isWireNumber, isWireObject, isWireText, parseWireObject, type WireInput, type WireObject, type WireValue } from "./wire-value.js";

/** A part of the request the upstream cannot take as it was asked. The message names it for the owner to read. */
export class DialectRefusal extends Error {}

/**
 * A hosted web search as Chat's web_search_options. Chat has no field for the sites a search keeps to
 * or leaves out, so they ride along under Connect's own names for each upstream to carry or refuse.
 */
export const searchOptions = (location: WireValue | undefined, allowed: WireValue | undefined, blocked: WireValue | undefined, size?: WireValue): WireObject => {
  const options: WireObject = {};
  if (isWireObject(location)) { const { type: _type, ...approximate } = location; options.user_location = { type: "approximate", approximate }; }
  if (isWireArray(allowed) && allowed.length > 0) options.allowed_domains = allowed;
  if (isWireArray(blocked) && blocked.length > 0) options.blocked_domains = blocked;
  if (isWireText(size)) options.search_context_size = size;
  return options;
};

/** A Chat url citation as each client dialect's encoder reads it: the span of the answer it cites, in UTF-16 units. */
export interface ChatCitation { readonly url: string; readonly title: string; readonly start: number; readonly end: number; readonly quote?: string }
export const chatCitations = (value: WireValue | undefined): ChatCitation[] => (isWireArray(value) ? value : []).flatMap((note) => {
  const cited = isWireObject(note) && note.type === "url_citation" && isWireObject(note.url_citation) ? note.url_citation : undefined;
  if (cited === undefined || !isWireText(cited.url)) return [];
  const start = isWireNumber(cited.start_index) ? cited.start_index : 0;
  return [{ url: cited.url, title: isWireText(cited.title) ? cited.title : "", start, end: isWireNumber(cited.end_index) ? cited.end_index : start, ...(isWireText(cited.content) ? { quote: cited.content } : {}) }];
});
/** A cited span of the answer as Chat writes it. */
export const chatCitation = (url: string, title: string, start: number, end: number, quote?: string): WireObject =>
  ({ type: "url_citation", url_citation: { url, title, start_index: start, end_index: end, ...(quote === undefined ? {} : { content: quote }) } });

/** The words a Chat error event states, bounded, or the default when it states none. */
const chatErrorText = (payload: WireObject | undefined, fallback: string): string => {
  const error = isWireObject(payload?.error) ? payload.error : undefined;
  return isWireText(error?.message) && error.message.length > 0 ? error.message.slice(0, 512) : fallback;
};

/**
 * Whether this approved provider needs the explicit Chat Completions seam.
 *
 * OpenCode's ordinary endpoint exposes Chat Completions, so it needs the seam
 * for both the Responses and Messages callers. OpenCode Go routes are
 * model-specific: GLM 5.2 needs Chat Completions while models such as GPT 5.6
 * Luna speak Responses directly. Every other connection is OpenAI compatible
 * unless it is Anthropic's own, or an address a provider serves for Anthropic
 * clients. Those take a Messages request as it is. The rest cannot, so that one
 * route is translated to Chat Completions.
 */
const zenResponsesModel = (value: WireValue | undefined): boolean => {
  if (!isWireText(value)) return false;
  const model = value.trim().toLowerCase();
  return model.startsWith("gpt-")
    || model === "grok-4.5"
    || model.startsWith("grok-build-")
    || model.startsWith("muse-spark-");
};

export const needsChatCompatibility = (provider: string, path: string, request: WireObject, endpoint = ""): boolean => {
  const identity = provider.trim().toLowerCase();
  if (identity === "opencode" || identity === "opencode-zen") {
    if (path === "/v1/messages") return true;
    return path === "/v1/responses" && !zenResponsesModel(request.model);
  }
  if (identity === "opencode-go") return path === "/v1/messages" || path === "/v1/responses" && request.model === "glm-5.2";
  // Moonshot and Vertex AI's OpenAI endpoint serve Chat Completions only, so Responses calls go to them as Chat.
  if (path === "/v1/responses" && (/^(moonshot|kimi)/.test(identity) || /api\.(moonshot|kimi)\.|aiplatform\.googleapis\.com\/.*\/endpoints\/openapi/i.test(endpoint))) return true;
  return path === "/v1/messages" && identity !== "anthropic" && identity !== "claude" && !/anthropic/i.test(endpoint);
};

/** OpenRouter takes Anthropic cache marks on Chat content parts and at the top of the request; other Chat upstreams are not known to. */
export const takesCacheMarks = (endpoint: string): boolean => { try { return new URL(endpoint).hostname === "openrouter.ai"; } catch { return false; } };

export const responseContent = (value: WireValue | undefined): string => {
  if (isWireText(value)) return value;
  if (!isWireArray(value)) return "";
  return value.map((part) => {
    if (!isWireObject(part)) return "";
    const text = part.text;
    return isWireText(text) ? text : "";
  }).join("");
};

const responsesImage = (part: WireObject): WireObject | undefined =>
  part.type === "input_image" && isWireText(part.image_url) ? { type: "image_url", image_url: { url: part.image_url, ...(isWireText(part.detail) ? { detail: part.detail } : {}) } } : undefined;
const messagesImage = (part: WireObject): WireObject | undefined => {
  const source = part.type === "image" && isWireObject(part.source) ? part.source : undefined;
  if (source?.type === "base64" && isWireText(source.media_type) && isWireText(source.data)) return { type: "image_url", image_url: { url: `data:${source.media_type};base64,${source.data}` } };
  return source?.type === "url" && isWireText(source.url) ? { type: "image_url", image_url: { url: source.url } } : undefined;
};
/** Chat text and image parts in the order they came, or undefined when no image is among them. */
const chatParts = (value: WireValue | undefined, image: (part: WireObject) => WireObject | undefined): WireObject[] | undefined => {
  if (!isWireArray(value)) return undefined;
  const parts = value.flatMap((part): WireObject[] => {
    if (!isWireObject(part)) return [];
    const found = image(part);
    return found !== undefined ? [found] : isWireText(part.text) ? [{ type: "text", text: part.text }] : [];
  });
  return parts.some((part) => part.type === "image_url") ? parts : undefined;
};
/** A tool's output as Chat carries it: its text in the tool message, and its images in a user message after the tool messages. */
const toolOutput = (parts: readonly WireObject[]): { readonly text: string; readonly images: readonly WireObject[] } => {
  const text = parts.flatMap((part) => isWireText(part.text) ? [part.text] : []).join("");
  return { text: text.length > 0 ? text : "(see attached image)", images: parts.filter((part) => part.type === "image_url") };
};

/**
 * A few OpenAI-compatible services emit usage only after `finish_reason`.
 * The completed Responses event is assembled after the whole upstream stream,
 * so take the last valid usage object rather than treating the first finished
 * choice as the end.  This mirrors CLIProxyAPI's stream fixtures without
 * importing its translator/runtime.
 */
const emptyResponseUsage = (): WireObject => ({
  input_tokens: 0,
  input_tokens_details: { cached_tokens: 0 },
  output_tokens: 0,
  output_tokens_details: { reasoning_tokens: 0 },
  total_tokens: 0,
});

const responseUsage = (chunks: readonly WireObject[]): WireObject => {
  for (let index = chunks.length - 1; index >= 0; index -= 1) {
    const usage = chunks[index]?.usage;
    if (!isWireObject(usage)) continue;
    const value = usage;
    const input = value.prompt_tokens;
    const output = value.completion_tokens;
    const total = value.total_tokens;
    if (![input, output, total].every((count) => isWireNumber(count) && Number.isSafeInteger(count) && count >= 0)) continue;
    const inputDetails = isWireObject(value.prompt_tokens_details) ? value.prompt_tokens_details : {};
    const outputDetails = isWireObject(value.completion_tokens_details) ? value.completion_tokens_details : {};
    const cached = inputDetails.cached_tokens;
    const reasoning = outputDetails.reasoning_tokens;
    return {
      input_tokens: input,
      input_tokens_details: { cached_tokens: isWireNumber(cached) && cached >= 0 ? cached : 0 },
      output_tokens: output,
      output_tokens_details: { reasoning_tokens: isWireNumber(reasoning) && reasoning >= 0 ? reasoning : 0 },
      total_tokens: total,
    };
  }
  return emptyResponseUsage();
};

interface ChatToolDeclaration {
  readonly name: string;
  readonly localName: string;
  namespace?: string;
  description?: string;
  readonly parameters: WireValue;
}

/**
 * Codex may put its MCP tools in an `additional_tools` input item rather than
 * the top-level `tools` array.  Chat completions has just one tools field, so
 * both channels are flattened here in their declared order.  The first name
 * wins because an identical tool may be advertised through both channels.
 */
const responseToolDeclarations = (asked: WireObject): readonly ChatToolDeclaration[] => {
  const groups: WireValue[] = [];
  if (isWireArray(asked.tools)) groups.push(asked.tools);
  if (isWireArray(asked.input)) for (const item of asked.input) {
    if (!isWireObject(item)) continue;
    if (item.type === "additional_tools" && isWireArray(item.tools)) groups.push(item.tools);
  }
  const declarations: ChatToolDeclaration[] = [];
  const named = new Set<string>();
  const add = (member: WireValue, namespace?: string): void => {
    if (!isWireObject(member)) return;
    const row = member;
    if (row.type !== "function" || !isWireText(row.name)) return;
    const name = namespace === undefined ? row.name : `${namespace}__${row.name}`;
    if (named.has(name)) return;
    named.add(name);
    const declaration: ChatToolDeclaration = { name, localName: row.name, parameters: row.parameters ?? { type: "object", properties: {} } };
    if (namespace !== undefined) declaration.namespace = namespace;
    if (isWireText(row.description)) declaration.description = row.description;
    declarations.push(declaration);
  };
  for (const group of groups) for (const candidate of isWireArray(group) ? group : []) {
    if (!isWireObject(candidate)) continue;
    const row = candidate;
    if (row.type === "namespace" && isWireText(row.name) && isWireArray(row.tools)) for (const member of row.tools) add(member, row.name);
    else add(candidate);
  }
  return declarations;
};

export const hasAdditionalTools = (asked: WireObject): boolean =>
  isWireArray(asked.input) && asked.input.some((item) => isWireObject(item) && item.type === "additional_tools");

/**
 * Ollama's native Responses route accepts ordinary top-level function tools,
 * but not Codex's `additional_tools` namespace envelope. Keep the native
 * Responses turn and only lower that envelope into its equivalent flat tool
 * declarations. This is intentionally distinct from the OpenCode chat seam.
 */
export const lowerOllamaAdditionalTools = (asked: WireObject): WireObject => {
  if (!hasAdditionalTools(asked) || !isWireArray(asked.input)) return asked;
  const filteredInput = asked.input.filter((item) => !isWireObject(item) || item.type !== "additional_tools");
  const tools = responseToolDeclarations(asked).map((tool) => {
    const value: WireObject = { type: "function", name: tool.name, parameters: tool.parameters };
    if (tool.description !== undefined) value.description = tool.description;
    return value;
  });
  return { ...asked, input: filteredInput, tools };
};

/** Restore Codex's namespace shape after Ollama emitted a flat native tool call. */
export const restoreOllamaAdditionalToolNamespaces = (value: WireObject, asked: WireObject): WireObject => {
  const declarations = new Map(responseToolDeclarations(asked).map((tool) => [tool.name, tool]));
  const item = (candidate: WireValue): WireValue => {
    if (!isWireObject(candidate)) return candidate;
    const row = candidate;
    if (row.type !== "function_call" || !isWireText(row.name)) return row;
    const declaration = declarations.get(row.name);
    return declaration?.namespace === undefined ? row : { ...row, name: declaration.localName, namespace: declaration.namespace };
  };
  const response = (candidate: WireValue): WireValue => {
    if (!isWireObject(candidate)) return candidate;
    const row = candidate;
    return isWireArray(row.output) ? { ...row, output: row.output.map(item) } : row;
  };
  const restored: WireObject = { ...value };
  if (value.item !== undefined) restored.item = item(value.item);
  if (value.response !== undefined) restored.response = response(value.response);
  return restored;
};

/** Convert the bounded C1 Responses conversation into OpenAI chat-completions. */
export const responsesToChat = (asked: WireObject): WireObject => {
  const messages: WireValue[] = [];
  if (isWireText(asked.instructions) && asked.instructions.length > 0) messages.push({ role: "system", content: asked.instructions });
  const items: readonly WireValue[] = isWireText(asked.input) ? [{ type: "message", role: "user", content: [{ text: asked.input }] }] : isWireArray(asked.input) ? asked.input : [];
  // Chat has no image in a tool message, and its tool messages must follow their calls unbroken.
  let toolImages: WireObject[] = [];
  // A reasoning item goes back with the assistant turn after it, as some Chat providers (Kimi) require.
  let reasoning = "";
  const reasoned = (): WireObject => { const kept = reasoning; reasoning = ""; return kept.length > 0 ? { reasoning_content: kept } : {}; };
  const showToolImages = (): void => { if (toolImages.length > 0) messages.push({ role: "user", content: toolImages }); toolImages = []; };
  for (const item of items) {
    if (!isWireObject(item)) continue;
    const row = item;
    if (row.type !== "function_call_output") showToolImages();
    // Pi's Responses provider sends ordinary role/content messages without
    // the optional `type: "message"` discriminator.  OpenAI accepts both
    // shapes; silently ignoring the latter turns a real Pi request into an
    // empty upstream conversation.
    if (row.type === "message" || (row.type === undefined && (row.role === "assistant" || row.role === "developer" || row.role === "system" || row.role === "user"))) {
      const content = chatParts(row.content, responsesImage) ?? responseContent(row.content);
      if (content.length > 0) messages.push({ role: row.role === "assistant" ? "assistant" : row.role === "developer" || row.role === "system" ? "system" : "user", content, ...(row.role === "assistant" ? reasoned() : {}) });
    } else if (row.type === "reasoning") {
      reasoning += [...(isWireArray(row.summary) ? row.summary : []), ...(isWireArray(row.content) ? row.content : [])].map((part) => isWireObject(part) && isWireText(part.text) ? part.text : "").join("");
    } else if (row.type === "function_call" && isWireText(row.call_id) && isWireText(row.name)) {
      const namespace = isWireText(row.namespace) ? row.namespace : undefined;
      messages.push({ role: "assistant", content: null, tool_calls: [{ id: row.call_id, type: "function", function: { name: namespace === undefined ? row.name : `${namespace}__${row.name}`, arguments: isWireText(row.arguments) ? row.arguments : "" } }], ...reasoned() });
    } else if (row.type === "function_call_output" && isWireText(row.call_id)) {
      const parts = chatParts(row.output, responsesImage);
      const output = parts === undefined ? undefined : toolOutput(parts);
      if (output !== undefined) toolImages.push(...output.images);
      messages.push({ role: "tool", tool_call_id: row.call_id, content: output?.text ?? (isWireText(row.output) ? row.output : JSON.stringify(row.output ?? "")) });
    }
  }
  showToolImages();
  const converted: WireObject = { model: asked.model, stream: true, messages };
  if (isWireNumber(asked.max_output_tokens)) converted.max_tokens = asked.max_output_tokens;
  const tools = responseToolDeclarations(asked);
  if (tools.length > 0) converted.tools = tools.map((tool) => {
    const functionValue: WireObject = { name: tool.name, parameters: tool.parameters };
    if (tool.description !== undefined) functionValue.description = tool.description;
    return { type: "function", function: functionValue };
  });
  if (asked.tool_choice === "auto" || asked.tool_choice === "none" || asked.tool_choice === "required") converted.tool_choice = asked.tool_choice;
  if (isWireObject(asked.tool_choice) && asked.tool_choice.type === "function" && isWireText(asked.tool_choice.name)) converted.tool_choice = { type: "function", function: { name: asked.tool_choice.name } };
  // CLIProxyAPI's Responses fixtures preserve this flag.  It is not an
  // execution policy for Connect; it is the caller's wire-level request to the
  // upstream, and dropping it can silently serialize a valid multi-tool turn.
  if (isWireBoolean(asked.parallel_tool_calls)) converted.parallel_tool_calls = asked.parallel_tool_calls;
  // The answer format and the sampling the harness asked for go in their Chat fields, and a Gemini or
  // Messages target reads them from there. The reasoning effort is the dialect registry's to carry.
  const format = isWireObject(asked.text) ? asked.text.format : undefined;
  if (isWireObject(format) && format.type === "json_schema" && isWireObject(format.schema)) converted.response_format = { type: "json_schema", json_schema: { name: isWireText(format.name) ? format.name : "answer", schema: format.schema, ...(isWireBoolean(format.strict) ? { strict: format.strict } : {}) } };
  else if (isWireObject(format) && format.type === "json_object") converted.response_format = { type: "json_object" };
  if (isWireNumber(asked.temperature)) converted.temperature = asked.temperature;
  if (isWireNumber(asked.top_p)) converted.top_p = asked.top_p;
  return converted;
};

/** A bounded, incremental SSE dialect rewrite used by the OpenCode relay. */
export interface ModelStreamRewriter {
  push(bytes: Buffer): Buffer;
  /** Consume an event already decoded at the relay's trust boundary. */
  pushEvent(event: IncrementalModelEventV1): Buffer;
  finish(): Buffer;
  done(): boolean;
  /** True only when the upstream ended with a non-error terminal event. */
  succeeded(): boolean;
  /** Connect's own words for why the answer failed, when it wrote them. */
  failure?(): ModelConversionFailure | undefined;
}

export interface ModelConversionState {
  done: boolean;
  succeeded: boolean;
  failed: boolean;
  failure?: ModelConversionFailure;
}

export interface ModelConversionFailure {
  readonly type: string;
  readonly code?: string;
  readonly message: string;
  readonly retryAfterMs?: number;
}

/** Where a rewriter stands: `finished` once it wrote its last event, `succeeded` when that event ended the answer well. */
export interface RewriterState { finished: boolean; succeeded: boolean; failure?: ModelConversionFailure }

/** A rewriter from two steps: `process` answers each event as it comes, `end` answers a stream that stopped before its terminal. */
export const eventRewriter = (state: RewriterState, process: (event: IncrementalModelEventV1) => string, end: () => string): ModelStreamRewriter => {
  let output = "";
  const parser = createIncrementalModelEventParser((event) => { output += process(event); });
  const take = (): Buffer => { const bytes = Buffer.from(output, "utf8"); output = ""; return bytes; };
  return {
    push: (bytes) => { parser.push(bytes); return take(); },
    pushEvent: (event) => Buffer.from(process(event), "utf8"),
    finish: () => { parser.finish(); if (!state.finished) output += end(); return take(); },
    done: () => state.finished,
    succeeded: () => state.succeeded,
    failure: () => state.failure,
  };
};

/** One rewriter from two: the second reads what the first writes, event by event. */
export const composeRewriters = (first: ModelStreamRewriter, second: ModelStreamRewriter): ModelStreamRewriter => {
  const output: Buffer[] = [];
  const parser = createIncrementalModelEventParser((event) => { output.push(second.pushEvent(event)); });
  const through = (bytes: Buffer): Buffer => { parser.push(bytes); return Buffer.concat(output.splice(0)); };
  return {
    push: (bytes) => through(first.push(bytes)),
    pushEvent: (event) => through(first.pushEvent(event)),
    finish: () => { const head = through(first.finish()); parser.finish(); return Buffer.concat([head, ...output.splice(0), second.finish()]); },
    done: () => second.done(),
    succeeded: () => first.succeeded() && second.succeeded(),
    failure: () => first.failure?.() ?? second.failure?.(),
  };
};

/** A whole stream through a rewriter, for a caller that wants the answer at once. */
export const rewriteWhole = (rewriter: ModelStreamRewriter, body: string): string => Buffer.concat([rewriter.push(Buffer.from(body, "utf8")), rewriter.finish()]).toString("utf8");

const chatIndex = (value: WireValue | undefined): number => isWireNumber(value) && Number.isInteger(value) && value >= 0 ? value : 0;

/** Convert the interoperable Anthropic Messages subset Claude Code sends into Chat Completions. */
export const messagesToChat = (asked: WireObject, keepTopK = false, keepCacheMarks = false): WireObject => {
  const messages: WireValue[] = [];
  // A cache mark rides on the Chat part made from its block; where Chat has no part for the block, the mark goes.
  const marked = (part: WireObject, block: WireObject): WireObject => keepCacheMarks && block.cache_control !== undefined ? { ...part, cache_control: block.cache_control } : part;
  const isMarked = (part: WireObject): boolean => part.cache_control !== undefined;
  const system = asked.system;
  const systemText = responseContent(system);
  const systemParts = isWireArray(system) ? system.flatMap((block) => isWireObject(block) && isWireText(block.text) ? [marked({ type: "text", text: block.text }, block)] : []) : [];
  if (systemText.length > 0) messages.push({ role: "system", content: systemParts.some(isMarked) ? systemParts : systemText });
  const turns = isWireArray(asked.messages) ? asked.messages : [];
  for (const turn of turns) {
    if (!isWireObject(turn)) continue;
    const row = turn;
    // Claude Code also sends text-only `system` turns, which Chat carries as is.
    if (row.role !== "assistant" && row.role !== "user" && row.role !== "system") throw new Error("unsupported Anthropic message role");
    const role = row.role;
    const blocks = isWireArray(row.content) ? row.content : undefined;
    if (blocks === undefined) { if (isWireText(row.content)) messages.push({ role, content: row.content }); continue; }
    const text: string[] = [];
    const calls: WireValue[] = [];
    const results: WireValue[] = [];
    const thought: string[] = [];
    // Text and images in order; images from tool results follow in a user message after them.
    const parts: WireObject[] = [];
    for (const candidate of blocks) {
      if (!isWireObject(candidate)) continue;
      const block = candidate;
      const image = messagesImage(block);
      if (image !== undefined) parts.push(marked(image, block));
      else if (block.type === "text" && isWireText(block.text)) { text.push(block.text); parts.push(marked({ type: "text", text: block.text }, block)); }
      else if (block.type === "thinking" && isWireText(block.thinking)) thought.push(block.thinking);
      else if (block.type === "redacted_thinking") continue;
      else if (block.type === "tool_use" && isWireText(block.id) && isWireText(block.name)) calls.push({ id: block.id, type: "function", function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } });
      else if (block.type === "tool_result" && isWireText(block.tool_use_id)) {
        const shown = chatParts(block.content, messagesImage);
        const output = shown === undefined ? undefined : toolOutput(shown);
        if (output !== undefined) parts.push(...output.images);
        const content = output?.text ?? (responseContent(block.content) || JSON.stringify(block.content ?? ""));
        const part = marked({ type: "text", text: content }, block);
        results.push({ role: "tool", tool_call_id: block.tool_use_id, content: isMarked(part) ? [part] : content });
      }
      else throw new Error("unsupported Anthropic content block");
    }
    const images = parts.some((part) => part.type === "image_url");
    if (calls.length > 0 && role !== "assistant") throw new Error("Anthropic tool_use must be in an assistant message");
    if (results.length > 0 && role !== "user") throw new Error("Anthropic tool_result must be in a user message");
    const reasoning = role === "assistant" && thought.length > 0 ? { reasoning_content: thought.join("") } : {};
    if (calls.length > 0) messages.push({ role: "assistant", content: text.join("") || null, tool_calls: calls, ...reasoning });
    // Tool results are their own Chat messages.  A following text block is
    // retained as a distinct user message so it cannot be mistaken for a
    // tool result by an OpenAI-compatible upstream.
    messages.push(...results);
    if (calls.length === 0 && (text.length > 0 || images)) messages.push({ role, content: images || parts.some(isMarked) ? parts : text.join(""), ...reasoning });
  }
  const converted: WireObject = { model: asked.model, stream: true, messages };
  if (keepCacheMarks && asked.cache_control !== undefined) converted.cache_control = asked.cache_control;
  if (isWireNumber(asked.max_tokens)) converted.max_tokens = asked.max_tokens;
  if (isWireArray(asked.tools)) converted.tools = asked.tools.flatMap((value) => {
    if (!isWireObject(value)) throw new Error("invalid Anthropic tool declaration");
    const tool = value;
    // Anthropic's web search becomes Chat's; each upstream carries it or refuses it. Chat has no field for max_uses.
    if (isWireText(tool.type) && tool.type.startsWith("web_search_")) { converted.web_search_options = searchOptions(tool.user_location, tool.allowed_domains, tool.blocked_domains); return []; }
    if (tool.type !== undefined) throw new DialectRefusal(`the Anthropic tool ${String(tool.name ?? tool.type).slice(0, 80)}, which only Anthropic runs`);
    if (!isWireText(tool.name)) throw new Error("Anthropic tool declaration has no name");
    const functionValue: WireObject = { name: tool.name, parameters: tool.input_schema ?? { type: "object", properties: {} } };
    if (isWireText(tool.description)) functionValue.description = tool.description;
    return [{ type: "function", function: functionValue }];
  });
  const choice = asked.tool_choice;
  if (isWireObject(choice) && choice.type === "any") converted.tool_choice = "required";
  else if (isWireObject(choice) && choice.type === "auto") converted.tool_choice = "auto";
  else if (isWireObject(choice) && choice.type === "tool" && isWireText(choice.name)) converted.tool_choice = { type: "function", function: { name: choice.name } };
  else if (isWireObject(choice) && choice.type === "none") converted.tool_choice = "none";
  if (isWireObject(choice) && choice.disable_parallel_tool_use === true) converted.parallel_tool_calls = false;
  const format = isWireObject(asked.output_config) ? asked.output_config.format : undefined;
  if (isWireObject(format) && format.type === "json_schema" && isWireObject(format.schema)) converted.response_format = { type: "json_schema", json_schema: { name: "answer", schema: format.schema } };
  if (isWireNumber(asked.temperature)) converted.temperature = asked.temperature;
  if (isWireNumber(asked.top_p)) converted.top_p = asked.top_p;
  if (isWireArray(asked.stop_sequences) && asked.stop_sequences.length > 0 && asked.stop_sequences.every(isWireText)) converted.stop = asked.stop_sequences;
  // Only Gemini takes top_k; an OpenAI compatible Chat target may refuse a field it does not know.
  if (keepTopK && isWireNumber(asked.top_k)) converted.top_k = asked.top_k;
  return converted;
};

/**
 * Turns Chat chunk events into Anthropic Messages events as they arrive.
 * Messages blocks follow one another, so a new part closes the block before
 * it. Chat sends its usage last, so the input counts go on message_delta.
 */
export const createChatToMessagesStreamRewriter = (asked: WireObject): ModelStreamRewriter => {
  const state: RewriterState = { finished: false, succeeded: false };
  const event = (name: string, value: WireObject): string => `event: ${name}\ndata: ${JSON.stringify({ type: name, ...value })}\n\n`;
  const fail = (message: string): string => { state.finished = true; return event("error", { error: { type: "api_error", message } }); };
  // Chat's tool-call index is scoped to a choice and may begin at a non-zero
  // value. It names a call while its fragments arrive, never the block index.
  const calls = new Map<string, { id?: string; name: string; arguments: string; opened: boolean }>();
  const usageChunks: WireObject[] = [];
  let started = false;
  let first: WireValue | undefined;
  let index = -1;
  let open: string | undefined;
  let stop = "end_turn";
  const said = new Map<number, string>();
  // The message starts with its first block, so a stream that fails before it says anything writes only the error.
  const begin = (): string => {
    if (started) return "";
    started = true;
    const id = isWireText(first) ? `msg_${first}` : `msg_${randomBytes(12).toString("hex")}`;
    return event("message_start", { message: { id, type: "message", role: "assistant", model: asked.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
  };
  const into = (slot: string, block: WireObject): string => {
    if (open === slot) return "";
    const closed = begin() + (open === undefined ? "" : event("content_block_stop", { index }));
    open = slot;
    index += 1;
    return closed + event("content_block_start", { index, content_block: block });
  };
  const complete = (): string => {
    if ([...calls.values()].some((call) => !call.opened)) return fail("the compatible upstream returned an incomplete tool call");
    const usage = responseUsage(usageChunks);
    const input = isWireNumber(usage.input_tokens) ? usage.input_tokens : 0;
    // Messages counts cache reads apart from input_tokens, as Chat does not.
    const cached = isWireObject(usage.input_tokens_details) && isWireNumber(usage.input_tokens_details.cached_tokens) && usage.input_tokens_details.cached_tokens <= input ? usage.input_tokens_details.cached_tokens : 0;
    state.finished = true;
    state.succeeded = true;
    return begin() + (open === undefined ? "" : event("content_block_stop", { index }))
      + event("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { input_tokens: input - cached, output_tokens: usage.output_tokens ?? 0, ...(cached > 0 ? { cache_read_input_tokens: cached } : {}) } })
      + event("message_stop", {});
  };
  const process = (source: IncrementalModelEventV1): string => {
    if (state.finished || source.kind === "comment") return "";
    if (source.kind === "malformed") return fail("the upstream sent an event that is not JSON");
    if (source.kind === "terminal") return complete();
    if (source.event === "error" || isWireObject(source.payload.error)) return fail(chatErrorText(source.payload, "the upstream returned an error event"));
    const chunk = source.payload;
    first ??= chunk.id;
    let output = "";
    if (isWireObject(chunk.usage)) usageChunks.push(chunk);
    for (const choice of isWireArray(chunk.choices) ? chunk.choices : []) {
      if (!isWireObject(choice)) continue;
      const choiceIndex = chatIndex(choice.index);
      if (choice.finish_reason === "tool_calls") stop = "tool_use";
      const delta = isWireObject(choice.delta) ? choice.delta : {};
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      // Chat gives no signature for its reasoning, so the block carries an empty one.
      if (choiceIndex === 0 && isWireText(reasoning) && reasoning.length > 0) output += into("thinking", { type: "thinking", thinking: "", signature: "" }) + event("content_block_delta", { index, delta: { type: "thinking_delta", thinking: reasoning } });
      if (isWireText(delta.content) && delta.content.length > 0) {
        said.set(choiceIndex, (said.get(choiceIndex) ?? "") + delta.content);
        output += into(`text:${choiceIndex}`, { type: "text", text: "" }) + event("content_block_delta", { index, delta: { type: "text_delta", text: delta.content } });
      }
      // A citation goes on the text block it came after. Connect has no index to the search behind it, so encrypted_index is empty.
      for (const cited of chatCitations(delta.annotations)) {
        const cited_text = (cited.quote ?? (said.get(choiceIndex) ?? "").slice(cited.start, cited.end)).slice(0, 150);
        output += into(`text:${choiceIndex}`, { type: "text", text: "" }) + event("content_block_delta", { index, delta: { type: "citations_delta", citation: { type: "web_search_result_location", url: cited.url, title: cited.title, cited_text, encrypted_index: "" } } });
      }
      for (const candidate of isWireArray(delta.tool_calls) ? delta.tool_calls : []) {
        if (!isWireObject(candidate)) continue;
        const key = `call:${choiceIndex}:${chatIndex(candidate.index)}`;
        const named = isWireObject(candidate.function) ? candidate.function : {};
        const fragment = isWireText(named.arguments) ? named.arguments : "";
        const call = calls.get(key) ?? { name: "", arguments: "", opened: false };
        calls.set(key, call);
        if (isWireText(candidate.id)) call.id = candidate.id;
        if (isWireText(named.name)) call.name = named.name;
        if (call.opened) {
          if (fragment.length === 0) continue;
          if (open !== key) return output + fail("the compatible upstream split a tool call around another part of its answer");
          output += event("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: fragment } });
          continue;
        }
        // A later fragment may carry the id or name, so the block waits for
        // both. A call that never gets them is malformed, not an invitation
        // to mint an identity which an agent could then execute.
        call.arguments += fragment;
        if (call.id === undefined || call.name.length === 0) continue;
        call.opened = true;
        output += into(key, { type: "tool_use", id: call.id, name: call.name, input: {} });
        if (call.arguments.length > 0) output += event("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: call.arguments } });
      }
    }
    return output;
  };
  return eventRewriter(state, process, () => fail("the upstream stream ended before its terminal event"));
};

/** Rebuild Anthropic's stream framing from a completed Chat Completions stream. */
export const chatToMessages = (body: string, asked: WireObject): string => rewriteWhole(createChatToMessagesStreamRewriter(asked), body);

/** Rebuild one ordinary Anthropic Messages object from the compatible stream. */
export const chatToMessage = (body: string, asked: WireObject): WireObject => {
  const events = normalizeSseEvents(chatToMessages(body, asked)).flatMap((event) => {
    if (event.kind !== "data") return [];
    // SAFETY: normalizeSseEvents accepted this payload from JSON before it exposed it.
    const payload = parseWireObject(event.payload as WireInput);
    return payload === undefined ? [] : [{ event: event.event, payload }];
  });
  const started = events.find((event) => event.event === "message_start");
  if (started === undefined || !isWireObject(started.payload.message)) {
    const failed = events.find((event) => event.event === "error");
    return { type: "error", error: isWireObject(failed?.payload.error) ? failed.payload.error : { type: "api_error", message: "the compatible upstream did not complete a message" } };
  }
  const base = started.payload.message;
  const blocks = new Map<number, WireObject>();
  const partialInputs = new Map<number, string>();
  let stopReason: WireValue = "end_turn";
  let usage: WireValue = base.usage ?? { input_tokens: 0, output_tokens: 0 };
  for (const event of events) {
    const index = event.payload.index;
    if (event.event === "content_block_start" && isWireNumber(index) && Number.isInteger(index) && index >= 0 && isWireObject(event.payload.content_block)) blocks.set(index, { ...event.payload.content_block });
    if (event.event === "content_block_delta" && isWireNumber(index) && Number.isInteger(index) && index >= 0 && isWireObject(event.payload.delta)) {
      const block = blocks.get(index);
      if (block === undefined) continue;
      const delta = event.payload.delta;
      if (block.type === "text" && isWireText(delta.text)) block.text = `${isWireText(block.text) ? block.text : ""}${delta.text}`;
      if (block.type === "text" && isWireObject(delta.citation)) block.citations = [...(isWireArray(block.citations) ? block.citations : []), delta.citation];
      if (block.type === "thinking" && isWireText(delta.thinking)) block.thinking = `${isWireText(block.thinking) ? block.thinking : ""}${delta.thinking}`;
      if (block.type === "tool_use" && isWireText(delta.partial_json)) partialInputs.set(index, `${partialInputs.get(index) ?? ""}${delta.partial_json}`);
    }
    if (event.event === "message_delta" && isWireObject(event.payload.delta)) {
      if (event.payload.delta.stop_reason !== undefined) stopReason = event.payload.delta.stop_reason;
      if (event.payload.usage !== undefined) {
        const merged: WireObject = {};
        if (isWireObject(usage)) Object.assign(merged, usage);
        if (isWireObject(event.payload.usage)) Object.assign(merged, event.payload.usage);
        usage = merged;
      }
    }
  }
  const content: WireValue[] = [];
  for (const [index, block] of [...blocks.entries()].sort(([left], [right]) => left - right)) {
    if (block.type !== "tool_use") { content.push(block); continue; }
    const source = partialInputs.get(index) ?? "";
    let input: WireValue = {};
    if (source.length > 0) {
      let parsed: WireObject | undefined;
      try {
        // SAFETY: JSON.parse returns a JSON-compatible value and parseWireObject rejects every other shape.
        parsed = parseWireObject(JSON.parse(source) as WireInput);
      } catch { return { type: "error", error: { type: "api_error", message: "the compatible upstream returned invalid tool arguments" } }; }
      if (parsed === undefined) return { type: "error", error: { type: "api_error", message: "the compatible upstream returned non-object tool arguments" } };
      input = parsed;
    }
    content.push({ ...block, input });
  }
  return { ...base, content, stop_reason: stopReason, usage };
};

/**
 * Turns Chat chunk events into a Responses stream as they arrive. Each part
 * opens its own output item when it first appears and every item closes at
 * the end, so the completed response lists them in the order they came.
 */
export const createChatToResponsesStreamRewriter = (asked: WireObject, conversion?: ModelConversionState): ModelStreamRewriter => {
  const state: RewriterState = { finished: false, succeeded: false };
  const declarations = responseToolDeclarations(asked);
  let sequence = 0;
  const event = (type: string, value: WireObject): string => `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: ++sequence, ...value })}\n\n`;
  let base: WireObject | undefined;
  let id = "";
  const items: Array<{ readonly kind: "reasoning" | "message" | "function_call"; readonly item: WireObject; text: string; readonly cited: WireObject[] }> = [];
  const slots = new Map<string, number>();
  // Chat completions may stream several function calls in one delta, and its
  // tool index belongs to a choice. A call is keyed by both, so two calls at
  // index zero in two choices stay apart and their arguments never join.
  const calls = new Map<string, { id?: string; name: string; arguments: string; opened: boolean }>();
  const usageChunks: WireObject[] = [];
  const settle = (done: boolean, succeeded: boolean): void => {
    state.finished = true;
    state.succeeded = succeeded;
    if (conversion !== undefined) { conversion.done = done; conversion.succeeded = succeeded; conversion.failed = !succeeded; }
  };
  let announced = false;
  const identify = (chunk?: WireObject): void => {
    if (base !== undefined) return;
    id = isWireText(chunk?.id) ? chunk.id : `resp_${randomBytes(12).toString("hex")}`;
    base = { id, object: "response", created_at: isWireNumber(chunk?.created) ? chunk.created : Math.floor(Date.now() / 1000), background: false, error: null, model: asked.model, output: [] };
  };
  // The response is announced with its first item, so a stream that fails before it says anything writes only the failure.
  const begin = (): string => {
    identify();
    if (announced) return "";
    announced = true;
    return event("response.created", { response: { ...base, status: "in_progress" } }) + event("response.in_progress", { response: { ...base, status: "in_progress" } });
  };
  // Chat Completions promises a terminal [DONE]. An end after partial chunks,
  // or an upstream error event, is not a completed inference; calling it
  // completed would make a client execute an incomplete tool turn.
  const fail = (code: string, message: string, done: boolean): string => { settle(done, false); return begin() + event("response.failed", { response: { ...base, status: "failed", error: { code, message } } }); };
  const add = (slot: string, kind: "reasoning" | "message" | "function_call", item: WireObject): string => {
    const announcement = begin();
    slots.set(slot, items.length);
    items.push({ kind, item, text: "", cited: [] });
    const at = { output_index: items.length - 1, item_id: item.id };
    return announcement + event("response.output_item.added", { output_index: at.output_index, item })
      + (kind === "reasoning" ? event("response.reasoning_summary_part.added", { ...at, summary_index: 0, part: { type: "summary_text", text: "" } })
        : kind === "message" ? event("response.content_part.added", { ...at, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }) : "");
  };
  const append = (slot: string, delta: string): string => {
    const index = slots.get(slot)!;
    const held = items[index]!;
    held.text += delta;
    const at = { output_index: index, item_id: held.item.id };
    return held.kind === "reasoning" ? event("response.reasoning_summary_text.delta", { ...at, summary_index: 0, delta })
      : held.kind === "message" ? event("response.output_text.delta", { ...at, content_index: 0, delta })
        : event("response.function_call_arguments.delta", { ...at, call_id: held.item.call_id, delta });
  };
  const message = (choiceIndex: number): string => slots.has(`text:${choiceIndex}`) ? ""
    : add(`text:${choiceIndex}`, "message", { id: choiceIndex === 0 ? `msg_${id}` : `msg_${id}_${choiceIndex}`, type: "message", role: "assistant", status: "in_progress", content: [] });
  const text = (choiceIndex: number, delta: string): string => message(choiceIndex) + append(`text:${choiceIndex}`, delta);
  const cite = (choiceIndex: number, cited: ChatCitation): string => {
    const opened = message(choiceIndex);
    const index = slots.get(`text:${choiceIndex}`)!;
    const held = items[index]!;
    const annotation = { type: "url_citation", start_index: cited.start, end_index: cited.end, url: cited.url, title: cited.title };
    held.cited.push(annotation);
    return opened + event("response.output_text.annotation.added", { output_index: index, item_id: held.item.id, content_index: 0, annotation_index: held.cited.length - 1, annotation });
  };
  const complete = (): string => {
    if ([...calls.values()].some((call) => !call.opened)) return fail("invalid_tool_call", "the compatible upstream returned an incomplete tool call", true);
    let output = begin() + (items.length === 0 ? text(0, "") : "");
    const done = items.map(({ kind, item, text: whole, cited }, index): WireObject => {
      const at = { output_index: index, item_id: item.id };
      if (kind === "reasoning") {
        const part = { type: "summary_text", text: whole };
        const finished = { ...item, summary: [part] };
        output += event("response.reasoning_summary_text.done", { ...at, summary_index: 0, text: whole }) + event("response.reasoning_summary_part.done", { ...at, summary_index: 0, part }) + event("response.output_item.done", { output_index: index, item: finished });
        return finished;
      }
      if (kind === "message") {
        const part = { type: "output_text", text: whole, annotations: cited };
        const finished = { ...item, status: "completed", content: [part] };
        output += event("response.output_text.done", { ...at, content_index: 0, text: whole }) + event("response.content_part.done", { ...at, content_index: 0, part }) + event("response.output_item.done", { output_index: index, item: finished });
        return finished;
      }
      const finished = { ...item, status: "completed", arguments: whole };
      output += event("response.function_call_arguments.done", { ...at, call_id: item.call_id, name: item.name, arguments: whole, ...(isWireText(item.namespace) ? { namespace: item.namespace } : {}) }) + event("response.output_item.done", { output_index: index, item: finished });
      return finished;
    });
    settle(true, true);
    // Grok Build refuses a response.completed without usage, so zeros stand in
    // for figures a Chat provider did not send.
    return output + event("response.completed", { response: { ...base, status: "completed", output: done, tools: asked.tools, tool_choice: asked.tool_choice, usage: responseUsage(usageChunks) } });
  };
  const process = (source: IncrementalModelEventV1): string => {
    if (state.finished || source.kind === "comment") return "";
    if (source.kind === "malformed") return fail("upstream_stream_error", "the upstream sent an event that is not JSON", false);
    if (source.kind === "terminal") return complete();
    if (source.event === "error" || isWireObject(source.payload.error)) return fail("upstream_stream_error", chatErrorText(source.payload, "the upstream returned an error event"), false);
    const chunk = source.payload;
    identify(chunk);
    let output = "";
    if (isWireObject(chunk.usage)) usageChunks.push(chunk);
    for (const choice of isWireArray(chunk.choices) ? chunk.choices : []) {
      if (!isWireObject(choice) || !isWireObject(choice.delta)) continue;
      const choiceIndex = chatIndex(choice.index);
      const delta = choice.delta;
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      // A Chat provider's reasoning is a Responses reasoning item with the text as its summary.
      if (choiceIndex === 0 && isWireText(reasoning) && reasoning.length > 0) output += (slots.has("reasoning") ? "" : add("reasoning", "reasoning", { id: `rs_${id}`, type: "reasoning", summary: [] })) + append("reasoning", reasoning);
      if (isWireText(delta.content) && delta.content.length > 0) output += text(choiceIndex, delta.content);
      for (const cited of chatCitations(delta.annotations)) output += cite(choiceIndex, cited);
      for (const candidate of isWireArray(delta.tool_calls) ? delta.tool_calls : []) {
        if (!isWireObject(candidate)) continue;
        const key = `call:${choiceIndex}:${chatIndex(candidate.index)}`;
        const named = isWireObject(candidate.function) ? candidate.function : {};
        const fragment = isWireText(named.arguments) ? named.arguments : "";
        const call = calls.get(key) ?? { name: "", arguments: "", opened: false };
        calls.set(key, call);
        if (isWireText(candidate.id)) call.id = candidate.id;
        if (isWireText(named.name)) call.name = named.name;
        if (call.opened) { if (fragment.length > 0) output += append(key, fragment); continue; }
        call.arguments += fragment;
        if (call.id === undefined || call.name.length === 0) continue;
        call.opened = true;
        const declaration = declarations.find((tool) => tool.name === call.name);
        output += add(key, "function_call", { id: `fc_${call.id}`, type: "function_call", call_id: call.id, name: declaration?.localName ?? call.name, status: "in_progress", arguments: "", ...(declaration?.namespace === undefined ? {} : { namespace: declaration.namespace }) });
        if (call.arguments.length > 0) output += append(key, call.arguments);
      }
    }
    return output;
  };
  return eventRewriter(state, process, () => fail("upstream_stream_interrupted", "the upstream stream ended before its terminal event", false));
};

/** Rebuild a complete Responses SSE turn from the upstream's real chat chunks. */
export const chatToResponses = (body: string, asked: WireObject, state?: ModelConversionState): string => rewriteWhole(createChatToResponsesStreamRewriter(asked, state), body);

/** Rebuild one ordinary OpenAI Responses object from the compatible stream. */
export const chatToResponse = (body: string, asked: WireObject): WireObject => {
  const generated = chatToResponses(body, asked);
  for (const block of generated.replace(/\r\n/g, "\n").split("\n\n")) {
    const lines = block.split("\n");
    if (!lines.some((line) => line === "event: response.completed" || line === "event: response.failed")) continue;
    const raw = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
    try {
      // SAFETY: JSON.parse returns a JSON-compatible value and parseWireObject rejects every other shape.
      const event = parseWireObject(JSON.parse(raw) as WireInput);
      if (isWireObject(event?.response)) return event.response;
    } catch { break; }
  }
  return { object: "error", error: { code: "upstream_stream_interrupted", message: "the compatible upstream did not complete a response" } };
};
