import { randomBytes } from "node:crypto";
import { GeminiDialectRefusal } from "./gemini-native.js";
import { normalizeSseEvents, type IncrementalModelEventV1 } from "./model-contract.js";
import { chatCitations, eventRewriter, rewriteWhole, type ChatCitation, type ModelStreamRewriter, type RewriterState } from "./opencode-responses-compat.js";
import { isWireArray, isWireNumber, isWireObject, isWireText, parseWireObject, type WireObject, type WireValue } from "./wire-value.js";

// A native Gemini call to a model no Gemini connection serves. Connect asks it as Chat Completions,
// which every other connection takes, and answers in Gemini's own shape.

function refuse(what: string): never { throw new GeminiDialectRefusal(what); }

/** Gemini writes schema types in capitals (OBJECT, STRING); JSON Schema writes them in lower case. */
const lowerTypes = (value: WireValue): WireValue => isWireArray(value) ? value.map(lowerTypes)
  : isWireObject(value) ? Object.fromEntries(Object.entries(value).flatMap(([key, inner]) => inner === undefined ? [] : [[key, key === "type" && isWireText(inner) ? inner.toLowerCase() : lowerTypes(inner)]]))
  : value;

const partText = (parts: WireValue | undefined): string => (isWireArray(parts) ? parts : []).map((part) => isWireObject(part) && isWireText(part.text) && part.thought !== true ? part.text : "").join("");

