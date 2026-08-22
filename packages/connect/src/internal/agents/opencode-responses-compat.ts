import { randomBytes } from "node:crypto";
import { normalizeSseEvents } from "./model-contract.js";

/**
 * Whether this approved provider needs the explicit Responses-to-chat seam.
 *
 * OpenCode exposes OpenAI-compatible chat completions here. Ollama exposes a
 * native Responses endpoint, so every Ollama caller must retain that dialect.
 */
export const needsOpenCodeResponsesChat = (provider: string, path: string, request: Record<string, unknown>): boolean => {
  void request;
  if (path !== "/v1/responses" && path !== "/v1/messages") return false;
  return provider === "opencode";
};

const responseContent = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.map((part) => typeof part === "object" && part !== null && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "").join("");
};

/**
 * A few OpenAI-compatible services emit usage only after `finish_reason`.
 * The completed Responses event is assembled after the whole upstream stream,
 * so take the last valid usage object rather than treating the first finished
 * choice as the end.  This mirrors CLIProxyAPI's stream fixtures without
 * importing its translator/runtime.
 */
const responseUsage = (chunks: readonly Record<string, unknown>[]): Record<string, number> | undefined => {
  for (let index = chunks.length - 1; index >= 0; index -= 1) {
    const usage = chunks[index]?.usage;
    if (typeof usage !== "object" || usage === null || Array.isArray(usage)) continue;
    const value = usage as { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown };
    const input = value.prompt_tokens;
    const output = value.completion_tokens;
    const total = value.total_tokens;
    if (![input, output, total].every((count) => typeof count === "number" && Number.isSafeInteger(count) && count >= 0)) continue;
    return { input_tokens: input as number, output_tokens: output as number, total_tokens: total as number };
  }
  return undefined;
};

interface ChatToolDeclaration {
  readonly name: string;
  readonly localName: string;
  readonly namespace?: string;
  readonly description?: string;
  readonly parameters: unknown;
}

/**
 * Codex may put its MCP tools in an `additional_tools` input item rather than
 * the top-level `tools` array.  Chat completions has just one tools field, so
 * both channels are flattened here in their declared order.  The first name
 * wins because an identical tool may be advertised through both channels.
 */
const responseToolDeclarations = (asked: Record<string, unknown>): readonly ChatToolDeclaration[] => {
  const groups: unknown[] = [];
  if (Array.isArray(asked.tools)) groups.push(asked.tools);
  if (Array.isArray(asked.input)) for (const item of asked.input) {
    if (typeof item !== "object" || item === null) continue;
    const row = item as { type?: unknown; tools?: unknown };
    if (row.type === "additional_tools" && Array.isArray(row.tools)) groups.push(row.tools);
  }
  const declarations: ChatToolDeclaration[] = [];
  const named = new Set<string>();
  const add = (member: unknown, namespace?: string): void => {
    if (typeof member !== "object" || member === null) return;
    const row = member as { type?: unknown; name?: unknown; description?: unknown; parameters?: unknown };
    if (row.type !== "function" || typeof row.name !== "string") return;
    const name = namespace === undefined ? row.name : `${namespace}__${row.name}`;
    if (named.has(name)) return;
    named.add(name);
    declarations.push({ name, localName: row.name, ...(namespace === undefined ? {} : { namespace }), ...(typeof row.description === "string" ? { description: row.description } : {}), parameters: row.parameters ?? { type: "object", properties: {} } });
  };
  for (const group of groups) for (const candidate of group as unknown[]) {
    if (typeof candidate !== "object" || candidate === null) continue;
    const row = candidate as { type?: unknown; name?: unknown; tools?: unknown };
    if (row.type === "namespace" && typeof row.name === "string" && Array.isArray(row.tools)) for (const member of row.tools) add(member, row.name);
    else add(candidate);
  }
  return declarations;
};

export const hasAdditionalTools = (asked: Record<string, unknown>): boolean =>
  Array.isArray(asked.input) && asked.input.some((item) => typeof item === "object" && item !== null && (item as { type?: unknown }).type === "additional_tools");

/**
 * Ollama's native Responses route accepts ordinary top-level function tools,
 * but not Codex's `additional_tools` namespace envelope. Keep the native
 * Responses turn and only lower that envelope into its equivalent flat tool
 * declarations. This is intentionally distinct from the OpenCode chat seam.
 */
