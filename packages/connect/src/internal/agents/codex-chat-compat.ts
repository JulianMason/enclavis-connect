import { randomBytes } from "node:crypto";
import { createIncrementalModelEventParser, type IncrementalModelEventV1 } from "./model-contract.js";
import { chatCitation, DialectRefusal, responseContent, type ModelConversionFailure, type ModelConversionState, type ModelStreamRewriter } from "./opencode-responses-compat.js";
import { isWireArray, isWireBoolean, isWireNumber, isWireObject, isWireText, parseWireObject, type WireInput, type WireObject, type WireValue } from "./wire-value.js";

/** Convert OpenCode's standard Chat Completions request to Codex Responses. */
export const chatRequestToResponses = (asked: WireObject): WireObject => {
  const instructions: string[] = [];
  const input: WireValue[] = [];
  const textParts = (value: WireValue | undefined, output: boolean): WireValue[] => {
    if (isWireText(value)) return [{ type: output ? "output_text" : "input_text", text: value }];
    if (!isWireArray(value)) return [];
    return value.flatMap((part): WireValue[] => {
      const image = !output && isWireObject(part) && part.type === "image_url" && isWireObject(part.image_url) ? part.image_url : undefined;
      if (image !== undefined && isWireText(image.url)) return [{ type: "input_image", image_url: image.url, detail: isWireText(image.detail) ? image.detail : "auto" }];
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
    // Chat defaults to non-strict. Responses can otherwise require optional fields
    // such as project_status's wait filters, making an unfiltered {} impossible.
    const tool: WireObject = { type: "function", name: fn.name, parameters: fn.parameters ?? { type: "object", properties: {} }, strict: isWireBoolean(fn.strict) ? fn.strict : false };
    if (isWireText(fn.description)) tool.description = fn.description;
    return [tool];
  });
  // Chat's web search is the hosted web_search tool, which Codex runs as CLIProxyAPI maps Claude's to it.
  const search = asked.web_search_options;
  if (isWireObject(search)) {
    if (search.blocked_domains !== undefined) throw new DialectRefusal("a web search that leaves out chosen sites");
    const place = isWireObject(search.user_location) && isWireObject(search.user_location.approximate) ? search.user_location.approximate : undefined;
    converted.tools = [...(isWireArray(converted.tools) ? converted.tools : []), {
      type: "web_search",
      ...(search.allowed_domains === undefined ? {} : { filters: { allowed_domains: search.allowed_domains } }),
      ...(place === undefined ? {} : { user_location: { ...place, type: "approximate" } }),
      ...(isWireText(search.search_context_size) ? { search_context_size: search.search_context_size } : {}),
    }];
  }
  if (isWireNumber(asked.max_tokens)) converted.max_output_tokens = asked.max_tokens;
  if (isWireText(asked.reasoning_effort)) converted.reasoning = { effort: asked.reasoning_effort };
  if (asked.tool_choice === "auto" || asked.tool_choice === "none" || asked.tool_choice === "required") converted.tool_choice = asked.tool_choice;
  const toolChoice = asked.tool_choice;
  if (isWireObject(toolChoice) && toolChoice.type === "function" && isWireObject(toolChoice.function) && isWireText(toolChoice.function.name)) converted.tool_choice = { type: "function", name: toolChoice.function.name };
  if (isWireBoolean(asked.parallel_tool_calls)) converted.parallel_tool_calls = asked.parallel_tool_calls;
  const format = asked.response_format;
  if (isWireObject(format) && format.type === "json_schema" && isWireObject(format.json_schema) && isWireObject(format.json_schema.schema)) converted.text = { format: { type: "json_schema", name: isWireText(format.json_schema.name) ? format.json_schema.name : "answer", schema: format.json_schema.schema, ...(isWireBoolean(format.json_schema.strict) ? { strict: format.json_schema.strict } : {}) } };
  else if (isWireObject(format) && format.type === "json_object") converted.text = { format: { type: "json_object" } };
  // The Codex subscription refuses these two, so its request seam takes them out again.
  if (isWireNumber(asked.temperature)) converted.temperature = asked.temperature;
  if (isWireNumber(asked.top_p)) converted.top_p = asked.top_p;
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

/**
 * True when a Responses stream holds a whole terminal record. A record's event
 * line arrives before its data, and that data carries the provider's usage. So
 * a terminal named only by its event line counts once its record has closed;
 * ending the read on the line alone loses the usage.
 */
export const hasResponsesTerminal = (body: string): boolean => {
  const text = body.replace(/\r\n/g, "\n");
  const events = responseEvents(text);
  if (events.some((event) => event.terminal && event.payload !== undefined)) return true;
  if (!events.some((event) => event.terminal)) return false;
  const closed = text.lastIndexOf("\n\n");
  return closed >= 0 && responseEvents(text.slice(0, closed)).some((event) => event.terminal);
};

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

/** A Responses message's url citations as Chat's, its text placed at `start` in the Chat answer. */
const itemCitations = (item: WireObject, start: number): WireObject[] => {
  let at = start;
  return (isWireArray(item.content) ? item.content : []).flatMap((part) => {
    if (!isWireObject(part)) return [];
    const offset = at;
    at += isWireText(part.text) ? part.text.length : 0;
    return (isWireArray(part.annotations) ? part.annotations : []).flatMap((note) => isWireObject(note) && note.type === "url_citation" && isWireText(note.url) && isWireNumber(note.start_index) && isWireNumber(note.end_index)
      ? [chatCitation(note.url, isWireText(note.title) ? note.title : "", note.start_index + offset, note.end_index + offset)] : []);
  });
};
const responseCompletionUsage = (value: WireValue | undefined): WireObject | undefined => {
  if (!isWireObject(value)) return undefined;
  const input = value.input_tokens;
  const output = value.output_tokens;
  const total = value.total_tokens;
  if (![input, output, total].every((count) => isWireNumber(count) && Number.isSafeInteger(count) && count >= 0)) return undefined;
  // Chat's detail objects are optional, so a figure the provider did not send stays absent.
  const cached = isWireObject(value.input_tokens_details) ? value.input_tokens_details.cached_tokens : undefined;
  const reasoning = isWireObject(value.output_tokens_details) ? value.output_tokens_details.reasoning_tokens : undefined;
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: total,
    ...(isWireNumber(cached) ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    ...(isWireNumber(reasoning) ? { completion_tokens_details: { reasoning_tokens: reasoning } } : {}),
  };
};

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

/** The failure one stream event states, in any dialect's error shape. */
export const responseFailureOf = (payload: WireObject | undefined): ModelConversionFailure | undefined => payload === undefined ? undefined
  : responseFailure([{ name: "error", payload, terminal: false }]);

interface CollectedResponse {
  readonly id: string;
  readonly model: string;
  readonly created: number;
  readonly text: string;
  readonly calls: readonly { readonly id?: string; readonly name?: string; readonly arguments: string }[];
  readonly usage?: WireObject;
  readonly finishReason: string;
  readonly cited: readonly WireObject[];
  readonly failure?: WireObject;
}

/**
 * Read one whole Codex Responses stream as the single assistant answer Chat
 * carries. Responses output indexes name items in the upstream response, so
 * the text joins in that order into choice zero and each tool call takes its
 * own index inside that choice. A failed, unfinished or broken stream comes
 * back as the Chat error to send and leaves the state failed.
 */
const collectResponse = (body: string, asked: WireObject, state?: ModelConversionState): CollectedResponse => {
  const events = responseEvents(body);
  const providerFailure = responseFailure(events);
  const failed = providerFailure !== undefined;
  // A terminal named only by its event line, with no record after it, lost its payload and usage on the way.
  const terminal = hasResponsesTerminal(body);
  if (state !== undefined) { state.done = terminal; state.succeeded = false; state.failed = failed || !terminal; state.failure = providerFailure; }
  const responseFromEvent = (event: ResponseEvent | undefined): WireObject | undefined => event === undefined || !isWireObject(event.payload?.response) ? undefined : event.payload.response;
  const completed = [...events].reverse().map(responseFromEvent).find((value): value is WireObject => value !== undefined);
  const created = events.find((event) => isWireObject(event.payload?.response));
  const response = completed ?? responseFromEvent(created);
  const id = isWireText(response?.id) ? response.id : `chatcmpl_${randomBytes(12).toString("hex")}`;
  const model = isWireText(response?.model) ? response.model : isWireText(asked.model) ? asked.model : "unknown";
  const createdAt = isWireNumber(response?.created_at) ? response.created_at : Math.floor(Date.now() / 1000);
  const text = new Map<number, string>();
  const messages = new Map<number, WireObject>();
  const calls = new Map<number, { id?: string; name?: string; arguments: string }>();
  let usage: WireObject | undefined;
  let incomplete: WireValue | undefined;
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
      if (item.type === "message") messages.set(index, item);
      if (item.type === "function_call") {
        const call = calls.get(index) ?? { arguments: "" };
        if (isWireText(item.call_id)) call.id = item.call_id;
        if (isWireText(item.name)) call.name = item.name;
        if (isWireText(item.arguments) && call.arguments.length === 0) call.arguments = item.arguments;
        calls.set(index, call);
      }
    }
    if ((event.name === "response.completed" || event.name === "response.incomplete") && isWireObject(value.response)) {
      usage = responseCompletionUsage(value.response.usage);
      incomplete = isWireObject(value.response.incomplete_details) ? value.response.incomplete_details.reason : undefined;
    }
  }
  const ordered = <Value>(entries: Map<number, Value>): Value[] => [...entries.entries()].sort(([left], [right]) => left - right).map(([, value]) => value);
  let at = 0;
  const cited = [...text.entries()].sort(([left], [right]) => left - right).flatMap(([index, said]) => {
    const item = messages.get(index);
    const notes = item === undefined ? [] : itemCitations(item, at);
    at += said.length;
    return notes;
  });
  const answer = { id, model, created: createdAt, text: ordered(text).join(""), cited, calls: ordered(calls), finishReason: incomplete === "max_output_tokens" ? "length" : incomplete === "content_filter" ? "content_filter" : calls.size > 0 ? "tool_calls" : "stop", ...(usage === undefined ? {} : { usage }) };
  if (answer.calls.some((call) => !isWireText(call.id) || !isWireText(call.name))) {
    if (state !== undefined) state.failed = true;
    return { ...answer, failure: { message: "the model returned an incomplete tool call", type: "upstream_invalid" } };
  }
  if (failed || !terminal) return { ...answer, failure: providerFailure === undefined ? { message: "the model stream ended early", type: "upstream_invalid" } : { message: providerFailure.message, type: providerFailure.type, ...(providerFailure.code === undefined ? {} : { code: providerFailure.code }), ...(providerFailure.retryAfterMs === undefined ? {} : { retry_after_ms: providerFailure.retryAfterMs }) } };
  if (state !== undefined) { state.succeeded = true; state.failed = false; state.failure = undefined; }
  return answer;
};

