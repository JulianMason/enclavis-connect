import { randomBytes } from "node:crypto";
import { createIncrementalModelEventParser, normalizeSseEvents, type IncrementalModelEventV1, type NormalizedModelEventV1 } from "./model-contract.js";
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
  return path === "/v1/messages" && identity !== "anthropic" && identity !== "claude" && !/anthropic/i.test(endpoint);
};

const responseContent = (value: WireValue | undefined): string => {
  if (isWireText(value)) return value;
  if (!isWireArray(value)) return "";
  return value.map((part) => {
    if (!isWireObject(part)) return "";
    const text = part.text;
    return isWireText(text) ? text : "";
  }).join("");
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
  for (const item of items) {
    if (!isWireObject(item)) continue;
    const row = item;
    // Pi's Responses provider sends ordinary role/content messages without
    // the optional `type: "message"` discriminator.  OpenAI accepts both
    // shapes; silently ignoring the latter turns a real Pi request into an
    // empty upstream conversation.
    if (row.type === "message" || (row.type === undefined && (row.role === "assistant" || row.role === "developer" || row.role === "system" || row.role === "user"))) {
      const content = responseContent(row.content);
      if (content.length > 0) messages.push({ role: row.role === "assistant" ? "assistant" : row.role === "developer" || row.role === "system" ? "system" : "user", content });
    } else if (row.type === "function_call" && isWireText(row.call_id) && isWireText(row.name)) {
      const namespace = isWireText(row.namespace) ? row.namespace : undefined;
      messages.push({ role: "assistant", content: null, tool_calls: [{ id: row.call_id, type: "function", function: { name: namespace === undefined ? row.name : `${namespace}__${row.name}`, arguments: isWireText(row.arguments) ? row.arguments : "" } }] });
    } else if (row.type === "function_call_output" && isWireText(row.call_id)) {
      messages.push({ role: "tool", tool_call_id: row.call_id, content: isWireText(row.output) ? row.output : JSON.stringify(row.output ?? "") });
    }
  }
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
  return converted;
};

/** Convert OpenCode's standard Chat Completions request to Codex Responses. */
export const chatRequestToResponses = (asked: WireObject): WireObject => {
  const instructions: string[] = [];
  const input: WireValue[] = [];
  const textParts = (value: WireValue | undefined, output: boolean): WireValue[] => {
    if (isWireText(value)) return [{ type: output ? "output_text" : "input_text", text: value }];
    if (!isWireArray(value)) return [];
    return value.flatMap((part) => {
      if (!isWireObject(part) || !isWireText(part.text)) return [];
      return [{ type: output ? "output_text" : "input_text", text: part.text }];
    });
  };
  const addMessage = (role: "user" | "assistant", value: WireValue | undefined): void => {
    const content = textParts(value, role === "assistant");
    if (content.length > 0) input.push({ type: "message", role, content });
  };
  if (isWireArray(asked.messages)) for (const candidate of asked.messages) {
    if (!isWireObject(candidate) || !isWireText(candidate.role)) continue;
    const row = candidate;
    if (row.role === "system" || row.role === "developer") {
      const text = textParts(row.content, false).flatMap((part) => isWireObject(part) && isWireText(part.text) ? [part.text] : []);
      instructions.push(...text);
      continue;
    }
    if (row.role === "user") {
      addMessage("user", row.content);
      continue;
    }
    if (row.role === "assistant") {
      addMessage("assistant", row.content);
      if (isWireArray(row.tool_calls)) for (const call of row.tool_calls) {
        if (!isWireObject(call) || !isWireText(call.id) || !isWireObject(call.function) || !isWireText(call.function.name)) continue;
        input.push({ type: "function_call", call_id: call.id, name: call.function.name, arguments: isWireText(call.function.arguments) ? call.function.arguments : "" });
      }
      continue;
    }
    if (row.role === "tool" && isWireText(row.tool_call_id)) {
      input.push({ type: "function_call_output", call_id: row.tool_call_id, output: isWireText(row.content) ? row.content : JSON.stringify(row.content ?? "") });
    }
  }
  const converted: WireObject = { model: asked.model, instructions: instructions.join("\n\n"), input, stream: true };
  if (isWireArray(asked.tools)) converted.tools = asked.tools.flatMap((candidate) => {
    if (!isWireObject(candidate) || candidate.type !== "function" || !isWireObject(candidate.function) || !isWireText(candidate.function.name)) return [];
    const fn = candidate.function;
    const tool: WireObject = { type: "function", name: fn.name, parameters: fn.parameters ?? { type: "object", properties: {} } };
    if (isWireText(fn.description)) tool.description = fn.description;
    return [tool];
  });
  if (isWireNumber(asked.max_tokens)) converted.max_output_tokens = asked.max_tokens;
  if (isWireText(asked.reasoning_effort)) converted.reasoning = { effort: asked.reasoning_effort };
  if (asked.tool_choice === "auto" || asked.tool_choice === "none" || asked.tool_choice === "required") converted.tool_choice = asked.tool_choice;
  const toolChoice = asked.tool_choice;
  if (isWireObject(toolChoice) && toolChoice.type === "function" && isWireObject(toolChoice.function) && isWireText(toolChoice.function.name)) converted.tool_choice = { type: "function", name: toolChoice.function.name };
  if (isWireBoolean(asked.parallel_tool_calls)) converted.parallel_tool_calls = asked.parallel_tool_calls;
  return converted;
};

