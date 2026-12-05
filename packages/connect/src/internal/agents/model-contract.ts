import { StringDecoder } from "node:string_decoder";
import { isWireText, parseWireObject, type WireObject } from "./wire-value.js";

/**
 * The small internal contract that separates model wire formats from Connect's
 * grants, daemon and credential owners.  It is deliberately not exported: an
 * agent still speaks its native provider dialect at the loopback edge.
 */
export type ModelDialectV1 = "openai_chat" | "openai_responses" | "anthropic_messages" | "gemini_interactions";
export interface NormalizedModelRequestV1 {
  readonly schema: "NormalizedModelRequestV1";
  readonly dialect: ModelDialectV1;
  readonly model: string;
  readonly streaming: boolean;
  /** The exact agent object, retained only for the one outbound relay. */
  readonly wire: Readonly<Record<string, unknown>>;
}
export type NormalizedModelEventV1 =
  | { readonly schema: "NormalizedModelEventV1"; readonly kind: "data"; readonly event?: string; readonly payload: WireObject }
  | { readonly schema: "NormalizedModelEventV1"; readonly kind: "terminal"; readonly event?: string }
  | { readonly schema: "NormalizedModelEventV1"; readonly kind: "malformed"; readonly event?: string };

export type IncrementalModelEventV1 =
  | { readonly kind: "data"; readonly event?: string; readonly payload: WireObject; readonly raw: Buffer }
  | { readonly kind: "terminal"; readonly event?: string; readonly payload?: WireObject; readonly raw: Buffer }
  | { readonly kind: "malformed"; readonly event?: string; readonly raw: Buffer }
  | { readonly kind: "comment"; readonly raw: Buffer };

const terminalEvents = new Set(["response.completed", "message_stop"]);
const maximumPendingBytes = 1024 * 1024;

/** One incremental SSE framer shared by relay, conversion, refusal and usage. */
export const createIncrementalModelEventParser = (onEvent: (event: IncrementalModelEventV1) => void) => {
  let pending = "";
  let ended = false;
  const decoder = new StringDecoder("utf8");
  const checkPendingLimit = (): void => {
    if (Buffer.byteLength(pending, "utf8") > maximumPendingBytes) throw new Error("the SSE event was larger than this call accepts");
  };
  const emit = (block: string): void => {
    if (block.length === 0) return;
    if (Buffer.byteLength(block, "utf8") > maximumPendingBytes) throw new Error("the SSE event was larger than this call accepts");
    let event: string | undefined;
    const dataFields: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim() || undefined;
      else if (line.startsWith("data:")) dataFields.push(line.slice(5).replace(/^ /, ""));
    }
    const raw = Buffer.from(`${block}\n\n`, "utf8");
    const payload = dataFields.join("\n");
    if (payload.length === 0) { onEvent({ kind: "comment", raw }); return; }
    if (payload === "[DONE]") { onEvent({ kind: "terminal", event, raw }); return; }
    let record: WireObject | undefined;
    try { record = parseWireObject(JSON.parse(payload)); } catch { onEvent({ kind: "malformed", event, raw }); return; }
    if (record === undefined) { onEvent({ kind: "malformed", event, raw }); return; }
    const named = isWireText(record.type) && terminalEvents.has(record.type) ? record.type : event;
    if (terminalEvents.has(named ?? "")) {
      const terminal: IncrementalModelEventV1 = { kind: "terminal", payload: record, raw };
      onEvent(named === undefined ? terminal : { ...terminal, event: named });
      return;
    }
    const data: IncrementalModelEventV1 = { kind: "data", payload: record, raw };
    onEvent(named === undefined ? data : { ...data, event: named });
  };
  const drain = (): void => {
    for (;;) {
      const delimiter = /\r?\n\r?\n/.exec(pending);
      if (delimiter === null || delimiter.index === undefined) return;
      const block = pending.slice(0, delimiter.index).replace(/\r\n/g, "\n");
      pending = pending.slice(delimiter.index + delimiter[0].length);
      emit(block);
    }
  };
  return {
    push: (bytes: Buffer): void => { if (!ended) { pending += decoder.write(bytes); drain(); checkPendingLimit(); } },
    finish: (): void => { if (!ended) { ended = true; pending += decoder.end(); if (pending.length > 0) emit(pending.replace(/\r\n/g, "\n")); pending = ""; } },
    pending: (): boolean => pending.length > 0,
  };
};

