import { randomBytes } from "node:crypto";
import type { IncrementalModelEventV1 } from "./model-contract.js";
import { chatCitation, type ModelStreamRewriter } from "./opencode-responses-compat.js";
import { chatImage, isWireArray, isWireNumber, isWireObject, isWireText, parseWireObject, type WireObject, type WireValue } from "./wire-value.js";

/** A part of the request Gemini cannot take as it was asked. The message names it for the owner to read. */
export class GeminiDialectRefusal extends Error {}
function refuse(what: string): never { throw new GeminiDialectRefusal(what); }

const contentText = (value: WireValue | undefined, where: string): string => {
  if (value === null || value === undefined) return "";
  if (isWireText(value)) return value;
  if (!isWireArray(value)) return refuse(`${where} in a shape Connect cannot read`);
  const text: string[] = [];
  for (const part of value) {
    if (isWireObject(part) && (part.type === "text" || part.type === "input_text" || part.type === "output_text") && isWireText(part.text)) text.push(part.text);
    else refuse(`${where} that carries ${isWireObject(part) && isWireText(part.type) && part.type.includes("image") ? "an image" : "something other than text"}`);
  }
  return text.join("");
};

/** Text and image parts in the order they came; the text joined into one part when there is no image. */
const contentParts = (value: WireValue | undefined, where: string): WireObject[] => {
  if (!isWireArray(value) || !value.some((part) => isWireObject(part) && part.type === "image_url")) {
    const text = contentText(value, where);
    return text.length === 0 ? [] : [{ text }];
  }
  return value.flatMap((part): WireObject[] => {
    const image = isWireObject(part) ? chatImage(part) : undefined;
    if (image === undefined) { const text = contentText([part], where); return text.length === 0 ? [] : [{ text }]; }
    if (!("url" in image)) return [{ inlineData: { mimeType: image.mediaType, data: image.data } }];
    return /^https:\/\//i.test(image.url) ? [{ fileData: { fileUri: image.url } }] : refuse(`${where} with an image at an address Gemini cannot fetch. Gemini takes an image sent inline or at a public https address`);
  });
};

const toolArguments = (value: WireValue | undefined): WireObject | undefined => {
  if (!isWireText(value)) return undefined;
  try { return parseWireObject(JSON.parse(value.length === 0 ? "{}" : value)); } catch { return undefined; }
};

/** Gemini's rule for a function name. */
const geminiName = /^[A-Za-z_][A-Za-z0-9_.:-]{0,63}$/;
/** A function name Gemini takes, checked wherever one is forwarded: a tool, a past call or the tool asked for. */
const geminiFunctionName = (name: string): string => geminiName.test(name) ? name : refuse(`the tool name ${name.slice(0, 80)}, as Gemini takes only names up to 64 letters, digits, underscores, dots, colons or hyphens`);

// Gemini signs its own reasoning onto the function calls it makes and asks for the signature back
// with the call. Chat has no field for it, so Connect gives every call its own id and keeps the
// signature under that id for the connection and generation that answered. Gemini's own call ids
// repeat across conversations, so they never key it.
// ponytail: in memory for the last 2048 calls; a call from before a restart goes back unsigned.
const signatures = new Map<string, { readonly scope: string; readonly signature: string }>();
const rememberSignature = (callId: string, scope: string, signature: string): void => {
  signatures.set(callId, { scope, signature });
  if (signatures.size > 2048) signatures.delete(signatures.keys().next().value!);
};
const signatureFor = (callId: string, scope: string): string | undefined => {
  const held = signatures.get(callId);
  return held?.scope === scope ? held.signature : undefined;
};

/** The owner's cause when Gemini refuses a past tool call that went back without the signature Connect no longer has. */
export const geminiLostSignature = (label: string, status: number, body: string): string | undefined => {
  if (status !== 400) return undefined;
  try {
    const error = parseWireObject(JSON.parse(body))?.error;
    if (!isWireObject(error) || !isWireText(error.message) || !/thought.?signature/i.test(error.message)) return undefined;
  } catch { return undefined; }
  return `The Gemini connection ${label} refused this conversation because an earlier tool call lost the signature Gemini put on it. Connect keeps those signatures only while it runs. Start a new conversation.`;
};

const toolConfig = (choice: WireValue | undefined): WireObject | undefined => {
  if (choice === undefined || choice === "auto") return undefined;
  if (choice === "none") return { functionCallingConfig: { mode: "NONE" } };
  if (choice === "required") return { functionCallingConfig: { mode: "ANY" } };
  if (isWireObject(choice) && choice.type === "function" && isWireObject(choice.function) && isWireText(choice.function.name)) return { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [geminiFunctionName(choice.function.name)] } };
  return refuse("the tool choice the harness asked for");
};