interface ResponseEvent { readonly name?: string; readonly payload?: WireObject; readonly terminal: boolean; }
interface StreamCall { chatIndex: number; id?: string; name?: string; arguments: string; emitted: boolean }

const responseEventTypes = new Set([
  "response.created", "response.output_item.added", "response.output_text.delta",
  "response.output_text.done", "response.function_call_arguments.delta",
  "response.function_call_arguments.done", "response.output_item.done",
  "response.completed", "response.incomplete", "response.failed", "error",
]);

const eventName = (explicit: string | undefined, payload: WireObject): string | undefined => {
  // The ChatGPT subscription stream may pack several complete `data:` JSON
  // records under one SSE event line.  Its payload type is therefore the only
  // reliable identity for each record; the event line remains the fallback
  // for ordinary SSE producers.
  if (isWireText(payload.type) && responseEventTypes.has(payload.type)) return payload.type;
  return explicit;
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

/** Parse Responses SSE while retaining the payload on its terminal event. */
const responseEvents = (body: string): readonly ResponseEvent[] => {
  // ChatGPT's subscription gateway may omit the blank delimiter immediately
  // before the next Responses control record. Make that boundary explicit;
  // payload identity still comes from each JSON `type`, not from this hint.
  const normalized = body.replace(/\r\n/g, "\n").replace(/\n(?=event:\s*response\.)/g, "\n\n");
  const events = normalized.split("\n\n").flatMap((block): ResponseEvent[] => {
  if (block.length === 0) return [];
  let name: string | undefined;
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) name = line.slice(6).trim() || undefined;
    else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
  }
  if (data.includes("[DONE]")) return [{ name, terminal: true }];
  // CLIProxyAPI's production stream fixture covers a compacted form where
  // multiple complete JSON `data:` records share one frame.  Prefer those
  // individual records when every line is valid JSON; preserve the ordinary
  // multiline-data rule as the fallback.
  const individual = data.map((payload) => {
    try { return parseWireObject(JSON.parse(payload) as WireInput); }
    catch { return undefined; }
  });
  const completeRecords = individual.filter((value): value is WireObject => value !== undefined);
  const payloads = completeRecords.length > 0
    ? completeRecords
    : (() => {
      try { return [parseWireObject(JSON.parse(data.join("\n")) as WireInput)]; }
      catch { return [undefined]; }
    })();
  return payloads.flatMap((parsed): readonly ResponseEvent[] => {
    if (parsed === undefined) return [];
    const resolved = eventName(name, parsed);
    return [{ name: resolved, payload: parsed, terminal: resolved === "response.completed" || resolved === "response.incomplete" || resolved === "response.failed" }];
  });
  });
  // The ChatGPT subscription may emit the terminal event as a compacted
  // control record after its data payload. It is still an explicit protocol
  // completion signal, even when that payload was not a standalone JSON line.
  if (!events.some((event) => event.terminal)) {
    const terminal = normalized.match(/(?:^|\n)event:\s*(response\.(?:completed|incomplete|failed))\s*(?:\n|$)/)?.[1];
    if (terminal !== undefined) events.push({ name: terminal, terminal: true });
  }
  return events;
};

