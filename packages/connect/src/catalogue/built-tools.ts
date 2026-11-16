import type { DatabaseSync } from "node:sqlite";
import type { BuiltToolConnectionV1, BuiltToolPlacementV1, BuiltToolProposalRequestV1, BuiltToolProposalV1 } from "../contracts/built-tool-types.js";
import type { ContractJsonObjectV1 } from "../contracts/types.js";
import { findAttachedById } from "../internal/persistence/attachment-store.js";
import { builtToolRecipe, findBuiltTool, isBuiltToolsConnection, recordBuiltToolEvent, saveBuiltToolProposal } from "../internal/persistence/built-tool-store.js";
import { holdsSends } from "../internal/persistence/held-call-store.js";
import { projectionChanged } from "../internal/persistence/projection-changes.js";
import { listToolConnections, type ToolConnectionRow } from "../internal/persistence/tool-connection-store.js";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import type { CredentialEgress } from "../internal/upstream/credential-egress.js";
import type { ToolCallResult } from "../internal/upstream/mcp-client.js";
import { loadConductorRuntime } from "../internal/conductor/conductor-runtime-loader.js";
import { codeModeEgress, declaredHosts } from "./code-mode-egress.js";

/** The caller's harness, Toolkit and removal check for sending through one connection; `reads` is false for a tool that changes something. */
export type HttpGate = (attachmentId: string, reads: boolean) => (connection: ToolConnectionRow) => string | undefined;

const maximumSourceBytes = 32 * 1024;
const namePattern = /^[a-z][a-z0-9_]{0,62}$/;
const placementName = /^[a-z0-9_-]{1,64}$/;
const loopback = new Set(["127.0.0.1", "[::1]", "localhost"]);
const defaultPlacements: readonly BuiltToolPlacementV1[] = [{ in: "header", name: "authorization" }, { in: "header", name: "x-api-key" }];
const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);
const parsed = (text: string): unknown => { try { return JSON.parse(text) as unknown; } catch { return undefined; } };
const urlOf = (text: string): URL | undefined => { try { return new URL(text.includes("://") ? text : `https://${text}`); } catch { return undefined; } };
const refused = (message: string): BuiltToolProposalV1 => ({ schema: "BuiltToolProposalV1", status: "refused", message });
const placementsOf = (value: unknown): readonly BuiltToolPlacementV1[] | undefined => {
  if (value === undefined) return defaultPlacements;
  if (!Array.isArray(value) || value.length === 0 || value.length > 4) return undefined;
  const placements = value.map((item) => isObject(item) && (item.in === "header" || item.in === "query" || item.in === "body") && typeof item.name === "string" && placementName.test(item.name.toLowerCase()) ? { in: item.in, name: item.name.toLowerCase() } : undefined);
  return placements.every((item) => item !== undefined) ? placements as BuiltToolPlacementV1[] : undefined;
};

/** A proposal as a harness sent it, bound to the caller Connect knows, never to an id in the input. */
export const proposalFrom = (attachmentId: string, input: unknown): BuiltToolProposalRequestV1 => {
  const record = isObject(input) ? input : {};
  return { attachmentId, name: record.name, description: record.description, inputSchema: record.inputSchema, source: record.source, hosts: record.hosts, connections: record.connections, class: record.class };
};

/**
 * Checks a proposal hard and saves it as a waiting version. Nothing is
 * callable until the owner makes it live. Hosts must belong to the named
 * connections, so a key never goes to a host its own connection does not own.
 */
export const proposeBuiltTool = (database: DatabaseSync, request: BuiltToolProposalRequestV1, gate: HttpGate): BuiltToolProposalV1 => {
  const attachment = findAttachedById(database, request.attachmentId);
  if (attachment === undefined) return refused("Only an attached harness can propose a tool.");
  const { name, description, source } = request;
  if (typeof name !== "string" || !namePattern.test(name)) return refused("name must start with a letter and hold only lower case letters, digits and underscores, at most 63 characters.");
  if (typeof description !== "string" || description.trim().length === 0 || description.length > 200 || /[\r\n]/.test(description)) return refused("description must be one line of at most 200 characters.");
  if (typeof source !== "string" || source.trim().length === 0 || Buffer.byteLength(source, "utf8") > maximumSourceBytes) return refused("source must be a program of at most 32 KiB.");
  const schema = typeof request.inputSchema === "string" ? parsed(request.inputSchema) : request.inputSchema;
  const inputSchema = isObject(schema) && (schema.type === undefined || schema.type === "object") ? JSON.stringify(schema) : undefined;
  if (inputSchema === undefined || inputSchema.length > 65_536) return refused("inputSchema must be a JSON schema for an object.");
  if (request.class !== "read" && request.class !== "write") return refused("class must be read or write. A read tool may only send GET or HEAD.");
  const reads = request.class === "read";
  if (!Array.isArray(request.connections) || request.connections.length === 0 || request.connections.length > 8) return refused("connections must name 1 to 8 connections whose keys the tool needs, as { connectionId, placements }.");
  const connected = listToolConnections(database).filter((row) => row.lifecycleState === "connected" && !isBuiltToolsConnection(row));
  const connections: BuiltToolConnectionV1[] = [];
  const reachable = new Set<string>();
  for (const item of request.connections) {
    const connection = isObject(item) ? connected.find((row) => row.connectionId === item.connectionId) : undefined;
    if (!isObject(item) || connection === undefined) return refused(`${isObject(item) ? String(item.connectionId) : "A connection"} is not a connected connection. Use the connectionId from search.`);
    if (connections.some((known) => known.connectionId === connection.connectionId)) return refused(`${connection.label} is named twice.`);
    const why = gate(request.attachmentId, reads)(connection);
    if (why !== undefined) return refused(`${connection.label}: ${why}`);
    const placements = placementsOf(item.placements);
    if (placements === undefined) return refused("placements must be 1 to 4 of { in: header, query or body, name }.");
    connections.push({ connectionId: connection.connectionId, placements });
    for (const host of declaredHosts(database, connection)) reachable.add(host);
  }
  if (!Array.isArray(request.hosts) || request.hosts.length === 0 || request.hosts.length > 16) return refused("hosts must list 1 to 16 addresses the tool calls, such as https://api.example.com.");
  const hosts = new Set<string>();
  for (const host of request.hosts) {
    const url = typeof host === "string" ? urlOf(host) : undefined;
    if (url === undefined || url.username !== "" || url.password !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "") return refused(`${String(host)} is not an address such as https://api.example.com.`);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback.has(url.hostname))) return refused(`${url.host} must use HTTPS. Plain HTTP is only for a connection on this computer.`);
    if (!reachable.has(url.host)) return refused(`${url.host} is not an address any named connection declares, so its key cannot go there.`);
    hosts.add(url.origin);
  }
  const saved = saveBuiltToolProposal(database, { name, description, inputSchema, source, hosts: [...hosts], connections, class: request.class, proposerAgent: attachment.agentId }, new Date().toISOString());
  if (!saved.again) projectionChanged(database);
  return { schema: "BuiltToolProposalV1", status: "saved", name, version: saved.version, message: `Saved ${name} version ${saved.version}. It waits for the person to review it in Enclavis Connect. Nobody can call it until they make it live.` };
};