/**
 * Converts an OpenAI chat request into Gemini's native request body, tools
 * included. Throws GeminiDialectRefusal for a part Gemini cannot take as asked.
 * `scope` names the connection and generation, so a past call carries only a
 * signature that same connection gave it.
 */
export const chatToGemini = (asked: WireObject, scope: string): WireObject => {
  if (!isWireArray(asked.messages)) refuse("a request without messages");
  const contents: WireObject[] = [];
  const system: string[] = [];
  const callNames = new Map<string, string>();
  const append = (role: "user" | "model", part: WireObject): void => {
    const last = contents.at(-1);
    if (last?.role === role && isWireArray(last.parts)) last.parts = [...last.parts, part];
    else contents.push({ role, parts: [part] });
  };
  for (const entry of asked.messages) {
    if (!isWireObject(entry) || !isWireText(entry.role)) refuse("a message without a role");
    if (entry.role === "system" || entry.role === "developer") { system.push(contentText(entry.content, "a system message")); continue; }
    if (entry.role === "tool") {
      const name = isWireText(entry.tool_call_id) ? callNames.get(entry.tool_call_id) : undefined;
      if (name === undefined) refuse("a tool result whose call is not in the conversation");
      append("user", { functionResponse: { name, response: { result: contentText(entry.content, "a tool result") } } });
      continue;
    }
    if (entry.role !== "user" && entry.role !== "assistant") refuse(`a message from the role ${entry.role.slice(0, 40)}`);
    for (const part of contentParts(entry.content, "a message")) append(entry.role === "assistant" ? "model" : "user", part);
    if (entry.role !== "assistant" || entry.tool_calls === undefined) continue;
    if (!isWireArray(entry.tool_calls)) refuse("tool calls in a shape Connect cannot read");
    for (const call of entry.tool_calls) {
      if (!isWireObject(call) || !isWireText(call.id) || !isWireObject(call.function) || !isWireText(call.function.name)) refuse("a tool call without an id or a name");
      const args = toolArguments(call.function.arguments) ?? refuse(`the arguments of the tool call ${call.function.name.slice(0, 64)}, which are not a JSON object`);
      callNames.set(call.id, call.function.name);
      const signature = signatureFor(call.id, scope);
      append("model", { functionCall: { name: geminiFunctionName(call.function.name), args }, ...(signature === undefined ? {} : { thoughtSignature: signature }) });
    }
  }
  if (contents.length === 0) refuse("a request with no user or model message");
  const request: WireObject = { contents };
  if (system.length > 0) request.systemInstruction = { parts: [{ text: system.join("\n") }] };
  if (asked.tools !== undefined) {
    if (!isWireArray(asked.tools)) refuse("tools in a shape Connect cannot read");
    const declarations: WireObject[] = [];
    for (const tool of asked.tools) {
      if (!isWireObject(tool) || tool.type !== "function" || !isWireObject(tool.function) || !isWireText(tool.function.name)) refuse(`a tool of the kind ${isWireObject(tool) && isWireText(tool.type) ? tool.type.slice(0, 40) : "unknown"}`);
      declarations.push({ name: geminiFunctionName(tool.function.name), ...(isWireText(tool.function.description) ? { description: tool.function.description } : {}), parametersJsonSchema: isWireObject(tool.function.parameters) ? tool.function.parameters : { type: "object", properties: {} } });
    }
    if (declarations.length > 0) request.tools = [{ functionDeclarations: declarations }];
  }
  const config = toolConfig(asked.tool_choice);
  if (config !== undefined && request.tools !== undefined) request.toolConfig = config;
  const generationConfig: WireObject = {};
  if (isWireNumber(asked.temperature)) generationConfig.temperature = asked.temperature;
  if (isWireNumber(asked.top_p)) generationConfig.topP = asked.top_p;
  if (isWireNumber(asked.max_completion_tokens)) generationConfig.maxOutputTokens = asked.max_completion_tokens;
  else if (isWireNumber(asked.max_tokens)) generationConfig.maxOutputTokens = asked.max_tokens;
  if (isWireText(asked.stop)) generationConfig.stopSequences = [asked.stop];
  else if (isWireArray(asked.stop) && asked.stop.every(isWireText)) generationConfig.stopSequences = asked.stop;
  if (isWireNumber(asked.top_k)) generationConfig.topK = asked.top_k;
  if (isWireNumber(asked.seed)) generationConfig.seed = asked.seed;
  if (isWireNumber(asked.presence_penalty)) generationConfig.presencePenalty = asked.presence_penalty;
  if (isWireNumber(asked.frequency_penalty)) generationConfig.frequencyPenalty = asked.frequency_penalty;
  const format = asked.response_format;
  if (isWireObject(format) && format.type === "json_object") generationConfig.responseMimeType = "application/json";
  else if (isWireObject(format) && format.type === "json_schema" && isWireObject(format.json_schema)) {
    generationConfig.responseMimeType = "application/json";
    if (isWireObject(format.json_schema.schema)) generationConfig.responseJsonSchema = format.json_schema.schema;
  } else if (format !== undefined && format !== null && !(isWireObject(format) && format.type === "text")) refuse("the answer format the harness asked for");
  // Fields that change what the answer is and that Gemini has no field for. A field that only
  // tunes the call (user, store, metadata, service_tier and the like) is left out; the dialect registry carries reasoning_effort.
  if (asked.n !== undefined && asked.n !== null && asked.n !== 1) refuse("a request for more than one answer");
  if (asked.logprobs === true || isWireNumber(asked.top_logprobs) && asked.top_logprobs > 0) refuse("a request for token log probabilities");
  if (isWireObject(asked.logit_bias) && Object.keys(asked.logit_bias).length > 0) refuse("a logit bias");
  if (isWireObject(asked.audio) || isWireArray(asked.modalities) && asked.modalities.some((kind) => kind !== "text")) refuse("a request for an answer that is not text");
  if (isWireArray(asked.functions) && asked.functions.length > 0) refuse("tools in the old functions field");
  // Chat's web search is Gemini's Google Search grounding, which Gemini runs and answers in text. Its tool takes no place, sites or context size.
  if (isWireObject(asked.web_search_options) && Object.keys(asked.web_search_options).length > 0) refuse("a web search with a place, sites or a context size");
  if (isWireObject(asked.web_search_options)) request.tools = [...(isWireArray(request.tools) ? request.tools : []), { googleSearch: {} }];
  if (Object.keys(generationConfig).length > 0) request.generationConfig = generationConfig;
  return request;
};