/** True when a Responses stream contains an explicit terminal record. */
export const hasResponsesTerminal = (body: string): boolean => responseEvents(body).some((event) => event.terminal);

/** Extract the native response object from a completed Codex SSE transcript. */
export const completedCodexResponse = (body: string): WireObject | undefined => {
  const events = responseEvents(body);
  const response = [...events].reverse().find((event) => event.name === "response.completed" && isWireObject(event.payload?.response))?.payload?.response;
  if (!isWireObject(response)) return undefined;
  if (isWireArray(response.output) && response.output.length > 0) return response;
  const output = new Map<number, WireObject>();
  for (const event of events) {
    const payload = event.payload;
    if (event.name === "response.output_item.done" && isWireObject(payload) && isWireObject(payload.item) && isWireNumber(payload.output_index) && Number.isInteger(payload.output_index) && payload.output_index >= 0) output.set(payload.output_index, payload.item);
  }
  return output.size === 0 ? response : { ...response, output: [...output.entries()].sort(([left], [right]) => left - right).map(([, item]) => item) };
};

const responseItemText = (item: WireObject): string => responseContent(item.content);
const responseCompletionUsage = (value: WireValue | undefined): WireObject | undefined => {
  if (!isWireObject(value)) return undefined;
  const input = value.input_tokens;
  const output = value.output_tokens;
  const total = value.total_tokens;
  if (![input, output, total].every((count) => isWireNumber(count) && Number.isSafeInteger(count) && count >= 0)) return undefined;
  const inputDetails = isWireObject(value.input_tokens_details) ? value.input_tokens_details : {};
  const outputDetails = isWireObject(value.output_tokens_details) ? value.output_tokens_details : {};
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: total,
    prompt_tokens_details: { cached_tokens: isWireNumber(inputDetails.cached_tokens) ? inputDetails.cached_tokens : 0 },
    completion_tokens_details: { reasoning_tokens: isWireNumber(outputDetails.reasoning_tokens) ? outputDetails.reasoning_tokens : 0 },
  };
};

/** Convert Codex Responses SSE into the Chat stream OpenCode consumes. */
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

const boundedProviderText = (value: WireValue | undefined, maximum: number): string | undefined => {
  if (!isWireText(value)) return undefined;
  const sanitized = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return sanitized.length === 0 ? undefined : sanitized.slice(0, maximum);
};