/** One Gemini content part as a Chat content part, or a refusal that names it. */
const chatPart = (part: WireObject): WireObject => {
  if (isWireText(part.text)) return { type: "text", text: part.text };
  const inline = isWireObject(part.inlineData) ? part.inlineData : undefined;
  if (inline !== undefined && isWireText(inline.mimeType) && isWireText(inline.data)) return inline.mimeType.startsWith("image/") ? { type: "image_url", image_url: { url: `data:${inline.mimeType};base64,${inline.data}` } } : refuse(`a file of type ${inline.mimeType.slice(0, 80)}`);
  const file = isWireObject(part.fileData) ? part.fileData : undefined;
  if (file !== undefined && isWireText(file.fileUri) && /^https:\/\//i.test(file.fileUri) && (!isWireText(file.mimeType) || file.mimeType.startsWith("image/"))) return { type: "image_url", image_url: { url: file.fileUri } };
  return refuse(file !== undefined ? "a file that is not an image at a public https address" : `a part of type ${Object.keys(part).filter((key) => key !== "thoughtSignature").join(", ").slice(0, 80) || "empty"}`);
};

/** A Gemini generateContent request, asked as a streamed Chat Completion. */
export const geminiToChatRequest = (asked: WireObject): WireObject => {
  const messages: WireObject[] = [];
  const system = isWireObject(asked.systemInstruction) ? partText(asked.systemInstruction.parts) : isWireText(asked.systemInstruction) ? asked.systemInstruction : "";
  if (system.length > 0) messages.push({ role: "system", content: system });
  if (asked.cachedContent !== undefined) refuse("a cached content reference, which only Gemini holds");
  // Gemini may leave a call's id out and match its answer by name, so each call gets one here.
  let open: Array<{ readonly id: string; readonly name: string }> = [];
  (isWireArray(asked.contents) ? asked.contents : []).forEach((turn, turnIndex) => {
    if (!isWireObject(turn)) return;
    const parts = (isWireArray(turn.parts) ? turn.parts : []).filter(isWireObject).filter((part) => part.thought !== true);
    if (turn.role === "model") {
      const calls = parts.flatMap((part, partIndex) => {
        const call = isWireObject(part.functionCall) ? part.functionCall : undefined;
        return call === undefined || !isWireText(call.name) ? [] : [{ id: isWireText(call.id) ? call.id : `call_${turnIndex}_${partIndex}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) } }];
      });
      const text = parts.filter((part) => part.functionCall === undefined).map((part) => isWireText(part.text) ? part.text : chatPart(part).text ?? refuse("an image in the model's own turn")).join("");
      open = calls.map((call) => ({ id: call.id, name: call.function.name }));
      // The model's own thought parts go back as Chat reasoning, which some providers (Kimi) require on tool turns.
      const thought = (isWireArray(turn.parts) ? turn.parts : []).map((part) => isWireObject(part) && part.thought === true && isWireText(part.text) ? part.text : "").join("");
      messages.push({ role: "assistant", content: text.length === 0 && calls.length > 0 ? null : text, ...(calls.length > 0 ? { tool_calls: calls } : {}), ...(thought.length > 0 ? { reasoning_content: thought } : {}) });
      return;
    }
    const content: WireObject[] = [];
    for (const part of parts) {
      const answer = isWireObject(part.functionResponse) ? part.functionResponse : undefined;
      if (answer === undefined) { content.push(chatPart(part)); continue; }
      const index = open.findIndex((call) => isWireText(answer.id) ? call.id === answer.id : call.name === answer.name);
      if (index < 0) refuse(`an answer to the tool ${String(answer.name).slice(0, 80)} that no earlier call asked for`);
      messages.push({ role: "tool", tool_call_id: open[index]!.id, content: JSON.stringify(answer.response ?? {}) });
      open.splice(index, 1);
    }
    if (content.length > 0) messages.push({ role: "user", content: content.every((part) => part.type === "text") ? content.map((part) => part.text).join("") : content });
  });
  const chat: WireObject = { model: asked.model, stream: true, stream_options: { include_usage: true }, messages };
  // Google Search is Chat's web search, which each upstream carries or refuses. Chat has no field for its time range or result kinds.
  const search = (value: WireValue | undefined): [] => {
    if (isWireObject(value) && Object.keys(value).length > 0) refuse("a Google Search limited to a time range or a kind of result");
    chat.web_search_options = {};
    return [];
  };
  const tools = (isWireArray(asked.tools) ? asked.tools : []).filter(isWireObject).flatMap((tool) => Object.entries(tool).flatMap(([kind, value]) => kind === "googleSearch" || kind === "google_search" ? search(value)
    : kind !== "functionDeclarations" ? refuse(`the Gemini tool ${kind.slice(0, 80)}, which only Gemini runs`)
    : (isWireArray(value) ? value : []).filter(isWireObject).map((declared) => ({ type: "function", function: { name: isWireText(declared.name) ? declared.name : refuse("a tool with no name"), ...(isWireText(declared.description) ? { description: declared.description } : {}), parameters: declared.parametersJsonSchema ?? (declared.parameters === undefined ? { type: "object", properties: {} } : lowerTypes(declared.parameters)) } }))));
  if (tools.length > 0) chat.tools = tools;
  const calling = isWireObject(asked.toolConfig) && isWireObject(asked.toolConfig.functionCallingConfig) ? asked.toolConfig.functionCallingConfig : undefined;
  const only = isWireArray(calling?.allowedFunctionNames) && calling.allowedFunctionNames.length === 1 && isWireText(calling.allowedFunctionNames[0]) ? calling.allowedFunctionNames[0] : undefined;
  if (calling?.mode === "NONE") chat.tool_choice = "none";
  else if (calling?.mode === "ANY") chat.tool_choice = only === undefined ? "required" : { type: "function", function: { name: only } };
  const config = isWireObject(asked.generationConfig) ? asked.generationConfig : {};
  if (isWireNumber(config.candidateCount) && config.candidateCount > 1) refuse("more than one candidate answer");
  if (isWireNumber(config.temperature)) chat.temperature = config.temperature;
  if (isWireNumber(config.topP)) chat.top_p = config.topP;
  if (isWireNumber(config.maxOutputTokens)) chat.max_tokens = config.maxOutputTokens;
  if (isWireNumber(config.presencePenalty)) chat.presence_penalty = config.presencePenalty;
  if (isWireNumber(config.frequencyPenalty)) chat.frequency_penalty = config.frequencyPenalty;
  if (isWireNumber(config.seed)) chat.seed = config.seed;
  if (isWireArray(config.stopSequences) && config.stopSequences.length > 0) chat.stop = config.stopSequences;
  const schema = config.responseJsonSchema ?? (config.responseSchema === undefined ? undefined : lowerTypes(config.responseSchema));
  if (config.responseMimeType === "application/json") chat.response_format = schema === undefined ? { type: "json_object" } : { type: "json_schema", json_schema: { name: "answer", schema } };
  // Safety settings tune how Gemini works, not what the answer is, so they stay out; the dialect registry carries thinking.
  return chat;
};

/** Chat url citations as Gemini grounding: one chunk per site, one support per cited span, its offsets in bytes as Gemini counts them. */
const grounding = (notes: readonly ChatCitation[], said: string): WireObject => {
  const sites: string[] = [];
  const groundingChunks: WireObject[] = [];
  const groundingSupports = notes.map((note) => {
    let at = sites.indexOf(note.url);
    if (at < 0) { at = sites.push(note.url) - 1; groundingChunks.push({ web: { uri: note.url, title: note.title } }); }
    return { segment: { startIndex: Buffer.byteLength(said.slice(0, note.start)), endIndex: Buffer.byteLength(said.slice(0, note.end)), text: said.slice(note.start, note.end) }, groundingChunkIndices: [at] };
  });
  return { groundingChunks, groundingSupports };
};

const finishReasons: Readonly<Record<string, string>> = { stop: "STOP", tool_calls: "STOP", function_call: "STOP", length: "MAX_TOKENS", content_filter: "SAFETY" };

/**
 * Turns Chat chunk events into Gemini streamGenerateContent chunks as they
 * arrive. Gemini sends a function call's arguments as one object, so each
 * call waits for its last fragment and goes in the final chunk.
 */
export const createChatToGeminiStreamRewriter = (model: string): ModelStreamRewriter => {
  const state: RewriterState = { finished: false, succeeded: false };
  const calls = new Map<number, { id?: string; name: string; arguments: string }>();
  let id: string | undefined;
  let finish = "stop";
  let usage: WireObject | undefined;
  let said = "";
  const cited: ChatCitation[] = [];
  const chunk = (value: WireObject): string => `data: ${JSON.stringify({ ...value, modelVersion: model, responseId: id ??= randomBytes(12).toString("hex") })}\r\n\r\n`;
  const fail = (): string => { state.finished = true; return `data: ${JSON.stringify({ error: { code: 502, message: "The model did not answer.", status: "UNAVAILABLE" } })}\r\n\r\n`; };
  const complete = (): string => {
    const parts: WireObject[] = [];
    for (const call of [...calls.entries()].sort(([left], [right]) => left - right).map(([, held]) => held)) {
      let args: WireObject | undefined;
      try { args = parseWireObject(JSON.parse(call.arguments.length === 0 ? "{}" : call.arguments)); } catch { return fail(); }
      if (args === undefined || call.name.length === 0) return fail();
      parts.push({ functionCall: { ...(call.id === undefined ? {} : { id: call.id }), name: call.name, args } });
    }
    const count = (value: WireValue | undefined): number => isWireNumber(value) ? value : 0;
    const reasoned = isWireObject(usage?.completion_tokens_details) ? count(usage.completion_tokens_details.reasoning_tokens) : 0;
    const cached = isWireObject(usage?.prompt_tokens_details) ? count(usage.prompt_tokens_details.cached_tokens) : 0;
    state.finished = true;
    state.succeeded = true;
    return chunk({
      candidates: [{ content: { role: "model", parts: parts.length === 0 ? [{ text: "" }] : parts }, finishReason: finishReasons[finish] ?? "OTHER", index: 0, ...(cited.length === 0 ? {} : { groundingMetadata: grounding(cited, said) }) }],
      ...(usage === undefined ? {} : { usageMetadata: { promptTokenCount: count(usage.prompt_tokens), candidatesTokenCount: Math.max(0, count(usage.completion_tokens) - reasoned), totalTokenCount: count(usage.total_tokens), ...(reasoned > 0 ? { thoughtsTokenCount: reasoned } : {}), ...(cached > 0 ? { cachedContentTokenCount: cached } : {}) } }),
    });
  };
  const process = (source: IncrementalModelEventV1): string => {
    if (state.finished || source.kind === "comment") return "";
    if (source.kind === "malformed" || source.kind === "data" && (source.event === "error" || source.payload.error !== undefined)) return fail();
    if (source.kind === "terminal") return complete();
    if (isWireText(source.payload.id)) id ??= source.payload.id;
    if (isWireObject(source.payload.usage)) usage = source.payload.usage;
    const parts: WireObject[] = [];
    for (const choice of isWireArray(source.payload.choices) ? source.payload.choices : []) {
      if (!isWireObject(choice)) continue;
      if (isWireText(choice.finish_reason)) finish = choice.finish_reason;
      const delta = isWireObject(choice.delta) ? choice.delta : {};
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (isWireText(reasoning) && reasoning.length > 0) parts.push({ text: reasoning, thought: true });
      if (isWireText(delta.content) && delta.content.length > 0) { parts.push({ text: delta.content }); said += delta.content; }
      cited.push(...chatCitations(delta.annotations));
      for (const call of isWireArray(delta.tool_calls) ? delta.tool_calls : []) {
        if (!isWireObject(call)) continue;
        const index = isWireNumber(call.index) ? call.index : 0;
        const held = calls.get(index) ?? { name: "", arguments: "" };
        const fn = isWireObject(call.function) ? call.function : {};
        if (isWireText(call.id)) held.id = call.id;
        if (isWireText(fn.name)) held.name = fn.name;
        if (isWireText(fn.arguments)) held.arguments += fn.arguments;
        calls.set(index, held);
      }
    }
    return parts.length === 0 ? "" : chunk({ candidates: [{ content: { role: "model", parts }, index: 0 }] });
  };
  return eventRewriter(state, process, fail);
};

/** A whole Chat Completions stream as one Gemini GenerateContentResponse, or undefined when it did not end well. */
export const chatSseToGemini = (body: string, model: string): WireObject | undefined => {
  const rewriter = createChatToGeminiStreamRewriter(model);
  const chunks = normalizeSseEvents(rewriteWhole(rewriter, body)).flatMap((event) => event.kind === "data" ? [event.payload] : []);
  const last = chunks.at(-1);
  if (!rewriter.succeeded() || last === undefined) return undefined;
  // The chunks' parts join into one list, a run of text of one kind into one part.
  const parts: WireObject[] = [];
  for (const sent of chunks) {
    const candidate = isWireArray(sent.candidates) && isWireObject(sent.candidates[0]) ? sent.candidates[0] : {};
    for (const part of isWireObject(candidate.content) && isWireArray(candidate.content.parts) ? candidate.content.parts : []) {
      if (!isWireObject(part) || part.text === "") continue;
      const before = parts.at(-1);
      if (before !== undefined && isWireText(before.text) && isWireText(part.text) && before.thought === part.thought) parts[parts.length - 1] = { ...before, text: before.text + part.text };
      else parts.push(part);
    }
  }
  const final = isWireArray(last.candidates) && isWireObject(last.candidates[0]) ? last.candidates[0] : {};
  // The grounding's segments sit in the answer's text part, which the whole answer joins into one.
  const answered = parts.findIndex((part) => isWireText(part.text) && part.thought !== true);
  const grounded = isWireObject(final.groundingMetadata) && isWireArray(final.groundingMetadata.groundingSupports) ? { groundingMetadata: { ...final.groundingMetadata,
    groundingSupports: final.groundingMetadata.groundingSupports.map((support) => isWireObject(support) && isWireObject(support.segment) ? { ...support, segment: { ...support.segment, partIndex: Math.max(answered, 0) } } : support) } } : {};
  return {
    candidates: [{ content: { role: "model", parts: parts.length === 0 ? [{ text: "" }] : parts }, finishReason: final.finishReason ?? "OTHER", index: 0, ...grounded }],
    ...(last.usageMetadata === undefined ? {} : { usageMetadata: last.usageMetadata }),
    modelVersion: model,
    responseId: last.responseId ?? randomBytes(12).toString("hex"),
  };
};
