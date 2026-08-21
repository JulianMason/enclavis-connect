import { randomBytes } from "node:crypto";

/** Whether this approved provider needs the explicit Responses-to-chat seam. */
export const needsOpenCodeResponsesChat = (provider: string, path: string): boolean =>
  provider === "opencode" && path === "/v1/responses";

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

/** Convert the bounded C1 Responses conversation into OpenAI chat-completions. */
export const responsesToChat = (asked: Record<string, unknown>): Record<string, unknown> => {
  const messages: unknown[] = [];
  if (typeof asked.instructions === "string" && asked.instructions.length > 0) messages.push({ role: "system", content: asked.instructions });
  const input = typeof asked.input === "string" ? [{ type: "message", role: "user", content: [{ text: asked.input }] }] : Array.isArray(asked.input) ? asked.input : [];
  for (const item of input) {
    if (typeof item !== "object" || item === null) continue;
    const row = item as { type?: unknown; role?: unknown; content?: unknown; call_id?: unknown; name?: unknown; arguments?: unknown; output?: unknown };
    if (row.type === "message") {
      const content = responseContent(row.content);
      if (content.length > 0) messages.push({ role: row.role === "assistant" ? "assistant" : row.role === "developer" ? "system" : "user", content });
    } else if (row.type === "function_call" && typeof row.call_id === "string" && typeof row.name === "string") {
      const namespace = typeof (row as { namespace?: unknown }).namespace === "string" ? (row as { namespace: string }).namespace : undefined;
      messages.push({ role: "assistant", content: null, tool_calls: [{ id: row.call_id, type: "function", function: { name: namespace === undefined ? row.name : `${namespace}__${row.name}`, arguments: typeof row.arguments === "string" ? row.arguments : "" } }] });
    } else if (row.type === "function_call_output" && typeof row.call_id === "string") {
      messages.push({ role: "tool", tool_call_id: row.call_id, content: typeof row.output === "string" ? row.output : JSON.stringify(row.output ?? "") });
    }
  }
  const converted: Record<string, unknown> = { model: asked.model, stream: true, messages };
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

/** Rebuild a complete Responses SSE turn from the upstream's real chat chunks. */
export const chatToResponses = (body: string, asked: Record<string, unknown>): string => {
  const chunks = body.split("\n").filter((line) => line.startsWith("data: ")).flatMap((line) => { try { return [JSON.parse(line.slice(6)) as Record<string, unknown>]; } catch { return []; } });
  const first = chunks.find((chunk) => typeof chunk.id === "string");
  const id = typeof first?.id === "string" ? first.id : `resp_${randomBytes(12).toString("hex")}`;
  const created = typeof first?.created === "number" ? first.created : Math.floor(Date.now() / 1000);
  let sequence = 0;
  const event = (type: string, value: Record<string, unknown>): string => `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: ++sequence, ...value })}\n\n`;
  const base = { id, object: "response", created_at: created, background: false, error: null, model: asked.model, output: [] as unknown[] };
  const usage = responseUsage(chunks);
  const completedMetadata = usage === undefined ? {} : { usage };
  let output = event("response.created", { response: { ...base, status: "in_progress" } }) + event("response.in_progress", { response: { ...base, status: "in_progress" } });
  let text = "";
  // Chat completions may stream several function calls in one delta.  Their
  // argument fragments belong to the call's index, not to the whole turn.
  // Keeping that identity is what prevents two valid `{}` arguments becoming
  // the invalid combined string `{}{}` before Codex sees them again.
  const calls = new Map<number, { id?: string; name: string; arguments: string }>();
  for (const chunk of chunks) {
    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    for (const choice of choices) {
      if (typeof choice !== "object" || choice === null) continue;
      const delta = (choice as { delta?: unknown }).delta;
      if (typeof delta !== "object" || delta === null) continue;
      const row = delta as { content?: unknown; tool_calls?: unknown };
      if (typeof row.content === "string") text += row.content;
      if (Array.isArray(row.tool_calls)) for (const call of row.tool_calls) if (typeof call === "object" && call !== null) {
        const value = call as { id?: unknown; index?: unknown; function?: { name?: unknown; arguments?: unknown } };
        const index = typeof value.index === "number" && Number.isInteger(value.index) && value.index >= 0 ? value.index : 0;
        const current = calls.get(index) ?? { name: "", arguments: "" };
        if (typeof value.id === "string") current.id = value.id;
        if (typeof value.function?.name === "string") current.name = value.function.name;
        if (typeof value.function?.arguments === "string") current.arguments += value.function.arguments;
        calls.set(index, current);
      }
    }
  }
  const completeCalls = [...calls.entries()].filter(([, call]) => call.id !== undefined).sort(([left], [right]) => left - right);
  if (completeCalls.length > 0) {
    const declarations = responseToolDeclarations(asked);
    const completed: unknown[] = [];
    for (const [index, call] of completeCalls) {
      const callId = call.id as string;
      const declaration = declarations.find((tool) => tool.name === call.name);
      const returnedName = declaration?.localName ?? call.name;
      const item = { id: `fc_${callId}`, type: "function_call", call_id: callId, name: returnedName, ...(declaration?.namespace === undefined ? {} : { namespace: declaration.namespace }), status: "in_progress", arguments: "" };
      output += event("response.output_item.added", { output_index: index, item });
      output += event("response.function_call_arguments.delta", { output_index: index, item_id: item.id, call_id: callId, delta: call.arguments });
      const done = { ...item, name: returnedName, ...(declaration?.namespace === undefined ? {} : { namespace: declaration.namespace }), status: "completed", arguments: call.arguments };
      output += event("response.function_call_arguments.done", { output_index: index, item_id: item.id, call_id: callId, name: returnedName, ...(declaration?.namespace === undefined ? {} : { namespace: declaration.namespace }), arguments: call.arguments });
      output += event("response.output_item.done", { output_index: index, item: done });
      completed.push(done);
    }
    output += event("response.completed", { response: { ...base, status: "completed", output: completed, tools: asked.tools, tool_choice: asked.tool_choice, ...completedMetadata } });
    return output;
  }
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