const responseFailure = (events: readonly ResponseEvent[]): ModelConversionFailure | undefined => {
  for (const event of [...events].reverse()) {
    if (event.name !== "response.failed" && event.name !== "response.error" && event.name !== "error" && event.payload?.type !== "error") continue;
    const response = isWireObject(event.payload?.response) ? event.payload.response : undefined;
    const nested = isWireObject(response?.error) ? response.error : isWireObject(event.payload?.error) ? event.payload.error : event.payload;
    if (!isWireObject(nested)) continue;
    const message = boundedProviderText(nested.message, 512) ?? "the model returned an error";
    const type = boundedProviderText(nested.type, 64) ?? "upstream_invalid";
    const code = boundedProviderText(nested.code, 64);
    const retryAfterMsValue = nested.retry_after_ms;
    const retryAfterSecondsValue = nested.retry_after;
    const retryAfterMs = isWireNumber(retryAfterMsValue) && Number.isSafeInteger(retryAfterMsValue) && retryAfterMsValue > 0 && retryAfterMsValue <= 3_600_000
      ? retryAfterMsValue
      : isWireNumber(retryAfterSecondsValue) && Number.isFinite(retryAfterSecondsValue) && retryAfterSecondsValue > 0 && retryAfterSecondsValue <= 3_600
        ? Math.ceil(retryAfterSecondsValue * 1_000)
        : undefined;
    return { type, ...(code === undefined ? {} : { code }), message, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
  }
  return undefined;
};

export const responsesToChatCompletions = (body: string, asked: WireObject, state?: ModelConversionState): string => {
  const events = responseEvents(body);
  const providerFailure = responseFailure(events);
  const failed = providerFailure !== undefined;
  const terminal = events.some((source) => source.terminal);
  if (state !== undefined) { state.done = terminal; state.succeeded = false; state.failed = failed || !terminal; state.failure = providerFailure; }
  const responseFromEvent = (event: ResponseEvent | undefined): WireObject | undefined => event === undefined || !isWireObject(event.payload?.response) ? undefined : event.payload.response;
  const completed = [...events].reverse().map(responseFromEvent).find((value): value is WireObject => value !== undefined);
  const created = events.find((event) => isWireObject(event.payload?.response));
  const response = completed ?? responseFromEvent(created);
  const id = isWireText(response?.id) ? response.id : `chatcmpl_${randomBytes(12).toString("hex")}`;
  const model = isWireText(response?.model) ? response.model : isWireText(asked.model) ? asked.model : "unknown";
  const createdAt = isWireNumber(response?.created_at) ? response.created_at : Math.floor(Date.now() / 1000);
  const text = new Map<number, string>();
  const calls = new Map<number, { id?: string; name?: string; arguments: string }>();
  let usage: WireObject | undefined;
  for (const event of events) {
    const value = event.payload;
    if (value === undefined) continue;
    const index = isWireNumber(value.output_index) && Number.isInteger(value.output_index) && value.output_index >= 0 ? value.output_index : 0;
    if (event.name === "response.output_text.delta" && isWireText(value.delta)) text.set(index, `${text.get(index) ?? ""}${value.delta}`);
    if (event.name === "response.function_call_arguments.delta" && isWireText(value.delta)) {
      const call = calls.get(index) ?? { arguments: "" };
      if (isWireText(value.call_id)) call.id = value.call_id;
      if (isWireText(value.name)) call.name = value.name;
      call.arguments += value.delta;
      calls.set(index, call);
    }
    if (event.name === "response.output_item.done" && isWireObject(value.item)) {
      const item = value.item;
      if (item.type === "message" && !text.has(index)) text.set(index, responseItemText(item));
      if (item.type === "function_call") {
        const call = calls.get(index) ?? { arguments: "" };
        if (isWireText(item.call_id)) call.id = item.call_id;
        if (isWireText(item.name)) call.name = item.name;
        if (isWireText(item.arguments) && call.arguments.length === 0) call.arguments = item.arguments;
        calls.set(index, call);
      }
    }
    if (event.name === "response.completed" && isWireObject(value.response)) usage = responseCompletionUsage(value.response.usage);
  }
  const event = (value: WireObject): string => `data: ${JSON.stringify(value)}\n\n`;
  let output = "";
  const choices: WireValue[] = [];
  for (const [index, value] of [...text.entries()].sort(([left], [right]) => left - right)) if (value.length > 0) {
    choices.push({ index, delta: { role: "assistant", content: value }, finish_reason: null });
  }
  for (const [index, call] of [...calls.entries()].sort(([left], [right]) => left - right)) {
    if (!isWireText(call.id) || !isWireText(call.name)) { if (state !== undefined) state.failed = true; return event({ error: { message: "the model returned an incomplete tool call", type: "upstream_invalid" } }); }
    choices.push({ index: 0, delta: { role: "assistant", tool_calls: [{ index, id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } }] }, finish_reason: null });
  }
  for (const choice of choices) output += event({ id, object: "chat.completion.chunk", created: createdAt, model, choices: [choice] as readonly WireValue[] });
  const finishReason = calls.size > 0 ? "tool_calls" : "stop";
  const finish: WireObject = { id, object: "chat.completion.chunk", created: createdAt, model, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] };
  if (usage !== undefined) finish.usage = usage;
  output += event(finish);
  if (failed || !terminal) return event({ error: providerFailure === undefined ? { message: "the model stream ended early", type: "upstream_invalid" } : { message: providerFailure.message, type: providerFailure.type, ...(providerFailure.code === undefined ? {} : { code: providerFailure.code }), ...(providerFailure.retryAfterMs === undefined ? {} : { retry_after_ms: providerFailure.retryAfterMs }) } });
  if (state !== undefined) { state.succeeded = true; state.failed = false; state.failure = undefined; }
  return output + "data: [DONE]\n\n";
};