/** The answer in the first candidate: its text that is not a thought, and its function calls as Chat tool calls. Undefined for a part that is neither. */
const answerParts = (response: WireObject, scope: string): { readonly text: string; readonly toolCalls: readonly WireObject[] } | undefined => {
  if (!isWireArray(response.candidates) || response.candidates.length === 0) return undefined;
  const candidate = response.candidates[0];
  if (!isWireObject(candidate)) return undefined;
  const parts = isWireObject(candidate.content) && isWireArray(candidate.content.parts) ? candidate.content.parts : [];
  const text: string[] = [];
  const toolCalls: WireObject[] = [];
  for (const part of parts) {
    if (!isWireObject(part)) return undefined;
    if (isWireObject(part.functionCall) && isWireText(part.functionCall.name)) {
      const id = `call_${randomBytes(12).toString("hex")}`;
      if (isWireText(part.thoughtSignature)) rememberSignature(id, scope, part.thoughtSignature);
      toolCalls.push({ id, type: "function", function: { name: part.functionCall.name, arguments: JSON.stringify(isWireObject(part.functionCall.args) ? part.functionCall.args : {}) } });
    } else if (isWireText(part.text)) { if (part.thought !== true) text.push(part.text); }
    else if (part.thought !== true) return undefined;
  }
  return { text: text.join(""), toolCalls };
};

/**
 * The first candidate's grounding as Chat url citations. Each supported segment is found by its text in the answer,
 * which also holds for a stream, and cites the web sources its chunk indices name.
 */
const groundingCitations = (response: WireObject, said: string): WireObject[] => {
  const candidate = isWireArray(response.candidates) && isWireObject(response.candidates[0]) ? response.candidates[0] : undefined;
  const grounding = isWireObject(candidate?.groundingMetadata) ? candidate.groundingMetadata : undefined;
  const chunks = isWireArray(grounding?.groundingChunks) ? grounding.groundingChunks : [];
  return (isWireArray(grounding?.groundingSupports) ? grounding.groundingSupports : []).flatMap((support) => {
    const segment = isWireObject(support) && isWireObject(support.segment) && isWireText(support.segment.text) ? support.segment.text : "";
    const start = segment.length > 0 ? said.indexOf(segment) : -1;
    if (!isWireObject(support) || start < 0) return [];
    return (isWireArray(support.groundingChunkIndices) ? support.groundingChunkIndices : []).flatMap((at) => {
      const chunk = isWireNumber(at) ? chunks[at] : undefined;
      const web = isWireObject(chunk) && isWireObject(chunk.web) ? chunk.web : undefined;
      return isWireText(web?.uri) ? [chatCitation(web.uri, isWireText(web.title) ? web.title : "", start, start + segment.length)] : [];
    });
  });
};