/** A send by a built tool waits for Undo when Built tools holds sends, or when any connection it sends through does. */
export const sendsHeld = (database: DatabaseSync, connection: ToolConnectionRow, recipe: string | undefined): boolean => {
  if (holdsSends(database, connection.connectionId)) return true;
  const built = isBuiltToolsConnection(connection) ? builtToolRecipe(recipe) : undefined;
  return built !== undefined && (findBuiltTool(database, built.name, built.version)?.connections.some((use) => holdsSends(database, use.connectionId)) ?? false);
};

/**
 * Runs one version of a built tool in the code mode runtime. It gets only
 * stand ins and fetch: no search, describe, invoke or propose, so it cannot
 * call itself or build tools. Each send goes through the egress owner, to
 * the declared hosts its connections own, with the key in a declared place.
 * A read tool sends GET or HEAD only, whatever its recipe says.
 */
export const runBuiltTool = async ({ database, credentials, egress, gate, attachmentId, invocationId, recipe, input, budgetMs }: {
  readonly database: DatabaseSync;
  readonly credentials: CredentialStore;
  readonly egress: CredentialEgress | undefined;
  readonly gate: HttpGate;
  readonly attachmentId: string;
  readonly invocationId: string;
  readonly recipe: string | undefined;
  readonly input: ContractJsonObjectV1;
  readonly budgetMs: number | undefined;
}): Promise<ToolCallResult> => {
  const pinned = builtToolRecipe(recipe);
  const tool = pinned === undefined ? undefined : findBuiltTool(database, pinned.name, pinned.version);
  if (pinned === undefined || tool === undefined || egress === undefined || pinned.readOnly !== (tool.class === "read")) return { outcome: "refused", message: "This built tool version is not available." };
  const reads = tool.class === "read";
  const uses = new Map(tool.connections.map((use) => [use.connectionId, use]));
  const allowed = new Set(tool.hosts.map((origin) => new URL(origin).host));
  const timeoutMs = Math.max(100, Math.min(budgetMs ?? 10_000, 30_000));
  const http = codeModeEgress({
    database, credentials, egress, runId: invocationId, deadlineAtMs: Date.now() + timeoutMs,
    gate: (connection) => uses.has(connection.connectionId) ? gate(attachmentId, reads)(connection) : "this tool did not declare this connection, so it cannot use it",
    limit: (connection, hosts) => ({ hosts: hosts.filter((host) => allowed.has(host)), placements: uses.get(connection.connectionId)?.placements ?? [], readOnly: reads, readOnlyReason: "This is a read tool, so Connect sends only GET or HEAD for it. A tool that changes something must be proposed as write." }),
  });
  let changed = false;
  const fetch = async (request: unknown): Promise<unknown> => {
    const method = isObject(request) && typeof request.method === "string" ? request.method.toUpperCase() : "GET";
    const answer = await http.fetch(request);
    if (method !== "GET" && method !== "HEAD") changed = true;
    return answer;
  };
  recordBuiltToolEvent(database, "ran", tool.name, tool.version, findAttachedById(database, attachmentId)?.agentId ?? attachmentId, new Date().toISOString(), invocationId);
  try {
    const { runConductor } = await loadConductorRuntime();
    const result = await runConductor({ code: tool.source, input, timeoutMs, maxToolCalls: 100, maxOutputBytes: 256 * 1024 }, { credentials: http.credentials, fetch });
    if (result.status === "completed") return { outcome: "answered", result: isObject(result.value) ? result.value : { value: result.value ?? null } };
    const message = result.status === "failed" ? result.message : "The tool stopped.";
    return changed ? { outcome: "uncertain", message: `The tool sent a change and then stopped: ${message}` } : { outcome: "refused", message };
  } finally {
    egress.end(invocationId);
  }
};