/**
 * Rewrites one Codex Responses stream into the Chat SSE OpenCode consumes.
 *
 * Only one SSE record is retained at a time. Text and function arguments are
 * emitted as their upstream deltas arrive; the terminal Responses event is
 * converted into the Chat finish chunk and `[DONE]`. An oversized or malformed
 * record fails closed with one Chat error rather than leaking Responses bytes.
 */
export const createResponsesToChatCompletionsStreamRewriter = (asked: WireObject): ModelStreamRewriter => {
  const maximumRecordBytes = 1024 * 1024;
  const id = `chatcmpl_${randomBytes(12).toString("hex")}`;
  const model = isWireText(asked.model) ? asked.model : "unknown";
  let responseId = id;
  let responseModel = model;
  let created = Math.floor(Date.now() / 1000);
  let finished = false;
  let succeeded = false;
  let finishReason: WireValue = "stop";
  let usage: WireObject | undefined;
  let eventDriven = false;
  const textStarted = new Set<number>();
  // Responses output indexes identify items in the upstream response. Chat
  // tool indexes identify tool calls within its one assistant choice. They are
  // not interchangeable: a reasoning item can occupy output index zero.
  const calls = new Map<number, StreamCall>();

  const event = (value: WireObject): string => `data: ${JSON.stringify(value)}\n\n`;
  const chunk = (choice: WireObject): string => event({ id: responseId, object: "chat.completion.chunk", created, model: responseModel, choices: [choice] });
  const error = (message: string): Buffer => {
    finished = true;
    succeeded = false;
    return Buffer.from(event({ error: { message, type: "upstream_invalid" } }) + "data: [DONE]\n\n", "utf8");
  };

  const responseFrom = (payload: WireObject | undefined): WireObject | undefined => isWireObject(payload?.response) ? payload.response : undefined;
  const updateResponse = (response: WireObject | undefined): void => {
    if (response === undefined) return;
    if (isWireText(response.id)) responseId = response.id;
    if (isWireText(response.model)) responseModel = response.model;
    if (isWireNumber(response.created_at) && Number.isSafeInteger(response.created_at)) created = response.created_at;
    const nextUsage = responseCompletionUsage(response.usage);
    if (nextUsage !== undefined) usage = nextUsage;
  };
  const outputIndex = (value: WireValue | undefined): number => isWireNumber(value) && Number.isInteger(value) && value >= 0 ? value : 0;
  const callFor = (index: number): StreamCall => {
    const existing = calls.get(index);
    if (existing !== undefined) return existing;
    const next = { chatIndex: calls.size, arguments: "", emitted: false };
    calls.set(index, next);
    return next;
  };
  const callMetadata = (call: { chatIndex: number; id?: string; name?: string; arguments: string; emitted: boolean }, value: WireObject): void => {
    if (isWireText(value.call_id)) call.id = value.call_id;
    if (isWireText(value.name)) call.name = value.name;
    if (isWireObject(value.item)) {
      if (isWireText(value.item.call_id)) call.id = value.item.call_id;
      if (isWireText(value.item.id) && call.id === undefined) call.id = value.item.id;
      if (isWireText(value.item.name)) call.name = value.item.name;
    }
  };
  const callChunk = (call: { chatIndex: number; id?: string; name?: string; arguments: string }, argumentsDelta: string): string => {
    const functionValue: WireObject = { arguments: argumentsDelta };
    if (call.name !== undefined) functionValue.name = call.name;
    const toolCall: WireObject = { index: call.chatIndex, type: "function", function: functionValue };
    if (call.id !== undefined) toolCall.id = call.id;
    return chunk({ index: 0, delta: { role: "assistant", tool_calls: [toolCall] }, finish_reason: null });
  };
  const callsAreComplete = (): boolean => [...calls.values()].every((call) => call.id !== undefined && call.name !== undefined);
  const finish = (reason: WireValue): Buffer => {
    if (finished) return Buffer.alloc(0);
    finished = true;
    finishReason = reason;
    const final: WireObject = { id: responseId, object: "chat.completion.chunk", created, model: responseModel, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] };
    if (usage !== undefined) final.usage = usage;
    return Buffer.from(event(final) + "data: [DONE]\n\n", "utf8");
  };
  const process = (payload: WireObject | undefined, explicitName: string | undefined, terminal: boolean): Buffer => {
    if (finished) return Buffer.alloc(0);
    if (terminal && payload === undefined) return finish(finishReason);
    if (payload === undefined) return error("the Responses stream contained a non-object event");
    const name = eventName(explicitName, payload);
    updateResponse(responseFrom(payload));
    const index = outputIndex(payload.output_index);
    if (name === "response.output_text.delta" && isWireText(payload.delta)) {
      const first = !textStarted.has(index);
      textStarted.add(index);
      const delta: WireObject = { content: payload.delta };
      if (first) delta.role = "assistant";
      return Buffer.from(chunk({ index: 0, delta, finish_reason: null }), "utf8");
    }
    if (name === "response.output_item.added") {
      if (isWireObject(payload.item) && payload.item.type === "function_call") {
        const call = callFor(index);
        callMetadata(call, payload);
        if (isWireText(payload.item.arguments)) call.arguments = payload.item.arguments;
      }
      return Buffer.alloc(0);
    }
    if (name === "response.function_call_arguments.delta" && isWireText(payload.delta)) {
      const call = callFor(index);
      callMetadata(call, payload);
      call.arguments += payload.delta;
      call.emitted = true;
      return Buffer.from(callChunk(call, payload.delta), "utf8");
    }
    if (name === "response.function_call_arguments.done" && isWireText(payload.arguments)) {
      const call = callFor(index);
      callMetadata(call, payload);
      if (call.arguments.length === 0) {
        call.arguments = payload.arguments;
        call.emitted = true;
        return Buffer.from(callChunk(call, payload.arguments), "utf8");
      }
      return Buffer.alloc(0);
    }
    if (name === "response.output_item.done" && isWireObject(payload.item)) {
      const item = payload.item;
      if (item.type === "message" && !textStarted.has(index)) {
        const text = responseItemText(item);
        if (text.length > 0) {
          textStarted.add(index);
          return Buffer.from(chunk({ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }), "utf8");
        }
      }
      if (item.type === "function_call") {
        const call = callFor(index);
        callMetadata(call, payload);
        if (isWireText(item.arguments) && call.arguments.length === 0) call.arguments = item.arguments;
        if (!call.emitted && call.arguments.length > 0) {
          call.emitted = true;
          return Buffer.from(callChunk(call, call.arguments), "utf8");
        }
      }
      return Buffer.alloc(0);
    }
    if (name === "response.completed") {
      if (!callsAreComplete()) return error("the model returned an incomplete tool call");
      succeeded = true;
      return finish(calls.size > 0 ? "tool_calls" : "stop");
    }
    if (name === "response.incomplete") {
      const response = responseFrom(payload);
      const details = isWireObject(response?.incomplete_details) ? response.incomplete_details : undefined;
      const reason = details?.reason;
      if (!callsAreComplete()) return error("the model returned an incomplete tool call");
      const finishReason = reason === "max_output_tokens" ? "length" : reason === "content_filter" ? "content_filter" : calls.size > 0 ? "tool_calls" : "stop";
      succeeded = true;
      return finish(finishReason);
    }
    if (name === "response.failed" || name === "response.error" || name === "error" || payload.type === "error") return error("the model returned an error");
    return Buffer.alloc(0);
  };
  let emitted: Buffer[] = [];
  const processEvent = (event: IncrementalModelEventV1): Buffer => {
    if (event.kind === "comment") return Buffer.alloc(0);
    if (event.kind === "malformed") return error("the Responses stream contained invalid JSON");
    return process(event.payload, event.event, event.kind === "terminal");
  };
  const parser = createIncrementalModelEventParser((event) => { emitted.push(processEvent(event)); });
  const drain = (): Buffer => { const output = Buffer.concat(emitted); emitted = []; return output; };

  return {
    push: (bytes: Buffer): Buffer => {
      if (finished) return Buffer.alloc(0);
      if (bytes.byteLength > maximumRecordBytes) return error("the Responses stream contained an oversized event");
      parser.push(bytes);
      return drain();
    },
    pushEvent: (event: IncrementalModelEventV1): Buffer => { eventDriven = true; return processEvent(event); },
    finish: (): Buffer => {
      if (!finished) {
        if (!eventDriven) parser.finish();
        const output = drain();
        if (!finished) return Buffer.concat([output, error("the Responses stream ended before its terminal event")]);
        return output;
      }
      return Buffer.alloc(0);
    },
    done: (): boolean => finished,
    succeeded: (): boolean => succeeded,
  } satisfies ModelStreamRewriter;
};

