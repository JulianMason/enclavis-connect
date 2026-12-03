import { randomBytes } from "node:crypto";
import { normalizeSseEvents, type IncrementalModelEventV1, type NormalizedModelEventV1 } from "./model-contract.js";
import { isWireArray, isWireBoolean, isWireNumber, isWireObject, isWireText, parseWireObject, type WireInput, type WireObject, type WireValue } from "./wire-value.js";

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

const wireDataChunks = (events: readonly NormalizedModelEventV1[]): WireObject[] => events.flatMap((event) => event.kind === "data" ? [event.payload] : []);

const isUpstreamError = (event: ReturnType<typeof normalizeSseEvents>[number]): boolean => {
  if (event.kind !== "data") return false;
  return event.event === "error" || isWireObject(event.payload.error);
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
  // Messages target reads them from there. The reasoning effort is left out: it tunes the call, not the
  // answer, and a Chat provider that does not know the field refuses the whole call.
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

/** Convert the interoperable Anthropic Messages subset Claude Code sends into Chat Completions. */
export const messagesToChat = (asked: WireObject, keepTopK = false): WireObject => {
  const messages: WireValue[] = [];
  const system = asked.system;
  const systemText = responseContent(system);
  if (systemText.length > 0) messages.push({ role: "system", content: systemText });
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
      if (image !== undefined) parts.push(image);
      else if (block.type === "text" && isWireText(block.text)) { text.push(block.text); parts.push({ type: "text", text: block.text }); }
      else if (block.type === "thinking" && isWireText(block.thinking)) thought.push(block.thinking);
      else if (block.type === "redacted_thinking") continue;
      else if (block.type === "tool_use" && isWireText(block.id) && isWireText(block.name)) calls.push({ id: block.id, type: "function", function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } });
      else if (block.type === "tool_result" && isWireText(block.tool_use_id)) {
        const shown = chatParts(block.content, messagesImage);
        const output = shown === undefined ? undefined : toolOutput(shown);
        if (output !== undefined) parts.push(...output.images);
        results.push({ role: "tool", tool_call_id: block.tool_use_id, content: output?.text ?? (responseContent(block.content) || JSON.stringify(block.content ?? "")) });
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
    if (calls.length === 0 && (text.length > 0 || images)) messages.push({ role, content: images ? parts : text.join(""), ...reasoning });
  }
  const converted: WireObject = { model: asked.model, stream: true, messages };
  if (isWireNumber(asked.max_tokens)) converted.max_tokens = asked.max_tokens;
  if (isWireArray(asked.tools)) converted.tools = asked.tools.map((value) => {
    if (!isWireObject(value)) throw new Error("invalid Anthropic tool declaration");
    const tool = value;
    if (tool.type !== undefined) throw new Error("Anthropic server tools are not supported by this model connection");
    if (!isWireText(tool.name)) throw new Error("Anthropic tool declaration has no name");
    const functionValue: WireObject = { name: tool.name, parameters: tool.input_schema ?? { type: "object", properties: {} } };
    if (isWireText(tool.description)) functionValue.description = tool.description;
    return { type: "function", function: functionValue };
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
  // Thinking and effort tune how the model works, not what the answer is, so they stay out.
  if (keepTopK && isWireNumber(asked.top_k)) converted.top_k = asked.top_k;
  return converted;
};

/** Rebuild Anthropic's stream framing from a completed Chat Completions stream. */
export const chatToMessages = (body: string, asked: WireObject): string => {
  const events = normalizeSseEvents(body);
  const chunks = wireDataChunks(events);
  const first = chunks.find((chunk) => isWireText(chunk.id));
  const id = isWireText(first?.id) ? `msg_${first.id}` : `msg_${randomBytes(12).toString("hex")}`;
  const textByChoice = new Map<number, string>();
  let thinking = "";
  // Chat's tool-call index is scoped to a choice and may begin at a non-zero
  // value.  It is an identity for assembling fragments, never the outbound
  // Anthropic content-block index.
  const calls = new Map<string, { choiceIndex: number; callIndex: number; id?: string; name: string; arguments: string }>();
  let stop = "end_turn";
  for (const chunk of chunks) for (const choice of isWireArray(chunk.choices) ? chunk.choices : []) {
    if (!isWireObject(choice)) continue;
    const row = choice;
    const choiceIndex = isWireNumber(row.index) && Number.isInteger(row.index) && row.index >= 0 ? row.index : 0;
    if (row.finish_reason === "tool_calls") stop = "tool_use";
    if (!isWireObject(row.delta)) continue;
    const delta = row.delta;
    if (isWireText(delta.content)) textByChoice.set(choiceIndex, `${textByChoice.get(choiceIndex) ?? ""}${delta.content}`);
    const reasoning = delta.reasoning_content ?? delta.reasoning;
    if (choiceIndex === 0 && isWireText(reasoning)) thinking += reasoning;
    if (isWireArray(delta.tool_calls)) for (const candidate of delta.tool_calls) {
      if (!isWireObject(candidate)) continue;
      const call = candidate;
      const callIndex = isWireNumber(call.index) && Number.isInteger(call.index) && call.index >= 0 ? call.index : 0;
      const key = `${choiceIndex}:${callIndex}`;
      const functionValue = isWireObject(call.function) ? call.function : undefined;
      // A later fragment may carry the id or name, so assemble first. But a
      // completed tool call missing either is malformed—not an invitation to
      // mint an identity which an agent could then execute.
      const current = calls.get(key) ?? { choiceIndex, callIndex, name: "", arguments: "" };
      if (isWireText(call.id)) current.id = call.id;
      if (isWireText(functionValue?.name)) current.name = functionValue.name;
      if (isWireText(functionValue?.arguments)) current.arguments += functionValue.arguments;
      calls.set(key, current);
    }
  }
  const event = (name: string, value: WireObject): string => `event: ${name}\ndata: ${JSON.stringify({ type: name, ...value })}\n\n`;
  const upstreamError = events.find(isUpstreamError);
  const terminal = events.some((source) => source.kind === "terminal");
  if (upstreamError !== undefined || !terminal) return event("error", { error: { type: "api_error", message: upstreamError === undefined ? "the upstream stream ended before its terminal event" : "the upstream returned an error event" } });
  if ([...calls.values()].some((call) => !isWireText(call.id) || call.name.length === 0)) return event("error", { error: { type: "api_error", message: "the compatible upstream returned an incomplete tool call" } });
  const usage = responseUsage(chunks);
  // Messages requires usage on message_start and message_delta, so a figure the provider did not
  // send stays zero. Messages counts cache reads apart from input_tokens, as Chat does not.
  const cachedInput = isWireObject(usage.input_tokens_details) && isWireNumber(usage.input_tokens_details.cached_tokens) && isWireNumber(usage.input_tokens) && usage.input_tokens_details.cached_tokens <= usage.input_tokens ? usage.input_tokens_details.cached_tokens : 0;
  const startUsage = { input_tokens: isWireNumber(usage.input_tokens) ? usage.input_tokens - cachedInput : 0, output_tokens: 0, ...(cachedInput > 0 ? { cache_read_input_tokens: cachedInput } : {}) };
  let output = event("message_start", { message: { id, type: "message", role: "assistant", model: asked.model, content: [], stop_reason: null, stop_sequence: null, usage: startUsage } });
  let index = 0;
  // Chat gives no signature for its reasoning, so the block carries an empty one.
  if (thinking.length > 0) { output += event("content_block_start", { index, content_block: { type: "thinking", thinking: "", signature: "" } }); output += event("content_block_delta", { index, delta: { type: "thinking_delta", thinking } }); output += event("content_block_stop", { index }); index += 1; }
  for (const [, text] of [...textByChoice.entries()].filter(([, value]) => value.length > 0).sort(([left], [right]) => left - right)) { output += event("content_block_start", { index, content_block: { type: "text", text: "" } }); output += event("content_block_delta", { index, delta: { type: "text_delta", text } }); output += event("content_block_stop", { index }); index += 1; }
  for (const call of [...calls.values()].sort((left, right) => left.choiceIndex - right.choiceIndex || left.callIndex - right.callIndex)) { output += event("content_block_start", { index, content_block: { type: "tool_use", id: call.id, name: call.name, input: {} } }); output += event("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: call.arguments } }); output += event("content_block_stop", { index }); index += 1; }
  return output + event("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: usage?.output_tokens ?? 0 } }) + event("message_stop", {});
};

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

/** Rebuild a complete Responses SSE turn from the upstream's real chat chunks. */
export const chatToResponses = (body: string, asked: WireObject, state?: ModelConversionState): string => {
  const sourceEvents = normalizeSseEvents(body);
  const upstreamError = sourceEvents.find(isUpstreamError);
  const terminal = sourceEvents.some((source) => source.kind === "terminal");
  if (state !== undefined) { state.done = terminal; state.succeeded = false; state.failed = upstreamError !== undefined || !terminal; }
  const chunks = wireDataChunks(sourceEvents);
  const first = chunks.find((chunk) => isWireText(chunk.id));
  const id = isWireText(first?.id) ? first.id : `resp_${randomBytes(12).toString("hex")}`;
  const created = isWireNumber(first?.created) ? first.created : Math.floor(Date.now() / 1000);
  let sequence = 0;
  const event = (type: string, value: WireObject): string => `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: ++sequence, ...value })}\n\n`;
  const base: WireObject = { id, object: "response", created_at: created, background: false, error: null, model: asked.model, output: [] };
  const usage = responseUsage(chunks);
  // Grok Build refuses a response.completed without usage, so zeros stand in
  // for figures a Chat provider did not send.
  const completedMetadata = { usage };
  let output = event("response.created", { response: { ...base, status: "in_progress" } }) + event("response.in_progress", { response: { ...base, status: "in_progress" } });
  // Chat Completions promises a terminal [DONE].  An EOF after partial chunks,
  // or an upstream error event, is not a completed inference. Reporting it as
  // completed would make a client execute an incomplete tool turn.
  if (upstreamError !== undefined || !terminal) {
    const error = upstreamError === undefined
      ? { code: "upstream_stream_interrupted", message: "the upstream stream ended before its terminal event" }
      : { code: "upstream_stream_error", message: "the upstream returned an error event" };
    return output + event("response.failed", { response: { ...base, status: "failed", error } });
  }
  const textByChoice = new Map<number, string>();
  // Chat completions may stream several function calls in one delta.  Their
  // argument fragments belong to the call's index, not to the whole turn.
  // Keeping that identity is what prevents two valid `{}` arguments becoming
  // the invalid combined string `{}{}` before Codex sees them again.
  // OpenAI's tool index belongs to a choice.  A multi-choice stream therefore
  // has more than one valid tool at index zero; keying only by that index loses
  // one call and joins its arguments with another. CLIProxyAPI's conformance
  // fixtures exercise exactly this collision.
  const calls = new Map<string, { choiceIndex: number; callIndex: number; id?: string; name: string; arguments: string }>();
  let thinking = "";
  for (const chunk of chunks) {
    const choices = isWireArray(chunk.choices) ? chunk.choices : [];
    for (const choice of choices) {
      if (!isWireObject(choice)) continue;
      const choiceIndex = isWireNumber(choice.index) && Number.isInteger(choice.index) && choice.index >= 0 ? choice.index : 0;
      if (!isWireObject(choice.delta)) continue;
      const row = choice.delta;
      if (isWireText(row.content)) textByChoice.set(choiceIndex, `${textByChoice.get(choiceIndex) ?? ""}${row.content}`);
      const reasoning = row.reasoning_content ?? row.reasoning;
      if (choiceIndex === 0 && isWireText(reasoning)) thinking += reasoning;
      if (isWireArray(row.tool_calls)) for (const call of row.tool_calls) if (isWireObject(call)) {
        const functionValue = isWireObject(call.function) ? call.function : undefined;
        const callIndex = isWireNumber(call.index) && Number.isInteger(call.index) && call.index >= 0 ? call.index : 0;
        const key = `${choiceIndex}:${callIndex}`;
        const current = calls.get(key) ?? { choiceIndex, callIndex, name: "", arguments: "" };
        if (isWireText(call.id)) current.id = call.id;
        if (isWireText(functionValue?.name)) current.name = functionValue.name;
        if (isWireText(functionValue?.arguments)) current.arguments += functionValue.arguments;
        calls.set(key, current);
      }
    }
  }
  if ([...calls.values()].some((call) => call.id === undefined || call.name.length === 0)) {
    const error = { code: "invalid_tool_call", message: "the compatible upstream returned an incomplete tool call" };
    if (state !== undefined) state.failed = true;
    return output + event("response.failed", { response: { ...base, status: "failed", error } });
  }
  // A Chat provider's reasoning comes first, as a Responses reasoning item with the text as its summary.
  const reasoned: WireValue[] = [];
  if (thinking.length > 0) {
    const item: WireObject = { id: `rs_${id}`, type: "reasoning", summary: [] };
    const part = { type: "summary_text", text: thinking };
    output += event("response.output_item.added", { output_index: 0, item });
    output += event("response.reasoning_summary_part.added", { output_index: 0, item_id: item.id, summary_index: 0, part: { type: "summary_text", text: "" } });
    output += event("response.reasoning_summary_text.delta", { output_index: 0, item_id: item.id, summary_index: 0, delta: thinking });
    output += event("response.reasoning_summary_text.done", { output_index: 0, item_id: item.id, summary_index: 0, text: thinking });
    output += event("response.reasoning_summary_part.done", { output_index: 0, item_id: item.id, summary_index: 0, part });
    reasoned.push({ ...item, summary: [part] });
    output += event("response.output_item.done", { output_index: 0, item: reasoned[0] });
  }
  const completeCalls = [...calls.values()].sort((left, right) => left.choiceIndex - right.choiceIndex || left.callIndex - right.callIndex);
  if (completeCalls.length > 0) {
    const declarations = responseToolDeclarations(asked);
    const completed: WireValue[] = [...reasoned];
    let outputIndex = reasoned.length;
    // A chat stream can carry text in one choice and a tool call in another.
    // Preserve both as distinct Responses output items; choosing only the tool
    // branch silently drops assistant text before a valid invocation.
    for (const [choiceIndex, text] of [...textByChoice.entries()].filter(([, value]) => value.length > 0).sort(([left], [right]) => left - right)) {
      const item: WireObject = { id: `msg_${id}_${choiceIndex}`, type: "message", role: "assistant", status: "in_progress", content: [] };
      output += event("response.output_item.added", { output_index: outputIndex, item });
      output += event("response.content_part.added", { output_index: outputIndex, item_id: item.id, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
      output += event("response.output_text.delta", { output_index: outputIndex, item_id: item.id, content_index: 0, delta: text });
      const done = { ...item, status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
      output += event("response.output_text.done", { output_index: outputIndex, item_id: item.id, content_index: 0, text });
      output += event("response.content_part.done", { output_index: outputIndex, item_id: item.id, content_index: 0, part: done.content[0] });
      output += event("response.output_item.done", { output_index: outputIndex, item: done });
      completed.push(done);
      outputIndex += 1;
    }
    for (const call of completeCalls) {
      const callId = call.id;
      if (!isWireText(callId)) continue;
      const declaration = declarations.find((tool) => tool.name === call.name);
      const returnedName = declaration?.localName ?? call.name;
      const item: WireObject = { id: `fc_${callId}`, type: "function_call", call_id: callId, name: returnedName, status: "in_progress", arguments: "" };
      if (declaration?.namespace !== undefined) item.namespace = declaration.namespace;
      output += event("response.output_item.added", { output_index: outputIndex, item });
      output += event("response.function_call_arguments.delta", { output_index: outputIndex, item_id: item.id, call_id: callId, delta: call.arguments });
      const done: WireObject = { ...item, name: returnedName, status: "completed", arguments: call.arguments };
      if (declaration?.namespace !== undefined) done.namespace = declaration.namespace;
      const doneEvent: WireObject = { output_index: outputIndex, item_id: item.id, call_id: callId, name: returnedName, arguments: call.arguments };
      if (declaration?.namespace !== undefined) doneEvent.namespace = declaration.namespace;
      output += event("response.function_call_arguments.done", doneEvent);
      output += event("response.output_item.done", { output_index: outputIndex, item: done });
      completed.push(done);
      outputIndex += 1;
    }
    output += event("response.completed", { response: { ...base, status: "completed", output: completed, tools: asked.tools, tool_choice: asked.tool_choice, ...completedMetadata } });
    if (state !== undefined) { state.succeeded = true; state.failed = false; }
    return output;
  }
  const text = [...textByChoice.entries()].sort(([left], [right]) => left - right).map(([, value]) => value).join("");
  const item: WireObject = { id: `msg_${id}`, type: "message", role: "assistant", status: "in_progress", content: [] };
  output += event("response.output_item.added", { output_index: reasoned.length, item });
  output += event("response.content_part.added", { output_index: reasoned.length, item_id: item.id, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
  output += event("response.output_text.delta", { output_index: reasoned.length, item_id: item.id, content_index: 0, delta: text });
  const done = { ...item, status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  output += event("response.output_text.done", { output_index: reasoned.length, item_id: item.id, content_index: 0, text });
  output += event("response.content_part.done", { output_index: reasoned.length, item_id: item.id, content_index: 0, part: done.content[0] });
  output += event("response.output_item.done", { output_index: reasoned.length, item: done });
  if (state !== undefined) { state.succeeded = true; state.failed = false; }
  return output + event("response.completed", { response: { ...base, status: "completed", output: [...reasoned, done], tools: asked.tools, tool_choice: asked.tool_choice, ...completedMetadata } });
};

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
