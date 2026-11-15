import { randomBytes } from "node:crypto";
import type { IncrementalModelEventV1 } from "./model-contract.js";
import type { ModelStreamRewriter } from "./opencode-responses-compat.js";
import { isWireArray, isWireNumber, isWireObject, isWireText, parseWireObject, type WireObject, type WireValue } from "./wire-value.js";

const contentText = (value: WireValue | undefined): string | undefined => {
  if (isWireText(value)) return value;
  if (!isWireArray(value)) return undefined;
  const text: string[] = [];
  for (const part of value) {
    if (!isWireObject(part) || part.type !== "text" || !isWireText(part.text)) return undefined;
    text.push(part.text);
  }
  return text.join("");
};

/** Converts the supported OpenAI chat subset into Gemini's native request body. */
export const chatToGemini = (asked: WireObject): WireObject | undefined => {
  if (!isWireArray(asked.messages) || asked.tools !== undefined || asked.tool_choice !== undefined) return undefined;
  const contents: WireObject[] = [];
  const system: string[] = [];
  for (const entry of asked.messages) {
    if (!isWireObject(entry) || !isWireText(entry.role)) return undefined;
    const text = contentText(entry.content);
    if (text === undefined) return undefined;
    if (entry.role === "system" || entry.role === "developer") { system.push(text); continue; }
    if (entry.role !== "user" && entry.role !== "assistant") return undefined;
    contents.push({ role: entry.role === "assistant" ? "model" : "user", parts: [{ text }] });
  }
  if (contents.length === 0) return undefined;
  const request: WireObject = { contents };
  if (system.length > 0) request.systemInstruction = { parts: [{ text: system.join("\n") }] };
  const generationConfig: WireObject = {};
  if (isWireNumber(asked.temperature)) generationConfig.temperature = asked.temperature;
  if (isWireNumber(asked.top_p)) generationConfig.topP = asked.top_p;
  if (isWireNumber(asked.max_tokens)) generationConfig.maxOutputTokens = asked.max_tokens;
  if (Object.keys(generationConfig).length > 0) request.generationConfig = generationConfig;
  return request;
};

const responseText = (response: WireObject): string | undefined => {
  if (!isWireArray(response.candidates) || response.candidates.length === 0) return undefined;
  const candidate = response.candidates[0];
  if (!isWireObject(candidate) || !isWireObject(candidate.content) || !isWireArray(candidate.content.parts)) return undefined;
  const text: string[] = [];
  for (const part of candidate.content.parts) {
    if (!isWireObject(part) || !isWireText(part.text)) return undefined;
    text.push(part.text);
  }
  return text.join("");
};

const finishReason = (response: WireObject): string => {
  const candidate = isWireArray(response.candidates) && isWireObject(response.candidates[0]) ? response.candidates[0] : undefined;
  return candidate?.finishReason === "MAX_TOKENS" ? "length" : candidate?.finishReason === "STOP" || candidate?.finishReason === undefined ? "stop" : "content_filter";
};

const usage = (response: WireObject): WireObject | undefined => {
  if (!isWireObject(response.usageMetadata)) return undefined;
  const prompt = response.usageMetadata.promptTokenCount;
  const completion = response.usageMetadata.candidatesTokenCount;
  const total = response.usageMetadata.totalTokenCount;
  if (!isWireNumber(prompt) || !isWireNumber(completion) || !isWireNumber(total)) return undefined;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total };
};

/** Converts a complete Gemini generateContent response into a Chat Completion. */
export const geminiToChatCompletion = (body: string, model: string): WireObject | undefined => {
  try {
    const response = parseWireObject(JSON.parse(body));
    if (response === undefined) return undefined;
    const text = responseText(response);
    if (text === undefined) return undefined;
    const answer: WireObject = {
      id: `gemini-${randomBytes(12).toString("hex")}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1_000),
      model,
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: finishReason(response) }],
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
  const delta: WireObject = { role: "assistant", content: isWireText(message.content) ? message.content : null, ...(toolCalls === undefined ? {} : { tool_calls: toolCalls }) };
  const first: WireObject = { id: completion.id, object: "chat.completion.chunk", created: completion.created, model: completion.model, choices: [{ index: 0, delta, finish_reason: null }] };
  const final: WireObject = { id: completion.id, object: "chat.completion.chunk", created: completion.created, model: completion.model, choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason }] };
  const usageChunk = withUsage && isWireObject(completion.usage) ? `data: ${JSON.stringify({ id: completion.id, object: "chat.completion.chunk", created: completion.created, model: completion.model, choices: [], usage: completion.usage })}\n\n` : "";
  return `data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(final)}\n\n${usageChunk}data: [DONE]\n\n`;
};

/**
 * Rewrites Gemini streamGenerateContent events to an OpenAI Chat Completion
 * stream. With `withUsage`, the last usage Gemini reported follows the finish
 * as its own chunk, as OpenAI sends it under `stream_options.include_usage`.
 */
export const createGeminiToChatStreamRewriter = (model: string, withUsage = false): ModelStreamRewriter => {
  let finished = false;
  let succeeded = false;
  let emittedRole = false;
  let reported: WireObject | undefined;
  const id = `gemini-${randomBytes(12).toString("hex")}`;
  const record = (value: WireObject): Buffer => Buffer.from(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1_000), model, ...value })}\n\n`, "utf8");
  const chunk = (choice: WireObject): Buffer => record({ choices: [choice] });
  const process = (event: IncrementalModelEventV1): Buffer => {
    if (finished || event.kind !== "data") return Buffer.alloc(0);
    reported = usage(event.payload) ?? reported;
    const text = responseText(event.payload);
    const parts: Buffer[] = [];
    if (text !== undefined && text.length > 0) {
      const delta: WireObject = { content: text };
      if (!emittedRole) { delta.role = "assistant"; emittedRole = true; }
      parts.push(chunk({ index: 0, delta, finish_reason: null }));
    }
    const candidate = isWireArray(event.payload.candidates) && isWireObject(event.payload.candidates[0]) ? event.payload.candidates[0] : undefined;
    if (candidate?.finishReason !== undefined) {
      const reason = finishReason(event.payload);
      finished = true;
      succeeded = reason !== "content_filter";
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