/** Convert the interoperable Anthropic Messages subset Claude Code sends into Chat Completions. */
export const messagesToChat = (asked: WireObject): WireObject => {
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
    for (const candidate of blocks) {
      if (!isWireObject(candidate)) continue;
      const block = candidate;
      if (block.type === "text" && isWireText(block.text)) text.push(block.text);
      else if (block.type === "tool_use" && isWireText(block.id) && isWireText(block.name)) calls.push({ id: block.id, type: "function", function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } });
      else if (block.type === "tool_result" && isWireText(block.tool_use_id)) results.push({ role: "tool", tool_call_id: block.tool_use_id, content: responseContent(block.content) || JSON.stringify(block.content ?? "") });
      else throw new Error("unsupported Anthropic content block");
    }
    if (calls.length > 0 && role !== "assistant") throw new Error("Anthropic tool_use must be in an assistant message");
    if (results.length > 0 && role !== "user") throw new Error("Anthropic tool_result must be in a user message");
    if (calls.length > 0) messages.push({ role: "assistant", content: text.join("") || null, tool_calls: calls });
    // Tool results are their own Chat messages.  A following text block is
    // retained as a distinct user message so it cannot be mistaken for a
    // tool result by an OpenAI-compatible upstream.
    messages.push(...results);
    if (calls.length === 0 && text.length > 0) messages.push({ role, content: text.join("") });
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
  return converted;
};