export const lowerOllamaAdditionalTools = (asked: Record<string, unknown>): Record<string, unknown> => {
  if (!hasAdditionalTools(asked) || !Array.isArray(asked.input)) return asked;
  const input = asked.input.filter((item) => typeof item !== "object" || item === null || (item as { type?: unknown }).type !== "additional_tools");
  const tools = responseToolDeclarations(asked).map((tool) => ({ type: "function", name: tool.name, ...(tool.description === undefined ? {} : { description: tool.description }), parameters: tool.parameters }));
  return { ...asked, input, tools };
};

/** Restore Codex's namespace shape after Ollama emitted a flat native tool call. */
export const restoreOllamaAdditionalToolNamespaces = (value: Record<string, unknown>, asked: Record<string, unknown>): Record<string, unknown> => {
  const declarations = new Map(responseToolDeclarations(asked).map((tool) => [tool.name, tool]));
  const item = (candidate: unknown): unknown => {
    if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) return candidate;
    const row = candidate as Record<string, unknown>;
    if (row.type !== "function_call" || typeof row.name !== "string") return row;
    const declaration = declarations.get(row.name);
    return declaration?.namespace === undefined ? row : { ...row, name: declaration.localName, namespace: declaration.namespace };
  };
  const response = (candidate: unknown): unknown => {
    if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) return candidate;
    const row = candidate as Record<string, unknown>;
    return Array.isArray(row.output) ? { ...row, output: row.output.map(item) } : row;
  };
  return {
    ...value,
    ...(value.item === undefined ? {} : { item: item(value.item) }),
    ...(value.response === undefined ? {} : { response: response(value.response) }),
  };
};

/** Convert the bounded C1 Responses conversation into OpenAI chat-completions. */
export const responsesToChat = (asked: Record<string, unknown>): Record<string, unknown> => {
  const messages: unknown[] = [];
  if (typeof asked.instructions === "string" && asked.instructions.length > 0) messages.push({ role: "system", content: asked.instructions });
  const input = typeof asked.input === "string" ? [{ type: "message", role: "user", content: [{ text: asked.input }] }] : Array.isArray(asked.input) ? asked.input : [];
  for (const item of input) {
    if (typeof item !== "object" || item === null) continue;
    const row = item as { type?: unknown; role?: unknown; content?: unknown; call_id?: unknown; name?: unknown; arguments?: unknown; output?: unknown };
    // Pi's Responses provider sends ordinary role/content messages without
    // the optional `type: "message"` discriminator.  OpenAI accepts both
    // shapes; silently ignoring the latter turns a real Pi request into an
    // empty upstream conversation.
    if (row.type === "message" || (row.type === undefined && (row.role === "assistant" || row.role === "developer" || row.role === "system" || row.role === "user"))) {
      const content = responseContent(row.content);
      if (content.length > 0) messages.push({ role: row.role === "assistant" ? "assistant" : row.role === "developer" || row.role === "system" ? "system" : "user", content });
    } else if (row.type === "function_call" && typeof row.call_id === "string" && typeof row.name === "string") {
      const namespace = typeof (row as { namespace?: unknown }).namespace === "string" ? (row as { namespace: string }).namespace : undefined;
      messages.push({ role: "assistant", content: null, tool_calls: [{ id: row.call_id, type: "function", function: { name: namespace === undefined ? row.name : `${namespace}__${row.name}`, arguments: typeof row.arguments === "string" ? row.arguments : "" } }] });
    } else if (row.type === "function_call_output" && typeof row.call_id === "string") {
      messages.push({ role: "tool", tool_call_id: row.call_id, content: typeof row.output === "string" ? row.output : JSON.stringify(row.output ?? "") });
    }
  }
  const converted: Record<string, unknown> = { model: asked.model, stream: true, messages, ...(typeof asked.max_output_tokens === "number" ? { max_tokens: asked.max_output_tokens } : {}) };
  const tools = responseToolDeclarations(asked);
  if (tools.length > 0) converted.tools = tools.map((tool) => ({ type: "function", function: { name: tool.name, ...(tool.description === undefined ? {} : { description: tool.description }), parameters: tool.parameters } }));
  if (asked.tool_choice === "auto" || asked.tool_choice === "none" || asked.tool_choice === "required") converted.tool_choice = asked.tool_choice;
  if (typeof asked.tool_choice === "object" && asked.tool_choice !== null && (asked.tool_choice as { type?: unknown }).type === "function" && typeof (asked.tool_choice as { name?: unknown }).name === "string") converted.tool_choice = { type: "function", function: { name: (asked.tool_choice as { name: string }).name } };
  // CLIProxyAPI's Responses fixtures preserve this flag.  It is not an
  // execution policy for Connect; it is the caller's wire-level request to the
  // upstream, and dropping it can silently serialize a valid multi-tool turn.
  if (typeof asked.parallel_tool_calls === "boolean") converted.parallel_tool_calls = asked.parallel_tool_calls;
  return converted;
};

