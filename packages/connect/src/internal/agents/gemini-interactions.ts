import type { ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import type { ModelOutputObserverV1 } from "../../catalogue/model-delivery.js";
import { findLiveAttachment } from "../persistence/attachment-store.js";
import { listModelConnections } from "../persistence/model-connection-store.js";
import { availableIn } from "../persistence/project-store.js";
import { EndpointRefusal, providerFailure, sendRaw, waitForRoom, type AuthenticatedPrincipal } from "./model-endpoint-primitives.js";
import type { ModelForward } from "./model-endpoint-relay.js";

/**
 * Google's Interactions API keeps each interaction under the key that made it, and reads, cancels
 * and deletes it by id (aistudio.google.com/api-reference/interactions-api, read 2026-12-05).
 * Every caller of one connection shares that key, so Connect notes who made each interaction and
 * lets only that caller read, cancel, delete or continue it, on the connection that made it.
 */

/** The harness a call is made in Connect's name for: its attachment, or the agent a grant names. */
export const callerOf = (database: DatabaseSync, principal: AuthenticatedPrincipal): string => principal.kind === "attachment"
  ? principal.attachmentId
  : (principal.agentId === undefined ? undefined : findLiveAttachment(database, principal.agentId)?.attachmentId) ?? `grant:${principal.agentId ?? "local"}`;

const ownerOf = (database: DatabaseSync, principal: AuthenticatedPrincipal): string =>
  `${callerOf(database, principal)}\u0000${principal.kind === "grant" ? principal.projectId ?? "" : ""}`;

type Made = { readonly owner: string; readonly connectionId: string; readonly generation: number; readonly until: number };
/** Google keeps a stored interaction for at most 55 days on a paid key. */
const keptMs = 55 * 24 * 60 * 60 * 1000;
// ponytail: kept in memory, so after a restart an interaction made before it answers 404 here; a table if that matters.
const made = new Map<string, Made>();

const idPattern = /^[A-Za-z0-9_.-]{1,512}$/;

const remember = (id: unknown, owner: string, connectionId: string, generation: number): void => {
  if (typeof id !== "string" || !idPattern.test(id) || made.has(id)) return;
  const now = Date.now();
  for (const [key, entry] of made) if (entry.until <= now) made.delete(key);
  made.set(id, { owner, connectionId, generation, until: now + keptMs });
};

/** The interaction this caller made, or undefined for one another caller made, or one Connect never saw made. */
const madeBy = (database: DatabaseSync, principal: AuthenticatedPrincipal, id: string): Made | undefined => {
  const entry = made.get(id);
  return entry !== undefined && entry.until > Date.now() && entry.owner === ownerOf(database, principal) ? entry : undefined;
};

/** True when a create names a previous interaction another caller made, which this caller may not continue. */
export const continuesOthers = (database: DatabaseSync, principal: AuthenticatedPrincipal, previous: unknown): boolean =>
  typeof previous === "string" && made.has(previous) && madeBy(database, principal, previous) === undefined;

/** The connection a continued interaction must go back to, when Connect saw it made. */
export const madeOn = (database: DatabaseSync, principal: AuthenticatedPrincipal, previous: unknown): string | undefined =>
  typeof previous === "string" ? madeBy(database, principal, previous)?.connectionId : undefined;

/** Notes the maker of an interaction from a whole create answer. */
export const noteMadeWhole = (database: DatabaseSync, principal: AuthenticatedPrincipal, connectionId: string, generation: number, body: string): void => {
  try { remember((JSON.parse(body) as { id?: unknown }).id, ownerOf(database, principal), connectionId, generation); } catch { /* not JSON; nothing to note */ }
};

/** Watches a streamed create for its interaction.created event and notes the maker. */
export const noteMadeStreamed = (database: DatabaseSync, principal: AuthenticatedPrincipal, connectionId: string, generation: number, output: ModelOutputObserverV1): ModelOutputObserverV1 => {
  let pending = "";
  let found = false;
  const owner = ownerOf(database, principal);
  return {
    emit: (bytes, downstream) => {
      if (!found) {
        const lines = (pending + bytes.toString("utf8")).split("\n");
        pending = (lines.pop() ?? "").slice(-65536);
        for (const line of lines) {
          if (!line.startsWith("data:") || !line.includes("interaction.created")) continue;
          try {
            const event = JSON.parse(line.slice(5)) as { event_type?: unknown; interaction?: { id?: unknown } };
            if (event.event_type === "interaction.created") { remember(event.interaction?.id, owner, connectionId, generation); found = true; break; }
          } catch { /* a partial or foreign line */ }
        }
      }
      return output.emit(bytes, downstream);
    },
    completeJson: (canonical) => output.completeJson(canonical),
    finishStream: (mediaType) => output.finishStream(mediaType),
  };
};

const notFound = (response: ServerResponse): void => {
  sendRaw(response, 404, JSON.stringify(providerFailure("gemini", 404, { message: "No interaction with that id was made by this caller through Connect.", type: "not_found" }, undefined)));
};

/** Reads (GET, optionally streamed), deletes (DELETE) or cancels (POST .../cancel) an interaction its caller made. */
export const answerInteraction = async (options: {
  readonly database: DatabaseSync; readonly forward: ModelForward; readonly response: ServerResponse; readonly method: string;
  readonly principal: AuthenticatedPrincipal; readonly token: string | undefined; readonly id: string; readonly cancel: boolean; readonly search: URLSearchParams;
}): Promise<void> => {
  const { database, forward, response, method, principal, token, id, cancel, search } = options;
  const verb = cancel ? (method === "POST" ? "POST" : undefined) : method === "GET" || method === "DELETE" ? method : undefined;
  if (verb === undefined) { sendRaw(response, 405, JSON.stringify(providerFailure("gemini", 400, { message: "Read an interaction with GET, delete it with DELETE, or cancel it with POST to its cancel address.", type: "invalid_request" }, undefined))); return; }
  const entry = idPattern.test(id) ? madeBy(database, principal, id) : undefined;
  if (entry === undefined) { notFound(response); return; }
  const projectId = principal.kind === "grant" ? principal.projectId : undefined;
  const connection = listModelConnections(database).find((row) => row.connectionId === entry.connectionId && row.generation === entry.generation && row.lifecycleState === "connected" && row.enabled);
  if (connection === undefined || !availableIn(database, "model_connection", connection.connectionId, projectId)) { notFound(response); return; }
  // The upstream query keeps only the names a read defines: stream, and the event to resume after.
  const streaming = verb === "GET" && search.get("stream") === "true";
  const call = { connection, requestPath: "/v1beta/interactions", path: `/interactions/${encodeURIComponent(id)}${cancel ? "/cancel" : ""}`, search: verb === "GET" ? search.toString() : "", body: "", carried: {}, anthropic: false, method: verb } as const;
  const stop = new AbortController();
  const halt = (): void => { if (!response.writableEnded) stop.abort(); };
  response.once("close", halt);
  let committed = false;
  try {
    if (!streaming) {
      const answer = await forward(call, token, principal, stop);
      if (verb === "DELETE" && answer.status >= 200 && answer.status <= 299) made.delete(id);
      sendRaw(response, answer.status, answer.body.length === 0 ? "{}" : answer.body);
      return;
    }
    await forward(call, token, principal, stop, {
      head: (status, type) => { committed = true; response.writeHead(status, { "content-type": type ?? "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" }); },
      chunk: (bytes) => response.write(bytes),
      drain: () => waitForRoom(response),
    });
    response.end();
  } catch (error) {
    if (committed) { if (!response.writableEnded) response.destroy(); return; }
    const refusal = error instanceof EndpointRefusal ? error : undefined;
    sendRaw(response, refusal?.status ?? 502, JSON.stringify(providerFailure("gemini", refusal?.status ?? 502, { message: refusal?.plain ?? "The model did not answer.", type: refusal?.kind ?? "upstream_unavailable" }, undefined)));
  } finally { response.off("close", halt); }
};