/** OpenAI's own endpoints, which no other dialect has, named as a person reads them. They go as asked, and only to an OpenAI style key connection. */
export const openAiOnlyPaths: Readonly<Record<string, string>> = {
  "/v1/images/generations": "image generation",
  "/v1/images/edits": "image edits",
  "/v1/embeddings": "embeddings",
  "/v1/audio/speech": "speech",
  "/v1/audio/transcriptions": "transcription",
  "/v1/realtime": "realtime",
  "/v1/realtime/client_secrets": "realtime client secrets",
};

/** A Realtime client secret names its model inside the session it opens, not at the top. */
const sessionModel = (path: string): boolean => path === "/v1/realtime/client_secrets";

/** The request with the model the upstream knows, where its API names the model. */
export const withUpstreamModel = (path: string, asked: Record<string, unknown>, model: string): Record<string, unknown> =>
  sessionModel(path) ? { ...asked, session: { ...(asked.session as Record<string, unknown>), model } } : { ...asked, model };

/** Google's Interactions API, which no other dialect has. It goes as asked, and only to a Gemini API key connection at Google's Gemini address. */
export const geminiOnlyPaths: Readonly<Record<string, string>> = { "/v1beta/interactions": "interactions" };

/** A provider's own endpoint, named as a person reads it, whose bytes go and come back as they are. */
export const ownEndpoint = (path: string): string | undefined => openAiOnlyPaths[path] ?? geminiOnlyPaths[path];

const dialectFor = (path: string): ModelDialectV1 | undefined =>
  path === "/v1/chat/completions" || path === "/v1/completions" || openAiOnlyPaths[path] !== undefined ? "openai_chat"
    : path === "/v1/responses" || path === "/v1/responses/compact" ? "openai_responses"
      : path === "/v1/messages" || path === "/v1/messages/count_tokens" ? "anthropic_messages"
        : geminiOnlyPaths[path] !== undefined ? "gemini_interactions" : undefined;

/** Name a model call once before it touches a connection or an upstream. */
export const normalizeModelRequest = (path: string, wire: unknown): NormalizedModelRequestV1 | undefined => {
  const dialect = dialectFor(path);
  if (!dialect || typeof wire !== "object" || wire === null || Array.isArray(wire)) return undefined;
  const asked = wire as Record<string, unknown>;
  const session = asked.session;
  const model = !sessionModel(path) ? asked.model : typeof session === "object" && session !== null && !Array.isArray(session) ? (session as Record<string, unknown>).model : undefined;
  if (typeof model !== "string" || model.length === 0 || model.length > 256) return undefined;
  return { schema: "NormalizedModelRequestV1", dialect, model, streaming: asked.stream === true, wire: asked };
};

/**
 * Parse one complete SSE answer into transport-neutral events.  `data:` with
 * or without a space, comments/heartbeats, multi-line data fields and terminal
 * markers all become explicit rather than leaking framing assumptions into an
 * adapter.  Raw payloads never persist: this parser lives in the relay only.
 */
export const normalizeSseEvents = (body: string): readonly NormalizedModelEventV1[] => {
  const events: NormalizedModelEventV1[] = [];
  const parser = createIncrementalModelEventParser((event) => {
    if (event.kind === "comment") return;
    if (event.kind === "malformed") {
      const malformed = { schema: "NormalizedModelEventV1" as const, kind: "malformed" as const };
      events.push(event.event === undefined ? malformed : { ...malformed, event: event.event });
      return;
    }
    if (event.kind === "data") {
      const data = { schema: "NormalizedModelEventV1" as const, kind: "data" as const, payload: event.payload };
      events.push(event.event === undefined ? data : { ...data, event: event.event });
      return;
    }
    const terminal = { schema: "NormalizedModelEventV1" as const, kind: "terminal" as const };
    events.push(event.event === undefined ? terminal : { ...terminal, event: event.event });
  });
  parser.push(Buffer.from(body, "utf8"));
  parser.finish();
  return events;
};