const finishReason = (response: WireObject, calledTools: boolean): string => {
  const candidate = isWireArray(response.candidates) && isWireObject(response.candidates[0]) ? response.candidates[0] : undefined;
  if (candidate?.finishReason === "MAX_TOKENS") return "length";
  if (candidate?.finishReason === "STOP" || candidate?.finishReason === undefined) return calledTools ? "tool_calls" : "stop";
  return "content_filter";
};

const usage = (response: WireObject): WireObject | undefined => {
  if (!isWireObject(response.usageMetadata)) return undefined;
  const prompt = response.usageMetadata.promptTokenCount;
  const completion = response.usageMetadata.candidatesTokenCount;
  const total = response.usageMetadata.totalTokenCount;
  if (!isWireNumber(prompt) || !isWireNumber(completion) || !isWireNumber(total)) return undefined;
  // Gemini counts its thinking apart from the answer; Chat counts it inside completion_tokens.
  const thought = response.usageMetadata.thoughtsTokenCount;
  if (isWireNumber(thought) && thought > 0) return { prompt_tokens: prompt, completion_tokens: completion + thought, total_tokens: total, completion_tokens_details: { reasoning_tokens: thought } };
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total };
};

/**
 * Converts a complete Gemini generateContent response into a Chat Completion.
 * With `oneCall`, as a harness asks with parallel_tool_calls false, only the
 * first function call goes back: Gemini has no request field for it.
 */