/**
 * Convert Codex Responses SSE into the Chat stream OpenCode consumes. Usage
 * follows the finish as its own chunk with no choices, as OpenAI sends it
 * under `stream_options.include_usage`, and only when `withUsage` is set.
 */
export const responsesToChatCompletions = (body: string, asked: WireObject, state?: ModelConversionState, withUsage = true): string => {
  const answer = collectResponse(body, asked, state);
  const event = (value: WireObject): string => `data: ${JSON.stringify(value)}\n\n`;
  if (answer.failure !== undefined) return event({ error: answer.failure });
  const chunk = (value: WireObject): string => event({ id: answer.id, object: "chat.completion.chunk", created: answer.created, model: answer.model, ...value });
  let output = answer.text.length > 0 ? chunk({ choices: [{ index: 0, delta: { role: "assistant", content: answer.text, ...(answer.cited.length === 0 ? {} : { annotations: answer.cited }) }, finish_reason: null }] }) : "";
  answer.calls.forEach((call, index) => { output += chunk({ choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index, id: call.id ?? null, type: "function", function: { name: call.name ?? null, arguments: call.arguments } }] }, finish_reason: null }] }); });
  output += chunk({ choices: [{ index: 0, delta: {}, finish_reason: answer.finishReason }] });
  if (withUsage && answer.usage !== undefined) output += chunk({ choices: [], usage: answer.usage });
  return output + "data: [DONE]\n\n";
};