/** Rebuild Anthropic's stream framing from a completed Chat Completions stream. */
export const chatToMessages = (body: string, asked: WireObject): string => {
  const events = normalizeSseEvents(body);
  const chunks = wireDataChunks(events);
  const first = chunks.find((chunk) => isWireText(chunk.id));
  const id = isWireText(first?.id) ? `msg_${first.id}` : `msg_${randomBytes(12).toString("hex")}`;
  const textByChoice = new Map<number, string>();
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
  let output = event("message_start", { message: { id, type: "message", role: "assistant", model: asked.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: usage?.input_tokens ?? 0, output_tokens: 0 } } });
  let index = 0;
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
  for (const chunk of chunks) {
    const choices = isWireArray(chunk.choices) ? chunk.choices : [];
    for (const choice of choices) {
      if (!isWireObject(choice)) continue;
      const choiceIndex = isWireNumber(choice.index) && Number.isInteger(choice.index) && choice.index >= 0 ? choice.index : 0;
      if (!isWireObject(choice.delta)) continue;
      const row = choice.delta;
      if (isWireText(row.content)) textByChoice.set(choiceIndex, `${textByChoice.get(choiceIndex) ?? ""}${row.content}`);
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
  const completeCalls = [...calls.values()].sort((left, right) => left.choiceIndex - right.choiceIndex || left.callIndex - right.callIndex);
  if (completeCalls.length > 0) {
    const declarations = responseToolDeclarations(asked);
    const completed: WireValue[] = [];
    let outputIndex = 0;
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
  output += event("response.output_item.added", { output_index: 0, item });
  output += event("response.content_part.added", { output_index: 0, item_id: item.id, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
  output += event("response.output_text.delta", { output_index: 0, item_id: item.id, content_index: 0, delta: text });
  const done = { ...item, status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  output += event("response.output_text.done", { output_index: 0, item_id: item.id, content_index: 0, text });
  output += event("response.content_part.done", { output_index: 0, item_id: item.id, content_index: 0, part: done.content[0] });
  output += event("response.output_item.done", { output_index: 0, item: done });
  if (state !== undefined) { state.succeeded = true; state.failed = false; }
  return output + event("response.completed", { response: { ...base, status: "completed", output: [done], tools: asked.tools, tool_choice: asked.tool_choice, ...completedMetadata } });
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