export const geminiToChatCompletion = (body: string, model: string, scope: string, oneCall = false): WireObject | undefined => {
  try {
    const response = parseWireObject(JSON.parse(body));
    if (response === undefined) return undefined;
    const answered = answerParts(response, scope);
    if (answered === undefined) return undefined;
    const parts = oneCall ? { ...answered, toolCalls: answered.toolCalls.slice(0, 1) } : answered;
    const message: WireObject = { role: "assistant", content: parts.text.length === 0 && parts.toolCalls.length > 0 ? null : parts.text };
    if (parts.toolCalls.length > 0) message.tool_calls = [...parts.toolCalls];
    const cited = groundingCitations(response, parts.text);
    if (cited.length > 0) message.annotations = cited;
    const answer: WireObject = {
      id: `gemini-${randomBytes(12).toString("hex")}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1_000),
      model,
      choices: [{ index: 0, message, finish_reason: finishReason(response, parts.toolCalls.length > 0) }],
    };
    const measured = usage(response);
    if (measured !== undefined) answer.usage = measured;
    return answer;
  } catch { return undefined; }
};

/**
 * A complete Chat Completion expressed as the standard OpenAI SSE terminal
 * sequence. With `withUsage`, the provider's usage follows as its own last
 * chunk, as OpenAI sends it under `stream_options.include_usage`.
 */
export const chatCompletionToSse = (completion: WireObject, withUsage = false): string | undefined => {
  if (!isWireText(completion.id) || !isWireText(completion.model) || !isWireArray(completion.choices) || !isWireObject(completion.choices[0])) return undefined;
  const choice = completion.choices[0];
  const message = isWireObject(choice.message) ? choice.message : undefined;
  const toolCalls = isWireArray(message?.tool_calls) ? message.tool_calls.map((call, index) => isWireObject(call) ? { index, ...call } : call) : undefined;
  if (message === undefined || (!isWireText(message.content) && toolCalls === undefined) || !isWireText(choice.finish_reason)) return undefined;
  const delta: WireObject = { role: "assistant", content: isWireText(message.content) ? message.content : null, ...(toolCalls === undefined ? {} : { tool_calls: toolCalls }), ...(isWireArray(message.annotations) ? { annotations: message.annotations } : {}) };
  const first: WireObject = { id: completion.id, object: "chat.completion.chunk", created: completion.created, model: completion.model, choices: [{ index: 0, delta, finish_reason: null }] };
  const final: WireObject = { id: completion.id, object: "chat.completion.chunk", created: completion.created, model: completion.model, choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason }] };
  const usageChunk = withUsage && isWireObject(completion.usage) ? `data: ${JSON.stringify({ id: completion.id, object: "chat.completion.chunk", created: completion.created, model: completion.model, choices: [], usage: completion.usage })}\n\n` : "";
  return `data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(final)}\n\n${usageChunk}data: [DONE]\n\n`;
};

/**
 * Rewrites Gemini streamGenerateContent events to an OpenAI Chat Completion
 * stream. With `withUsage`, the last usage Gemini reported follows the finish
 * as its own chunk, as OpenAI sends it under `stream_options.include_usage`.
 * With `oneCall`, only the first function call of the answer goes back.
 */
export const createGeminiToChatStreamRewriter = (model: string, scope: string, withUsage = false, oneCall = false): ModelStreamRewriter => {
  let finished = false;
  let succeeded = false;
  let emittedRole = false;
  let reported: WireObject | undefined;
  let toolCount = 0;
  // The answer so far, where grounding segments are found, and the citations found, which go out with the finish.
  let said = "";
  const cited = new Map<string, WireObject>();
  const id = `gemini-${randomBytes(12).toString("hex")}`;
  const record = (value: WireObject): Buffer => Buffer.from(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1_000), model, ...value })}\n\n`, "utf8");
  const chunk = (choice: WireObject): Buffer => record({ choices: [choice] });
  const process = (event: IncrementalModelEventV1): Buffer => {
    if (finished || event.kind !== "data") return Buffer.alloc(0);
    reported = usage(event.payload) ?? reported;
    if (!isWireArray(event.payload.candidates)) return Buffer.alloc(0);
    const answer = answerParts(event.payload, scope);
    // A part Connect cannot turn into Chat ends the stream as failed rather than dropping it.
    if (answer === undefined) { finished = true; return Buffer.alloc(0); }
    const parts: Buffer[] = [];
    const withRole = (delta: WireObject): WireObject => { if (!emittedRole) { emittedRole = true; return { role: "assistant", ...delta }; } return delta; };
    if (answer.text.length > 0) parts.push(chunk({ index: 0, delta: withRole({ content: answer.text }), finish_reason: null }));
    said += answer.text;
    for (const note of groundingCitations(event.payload, said)) cited.set(JSON.stringify(note), note);
    for (const call of oneCall && toolCount > 0 ? [] : oneCall ? answer.toolCalls.slice(0, 1) : answer.toolCalls) parts.push(chunk({ index: 0, delta: withRole({ tool_calls: [{ index: toolCount++, ...call }] }), finish_reason: null }));
    const candidate = isWireObject(event.payload.candidates[0]) ? event.payload.candidates[0] : undefined;
    if (candidate?.finishReason !== undefined) {
      const reason = finishReason(event.payload, toolCount > 0);
      finished = true;
      succeeded = reason !== "content_filter";
      if (cited.size > 0) parts.push(chunk({ index: 0, delta: withRole({ annotations: [...cited.values()] }), finish_reason: null }));
      parts.push(chunk({ index: 0, delta: {}, finish_reason: reason }));
      if (withUsage && reported !== undefined) parts.push(record({ choices: [], usage: reported }));
      parts.push(Buffer.from("data: [DONE]\n\n", "utf8"));
    }
    return Buffer.concat(parts);
  };
  return {
    push: () => Buffer.alloc(0),
    pushEvent: process,
    finish: () => Buffer.alloc(0),
    done: () => finished,
    succeeded: () => succeeded,
  };
};

/** Converts Gemini's countTokens response into the caller's count-only dialect. */
export const geminiTokenCount = (body: string): number | undefined => {
  try {
    const response = parseWireObject(JSON.parse(body));
    return response !== undefined && isWireNumber(response.totalTokens) && Number.isSafeInteger(response.totalTokens) && response.totalTokens >= 0 ? response.totalTokens : undefined;
  } catch { return undefined; }
};

/** A native Gemini API call, as Gemini CLI and the Google SDKs write it. */
export interface GeminiNativeCallV1 { readonly model: string; readonly method: "generateContent" | "streamGenerateContent" | "countTokens" }
export const geminiNativeCall = (path: string): GeminiNativeCallV1 | undefined => {
  const match = /^\/v1beta\/models\/([^/:]{1,256}):(generateContent|streamGenerateContent|countTokens)$/.exec(path);
  if (match === null) return undefined;
  try { return { model: decodeURIComponent(match[1]!), method: match[2] as GeminiNativeCallV1["method"] }; } catch { return undefined; }
};

/** The native call as it goes to the Gemini upstream, without the fields Connect added to route it. */
export const geminiNativeUpstream = (call: GeminiNativeCallV1, upstreamModelId: string, asked: WireObject): { readonly path: string; readonly search: string; readonly body: string } => {
  const { model: _model, stream: _stream, ...body } = asked;
  return { path: `/models/${encodeURIComponent(upstreamModelId)}:${call.method}`, search: call.method === "streamGenerateContent" ? "?alt=sse" : "", body: JSON.stringify(body) };
};