/** Convert Codex Responses SSE into the one Chat completion a call without `stream` expects. */
export const responsesToChatCompletion = (body: string, asked: WireObject, state?: ModelConversionState): WireObject => {
  const answer = collectResponse(body, asked, state);
  if (answer.failure !== undefined) return { error: answer.failure };
  const message: WireObject = { role: "assistant", content: answer.text.length === 0 && answer.calls.length > 0 ? null : answer.text };
  if (answer.cited.length > 0) message.annotations = [...answer.cited];
  if (answer.calls.length > 0) message.tool_calls = answer.calls.map((call) => ({ id: call.id ?? null, type: "function", function: { name: call.name ?? null, arguments: call.arguments } }));
  return { id: answer.id, object: "chat.completion", created: answer.created, model: answer.model, choices: [{ index: 0, message, finish_reason: answer.finishReason }], ...(answer.usage === undefined ? {} : { usage: answer.usage }) };
};

/**
 * Rewrites one Codex Responses stream into the Chat SSE OpenCode consumes.
 *
 * Only one SSE record is retained at a time. Text and function arguments are
 * emitted as their upstream deltas arrive; the terminal Responses event is
 * converted into the Chat finish chunk and `[DONE]`, with usage in its own
 * chunk only under `withUsage`. An oversized or malformed
 * record fails closed with one Chat error rather than leaking Responses bytes.
 */
