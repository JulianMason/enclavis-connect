/**
 * The small internal contract that separates model wire formats from Connect's
 * grants, daemon and credential owners.  It is deliberately not exported: an
 * agent still speaks its native provider dialect at the loopback edge.
 */
export type ModelDialectV1 = "openai_chat" | "openai_responses" | "anthropic_messages";
export interface NormalizedModelRequestV1 {
  readonly schema: "NormalizedModelRequestV1";
  readonly dialect: ModelDialectV1;
  readonly model: string;
  readonly streaming: boolean;
  /** The exact agent object, retained only for the one outbound relay. */
  readonly wire: Readonly<Record<string, unknown>>;
}
export type NormalizedModelEventV1 =
  | { readonly schema: "NormalizedModelEventV1"; readonly kind: "data"; readonly event?: string; readonly payload: Readonly<Record<string, unknown>> }
  | { readonly schema: "NormalizedModelEventV1"; readonly kind: "terminal"; readonly event?: string }
  | { readonly schema: "NormalizedModelEventV1"; readonly kind: "malformed"; readonly event?: string };

const dialectFor = (path: string): ModelDialectV1 | undefined =>
  path === "/v1/chat/completions" ? "openai_chat"
    : path === "/v1/responses" || path === "/v1/responses/compact" ? "openai_responses"
      : path === "/v1/messages" ? "anthropic_messages" : undefined;

/** Name a model call once before it touches a connection or an upstream. */
export const normalizeModelRequest = (path: string, wire: unknown): NormalizedModelRequestV1 | undefined => {
  const dialect = dialectFor(path);
  if (!dialect || typeof wire !== "object" || wire === null || Array.isArray(wire)) return undefined;
  const asked = wire as Record<string, unknown>;
  if (typeof asked.model !== "string" || asked.model.length === 0 || asked.model.length > 256) return undefined;
  return { schema: "NormalizedModelRequestV1", dialect, model: asked.model, streaming: asked.stream === true, wire: asked };
};

/**
 * Parse one complete SSE answer into transport-neutral events.  `data:` with
 * or without a space, comments/heartbeats, multi-line data fields and terminal
 * markers all become explicit rather than leaking framing assumptions into an
 * adapter.  Raw payloads never persist: this parser lives in the relay only.
 */
export const normalizeSseEvents = (body: string): readonly NormalizedModelEventV1[] => {
  const events: NormalizedModelEventV1[] = [];
  for (const block of body.replace(/\r\n/g, "\n").split("\n\n")) {
    if (block.length === 0) continue;
    let name: string | undefined;
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) name = line.slice(6).trim() || undefined;
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    const payload = data.join("\n");
    if (payload === "[DONE]" || name === "response.completed" || name === "message_stop") { events.push({ schema: "NormalizedModelEventV1", kind: "terminal", ...(name ? { event: name } : {}) }); continue; }
    if (payload.length === 0) continue; // SSE comment/heartbeat.
    try {
      const decoded = JSON.parse(payload) as unknown;
      if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) { events.push({ schema: "NormalizedModelEventV1", kind: "malformed", ...(name ? { event: name } : {}) }); continue; }
      events.push({ schema: "NormalizedModelEventV1", kind: "data", ...(name ? { event: name } : {}), payload: decoded as Readonly<Record<string, unknown>> });
    } catch { events.push({ schema: "NormalizedModelEventV1", kind: "malformed", ...(name ? { event: name } : {}) }); }
  }
  return events;
};