/** Convert the interoperable Anthropic Messages subset Claude Code sends into Chat Completions. */
export const messagesToChat = (asked: Record<string, unknown>): Record<string, unknown> => {
  const messages: unknown[] = [];
  const system = asked.system;
  const systemText = responseContent(system);
  if (systemText.length > 0) messages.push({ role: "system", content: systemText });
  const turns = Array.isArray(asked.messages) ? asked.messages : [];
  for (const turn of turns) {
    if (typeof turn !== "object" || turn === null) continue;
    const row = turn as { role?: unknown; content?: unknown };
    if (row.role !== "assistant" && row.role !== "user") throw new Error("unsupported Anthropic message role");
    const role = row.role;
    const blocks = Array.isArray(row.content) ? row.content : undefined;
    if (blocks === undefined) { if (typeof row.content === "string") messages.push({ role, content: row.content }); continue; }
    const text: string[] = [];
    const calls: unknown[] = [];
    const results: unknown[] = [];
    for (const candidate of blocks) {
      if (typeof candidate !== "object" || candidate === null) continue;
      const block = candidate as { type?: unknown; text?: unknown; id?: unknown; name?: unknown; input?: unknown; tool_use_id?: unknown; content?: unknown };
      if (block.type === "text" && typeof block.text === "string") text.push(block.text);
      else if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") calls.push({ id: block.id, type: "function", function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } });
      else if (block.type === "tool_result" && typeof block.tool_use_id === "string") results.push({ role: "tool", tool_call_id: block.tool_use_id, content: responseContent(block.content) || JSON.stringify(block.content ?? "") });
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
  const converted: Record<string, unknown> = { model: asked.model, stream: true, messages, ...(typeof asked.max_tokens === "number" ? { max_tokens: asked.max_tokens } : {}) };
  if (Array.isArray(asked.tools)) converted.tools = asked.tools.map((value) => {
    if (typeof value !== "object" || value === null) throw new Error("invalid Anthropic tool declaration");
    const tool = value as { type?: unknown; name?: unknown; description?: unknown; input_schema?: unknown };
    if (tool.type !== undefined) throw new Error("Anthropic server tools are not supported by this model connection");
    if (typeof tool.name !== "string") throw new Error("Anthropic tool declaration has no name");
    return { type: "function", function: { name: tool.name, ...(typeof tool.description === "string" ? { description: tool.description } : {}), parameters: tool.input_schema ?? { type: "object", properties: {} } } };
  });
  const choice = asked.tool_choice;
  if (typeof choice === "object" && choice !== null && (choice as { type?: unknown }).type === "any") converted.tool_choice = "required";
  else if (typeof choice === "object" && choice !== null && (choice as { type?: unknown }).type === "auto") converted.tool_choice = "auto";
  else if (typeof choice === "object" && choice !== null && (choice as { type?: unknown }).type === "tool" && typeof (choice as { name?: unknown }).name === "string") converted.tool_choice = { type: "function", function: { name: (choice as { name: string }).name } };
  return converted;
};

/** Rebuild Anthropic's stream framing from a completed Chat Completions stream. */
export const chatToMessages = (body: string, asked: Record<string, unknown>): string => {
  const events = normalizeSseEvents(body);
  const chunks = events.flatMap((event) => event.kind === "data" ? [event.payload] : []);
  const first = chunks.find((chunk) => typeof chunk.id === "string");
  const id = typeof first?.id === "string" ? `msg_${first.id}` : `msg_${randomBytes(12).toString("hex")}`;
  const textByChoice = new Map<number, string>();
  // Chat's tool-call index is scoped to a choice and may begin at a non-zero
  // value.  It is an identity for assembling fragments, never the outbound
  // Anthropic content-block index.
  const calls = new Map<string, { choiceIndex: number; callIndex: number; id: string; name: string; arguments: string }>();
  let stop = "end_turn";
  for (const chunk of chunks) for (const choice of Array.isArray(chunk.choices) ? chunk.choices : []) {
    if (typeof choice !== "object" || choice === null) continue;
    const row = choice as { index?: unknown; delta?: unknown; finish_reason?: unknown };
    const choiceIndex = typeof row.index === "number" && Number.isInteger(row.index) && row.index >= 0 ? row.index : 0;
    if (row.finish_reason === "tool_calls") stop = "tool_use";
    if (typeof row.delta !== "object" || row.delta === null) continue;
    const delta = row.delta as { content?: unknown; tool_calls?: unknown };
    if (typeof delta.content === "string") textByChoice.set(choiceIndex, `${textByChoice.get(choiceIndex) ?? ""}${delta.content}`);
    if (Array.isArray(delta.tool_calls)) for (const candidate of delta.tool_calls) {
      if (typeof candidate !== "object" || candidate === null) continue;
      const call = candidate as { index?: unknown; id?: unknown; function?: { name?: unknown; arguments?: unknown } };
      const callIndex = typeof call.index === "number" && Number.isInteger(call.index) && call.index >= 0 ? call.index : 0;
      const key = `${choiceIndex}:${callIndex}`;
      const current = calls.get(key) ?? { choiceIndex, callIndex, id: typeof call.id === "string" ? call.id : `toolu_${randomBytes(8).toString("hex")}`, name: typeof call.function?.name === "string" ? call.function.name : "", arguments: "" };
      if (typeof call.id === "string") current.id = call.id;
      if (typeof call.function?.name === "string") current.name = call.function.name;
      if (typeof call.function?.arguments === "string") current.arguments += call.function.arguments;
      calls.set(key, current);
    }
  }
  const event = (name: string, value: Record<string, unknown>): string => `event: ${name}\ndata: ${JSON.stringify({ type: name, ...value })}\n\n`;
  const upstreamError = events.find((source) => source.kind === "data" && (source.event === "error" || (typeof source.payload.error === "object" && source.payload.error !== null)));
  const terminal = events.some((source) => source.kind === "terminal");
  if (upstreamError !== undefined || !terminal) return event("error", { error: { type: "api_error", message: upstreamError === undefined ? "the upstream stream ended before its terminal event" : "the upstream returned an error event" } });
  const usage = responseUsage(chunks);
  let output = event("message_start", { message: { id, type: "message", role: "assistant", model: asked.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: usage?.input_tokens ?? 0, output_tokens: 0 } } });
  let index = 0;
  for (const [, text] of [...textByChoice.entries()].filter(([, value]) => value.length > 0).sort(([left], [right]) => left - right)) { output += event("content_block_start", { index, content_block: { type: "text", text: "" } }); output += event("content_block_delta", { index, delta: { type: "text_delta", text } }); output += event("content_block_stop", { index }); index += 1; }
  for (const call of [...calls.values()].sort((left, right) => left.choiceIndex - right.choiceIndex || left.callIndex - right.callIndex)) { output += event("content_block_start", { index, content_block: { type: "tool_use", id: call.id, name: call.name, input: {} } }); output += event("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: call.arguments } }); output += event("content_block_stop", { index }); index += 1; }
  return output + event("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: usage?.output_tokens ?? 0 } }) + event("message_stop", {});
};

/** Rebuild a complete Responses SSE turn from the upstream's real chat chunks. */
export const chatToResponses = (body: string, asked: Record<string, unknown>): string => {
  const sourceEvents = normalizeSseEvents(body);
  const chunks = sourceEvents.flatMap((event) => event.kind === "data" ? [event.payload] : []);
  const first = chunks.find((chunk) => typeof chunk.id === "string");
  const id = typeof first?.id === "string" ? first.id : `resp_${randomBytes(12).toString("hex")}`;
  const created = typeof first?.created === "number" ? first.created : Math.floor(Date.now() / 1000);
  let sequence = 0;
  const event = (type: string, value: Record<string, unknown>): string => `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: ++sequence, ...value })}\n\n`;
  const base = { id, object: "response", created_at: created, background: false, error: null, model: asked.model, output: [] as unknown[] };
  const usage = responseUsage(chunks);
  const completedMetadata = usage === undefined ? {} : { usage };
  let output = event("response.created", { response: { ...base, status: "in_progress" } }) + event("response.in_progress", { response: { ...base, status: "in_progress" } });
  // Chat Completions promises a terminal [DONE].  An EOF after partial chunks,
  // or an upstream error event, is not a completed inference. Reporting it as
  // completed would make a client execute an incomplete tool turn.
  const upstreamError = sourceEvents.find((source) => source.kind === "data" && (source.event === "error" || (typeof source.payload.error === "object" && source.payload.error !== null)));
  const terminal = sourceEvents.some((source) => source.kind === "terminal");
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
    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    for (const choice of choices) {
      if (typeof choice !== "object" || choice === null) continue;
      const choiceIndex = typeof (choice as { index?: unknown }).index === "number" && Number.isInteger((choice as { index: number }).index) && (choice as { index: number }).index >= 0 ? (choice as { index: number }).index : 0;
      const delta = (choice as { delta?: unknown }).delta;
      if (typeof delta !== "object" || delta === null) continue;
      const row = delta as { content?: unknown; tool_calls?: unknown };
      if (typeof row.content === "string") textByChoice.set(choiceIndex, `${textByChoice.get(choiceIndex) ?? ""}${row.content}`);
      if (Array.isArray(row.tool_calls)) for (const call of row.tool_calls) if (typeof call === "object" && call !== null) {
        const value = call as { id?: unknown; index?: unknown; function?: { name?: unknown; arguments?: unknown } };
        const callIndex = typeof value.index === "number" && Number.isInteger(value.index) && value.index >= 0 ? value.index : 0;
        const key = `${choiceIndex}:${callIndex}`;
        const current = calls.get(key) ?? { choiceIndex, callIndex, name: "", arguments: "" };
        if (typeof value.id === "string") current.id = value.id;
        if (typeof value.function?.name === "string") current.name = value.function.name;
        if (typeof value.function?.arguments === "string") current.arguments += value.function.arguments;
        calls.set(key, current);
      }
    }
  }
  const completeCalls = [...calls.values()].filter((call) => call.id !== undefined).sort((left, right) => left.choiceIndex - right.choiceIndex || left.callIndex - right.callIndex);
  if (completeCalls.length > 0) {
    const declarations = responseToolDeclarations(asked);
    const completed: unknown[] = [];
    let outputIndex = 0;
    // A chat stream can carry text in one choice and a tool call in another.
    // Preserve both as distinct Responses output items; choosing only the tool
    // branch silently drops assistant text before a valid invocation.
    for (const [choiceIndex, text] of [...textByChoice.entries()].filter(([, value]) => value.length > 0).sort(([left], [right]) => left - right)) {
      const item = { id: `msg_${id}_${choiceIndex}`, type: "message", role: "assistant", status: "in_progress", content: [] as unknown[] };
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
      const callId = call.id as string;
      const declaration = declarations.find((tool) => tool.name === call.name);
      const returnedName = declaration?.localName ?? call.name;
      const item = { id: `fc_${callId}`, type: "function_call", call_id: callId, name: returnedName, ...(declaration?.namespace === undefined ? {} : { namespace: declaration.namespace }), status: "in_progress", arguments: "" };
      output += event("response.output_item.added", { output_index: outputIndex, item });
      output += event("response.function_call_arguments.delta", { output_index: outputIndex, item_id: item.id, call_id: callId, delta: call.arguments });
      const done = { ...item, name: returnedName, ...(declaration?.namespace === undefined ? {} : { namespace: declaration.namespace }), status: "completed", arguments: call.arguments };
      output += event("response.function_call_arguments.done", { output_index: outputIndex, item_id: item.id, call_id: callId, name: returnedName, ...(declaration?.namespace === undefined ? {} : { namespace: declaration.namespace }), arguments: call.arguments });
      output += event("response.output_item.done", { output_index: outputIndex, item: done });
      completed.push(done);
      outputIndex += 1;
    }
    output += event("response.completed", { response: { ...base, status: "completed", output: completed, tools: asked.tools, tool_choice: asked.tool_choice, ...completedMetadata } });
    return output;
  }
  const text = [...textByChoice.entries()].sort(([left], [right]) => left - right).map(([, value]) => value).join("");
  const item = { id: `msg_${id}`, type: "message", role: "assistant", status: "in_progress", content: [] as unknown[] };
  output += event("response.output_item.added", { output_index: 0, item });
  output += event("response.content_part.added", { output_index: 0, item_id: item.id, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
  output += event("response.output_text.delta", { output_index: 0, item_id: item.id, content_index: 0, delta: text });
  const done = { ...item, status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  output += event("response.output_text.done", { output_index: 0, item_id: item.id, content_index: 0, text });
  output += event("response.content_part.done", { output_index: 0, item_id: item.id, content_index: 0, part: done.content[0] });
  output += event("response.output_item.done", { output_index: 0, item: done });
  return output + event("response.completed", { response: { ...base, status: "completed", output: [done], tools: asked.tools, tool_choice: asked.tool_choice, ...completedMetadata } });
};