export const createResponsesToChatCompletionsStreamRewriter = (asked: WireObject, withUsage = true): ModelStreamRewriter => {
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
  // Where each message's text begins in the Chat answer, which joins every message's text, so its citations land on their span.
  const textAt = new Map<number, number>();
  let said = 0;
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
  // A call goes out once it has its id and name; its arguments wait for them.
  // Only the first delta carries the id and name, as Chat clients concatenate them.
  const sendCall = (call: StreamCall, delta: string): Buffer => {
    if (call.id === undefined || call.name === undefined) return Buffer.alloc(0);
    const toolCall: WireObject = call.emitted
      ? { index: call.chatIndex, function: { arguments: delta } }
      : { index: call.chatIndex, id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } };
    call.emitted = true;
    return Buffer.from(chunk({ index: 0, delta: { role: "assistant", tool_calls: [toolCall] }, finish_reason: null }), "utf8");
  };
  const callsAreComplete = (): boolean => [...calls.values()].every((call) => call.id !== undefined && call.name !== undefined);
  const finish = (reason: WireValue): Buffer => {
    if (finished) return Buffer.alloc(0);
    finished = true;
    finishReason = reason;
    const final = chunk({ index: 0, delta: {}, finish_reason: finishReason });
    const usageChunk = withUsage && usage !== undefined ? event({ id: responseId, object: "chat.completion.chunk", created, model: responseModel, choices: [], usage }) : "";
    return Buffer.from(final + usageChunk + "data: [DONE]\n\n", "utf8");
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
      if (!textAt.has(index)) textAt.set(index, said);
      said += payload.delta.length;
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
      return sendCall(call, payload.delta);
    }
    if (name === "response.function_call_arguments.done" && isWireText(payload.arguments)) {
      const call = callFor(index);
      callMetadata(call, payload);
      const known = call.arguments.length > 0;
      if (!known) call.arguments = payload.arguments;
      return !call.emitted ? sendCall(call, "") : known ? Buffer.alloc(0) : sendCall(call, payload.arguments);
    }
    if (name === "response.output_item.done" && isWireObject(payload.item)) {
      const item = payload.item;
      if (item.type === "message") {
        const text = textStarted.has(index) ? "" : responseItemText(item);
        if (text.length > 0) { textStarted.add(index); textAt.set(index, said); said += text.length; }
        const cited = itemCitations(item, textAt.get(index) ?? said);
        const delta: WireObject = { ...(text.length > 0 ? { role: "assistant", content: text } : {}), ...(cited.length > 0 ? { annotations: cited } : {}) };
        if (Object.keys(delta).length > 0) return Buffer.from(chunk({ index: 0, delta, finish_reason: null }), "utf8");
      }
      if (item.type === "function_call") {
        const call = callFor(index);
        callMetadata(call, payload);
        if (isWireText(item.arguments) && call.arguments.length === 0) call.arguments = item.arguments;
        if (!call.emitted && call.arguments.length > 0) return sendCall(call, "");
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
