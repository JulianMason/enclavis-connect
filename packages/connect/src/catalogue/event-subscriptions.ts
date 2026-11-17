import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import { findAttachedById } from "../internal/persistence/attachment-store.js";
import { listBuiltTools } from "../internal/persistence/built-tool-store.js";
import { projectionChanged } from "../internal/persistence/projection-changes.js";
import { durationWords, TRUST, trustAmount } from "../internal/trust/trust-settings.js";
import { eventAddress } from "./event-hooks.js";
import { CONNECT_EVENTS, EVENT_NAME, mayHear, selects, type ToolEventRow } from "./tool-events.js";
import { forgetWebhookSecret, issueWebhookSecret, keepWebhookSecret } from "./webhook-trigger.js";

/*
 * A harness subscribes to signed events the way the draft MCP events
 * extension and Executor's MCP server do (packages/mcp/src/implementation/events.ts):
 * events/list, events/subscribe and events/unsubscribe, webhook delivery only,
 * a whsec_ secret, a lifetime it asks again before, and a body of
 * { eventId, name, timestamp, data, cursor }. MIT License. Copyright (c) 2026 Rhys Sullivan.
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
 * associated documentation files (the "Software"), to deal in the Software without restriction,
 * subject to the conditions of the MIT License; the above copyright notice and this permission
 * notice shall be included in all copies or substantial portions of the Software.
 */
export const ANY_EVENT = "connect.event";
const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);
const MOST = 20;

const definition = (name: string, title: string, description: string, inputSchema: Record<string, unknown> = { type: "object", properties: {}, additionalProperties: false }) =>
  ({ name, title, description, delivery: ["webhook"], inputSchema });
const anyEvent = definition(ANY_EVENT, "Connect events", "Events from built tools this harness may use, and Connect's own events about its calls. With no arguments, every one of them, including tools added later. Set tool to a built tool's name for only its events, and event as well, such as card.added, for only that one. Each delivery's data is { tool, event, data }.", { type: "object", properties: { tool: { type: "string" }, event: { type: "string" } }, additionalProperties: false });
const connectWords: Readonly<Record<string, string>> = {
  "connect.run.finished": "A built tool run this harness started finished. data is { tool, title, harness }.",
  "connect.run.failed": "A built tool run this harness started failed. data is { tool, title, harness }.",
  "connect.approval.waiting": "A call of this harness waits for the person's approval. data is { tool, title, harness }.",
  "connect.data.changed": "A built tool this harness may use changed its own data. data is { tool, title }.",
};

export type EventsAsk = { readonly op: "list" | "subscribe" | "unsubscribe"; readonly name?: unknown; readonly arguments?: unknown; readonly url?: unknown; readonly secret?: unknown; readonly ttlMs?: unknown; readonly id?: unknown };
export type EventsAnswer = { readonly ok: true; readonly value: Record<string, unknown> } | { readonly ok: false; readonly code: number; readonly message: string };
const no = (message: string, code = -32602): EventsAnswer => ({ ok: false, code, message });

/* What a name and its arguments select, or why they select nothing. */
const selection = (database: DatabaseSync, agentId: string, name: unknown, args: unknown): { readonly selector: string } | string => {
  const given = isObject(args) ? args : {};
  if (name === ANY_EVENT) {
    const { tool, event } = given;
    if ((tool !== undefined && (typeof tool !== "string" || tool === "")) || (event !== undefined && (typeof event !== "string" || !EVENT_NAME.test(event))) || (event !== undefined && tool === undefined)) return "tool is a built tool's name and event one of its events; event needs tool.";
    return { selector: tool === undefined ? "*" : event === undefined ? `${tool}.*` : `${tool}.${event}` };
  }
  if (typeof name !== "string" || name.length > 160 || !EVENT_NAME.test(name)) return "No event with this name.";
  if ((CONNECT_EVENTS as readonly string[]).includes(name)) return { selector: name };
  const tool = name.slice(0, name.indexOf("."));
  if (!listBuiltTools(database).some((item) => item.name === tool && item.status === "live")) return "No event with this name.";
  return mayHear(database, agentId, { tool_name: tool, name, data_json: "{}", agent_id: null }) ? { selector: name } : "This harness may not use this tool, so it cannot hear its events.";
};

type HookRow = { hook_id: string; address: string; events_json: string; expires_at: string | null; created_at: string };
const hooksOf = (database: DatabaseSync, agentId: string): HookRow[] =>
  database.prepare("SELECT hook_id, address, events_json, expires_at, created_at FROM event_hooks WHERE agent_id = ? AND status = 'on' AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at").all(agentId, new Date().toISOString()) as HookRow[];

/** One harness's list, subscribe or unsubscribe. A subscribe again with the same name, arguments and address renews it. */
export const harnessEvents = async (database: DatabaseSync, credentials: CredentialStore, attachmentId: string, ask: EventsAsk): Promise<EventsAnswer> => {
  const attachment = findAttachedById(database, attachmentId);
  if (attachment === undefined) return no("Only an attached harness can use events.", -32001);
  const agentId = attachment.agentId;
  if (ask.op === "list") {
    const heard = (database.prepare("SELECT DISTINCT tool_name, name FROM tool_events WHERE tool_name <> 'connect' ORDER BY name LIMIT 500").all() as Array<{ tool_name: string; name: string }>)
      .filter((row) => mayHear(database, agentId, { ...row, data_json: "{}", agent_id: null }));
    return { ok: true, value: {
      events: [anyEvent, ...CONNECT_EVENTS.map((name) => definition(name, name, connectWords[name]!)), ...heard.map((row) => definition(row.name, row.name, `An event the built tool ${row.tool_name} sends. data is what the tool sent.`))],
      subscriptions: hooksOf(database, agentId).map((row) => { const [name, selector] = JSON.parse(row.events_json) as [string, string]; return { id: row.hook_id, name, selects: selector, url: row.address, ...(row.expires_at === null ? {} : { refreshBefore: row.expires_at }) }; }),
    } };
  }
  const chosen = selection(database, agentId, ask.name, ask.arguments);
  const address = eventAddress(ask.url);
  const key = typeof chosen === "string" ? undefined : JSON.stringify([ask.name, chosen.selector]);
  const found = (): HookRow | undefined => typeof ask.id === "string" ? hooksOf(database, agentId).find((row) => row.hook_id === ask.id) : hooksOf(database, agentId).find((row) => row.events_json === key && row.address === address);
  const at = new Date().toISOString();
  if (ask.op === "unsubscribe") {
    const hook = found();
    // Unsubscribing what does not exist, or no longer exists, succeeds, as in Executor.
    if (hook !== undefined) await endHook(database, credentials, hook.hook_id, "This harness unsubscribed.", at);
    return { ok: true, value: {} };
  }
  if (typeof chosen === "string") return no(chosen, chosen.startsWith("No event") ? -32002 : -32602);
  if (typeof address !== "string") return no(address.refused);
  const secret = ask.secret;
  if (secret !== undefined && (typeof secret !== "string" || !/^whsec_[A-Za-z0-9+/=]+$/.test(secret) || Buffer.from(secret.slice(6), "base64").length < 24 || Buffer.from(secret.slice(6), "base64").length > 64)) return no("secret is a Standard Webhooks whsec_ secret of 24 to 64 bytes, or left out for Connect to make one.");
  const longest = trustAmount(database, "subscription_lifetime", { agentId }) ?? TRUST.subscription_lifetime.value;
  const asked = ask.ttlMs === undefined || ask.ttlMs === null ? Math.min(24 * 3_600_000, longest) : Number(ask.ttlMs);
  if (!Number.isSafeInteger(asked) || asked < 60_000) return no("ttlMs is at least 60000.");
  const expires = new Date(Date.now() + Math.min(asked, longest)).toISOString();
  const existing = found();
  const hookId = existing?.hook_id ?? randomUUID();
  if (existing === undefined) {
    const mine = (database.prepare("SELECT COUNT(*) AS count FROM event_hooks WHERE agent_id = ? AND status = 'on' AND (expires_at IS NULL OR expires_at > ?)").get(agentId, at) as { count: number }).count;
    if (mine >= MOST) return no(`This harness already has ${MOST} subscriptions. Unsubscribe from one first.`);
    database.prepare("INSERT INTO event_hooks (hook_id, address, events_json, status, created_at, updated_at, agent_id, expires_at) VALUES (?, ?, ?, 'on', ?, ?, ?, ?)").run(hookId, address, key!, at, at, agentId, expires);
  } else database.prepare("UPDATE event_hooks SET expires_at = ?, updated_at = ? WHERE hook_id = ?").run(expires, at, hookId);
  let made: string | undefined;
  if (typeof secret === "string") await keepWebhookSecret(credentials, hookId, secret);
  else if (existing === undefined) made = await issueWebhookSecret(credentials, hookId);
  projectionChanged(database);
  return { ok: true, value: { id: hookId, refreshBefore: expires, cursor: null, truncated: false, ...(made === undefined ? {} : { secret: made, note: `Connect made this secret and shows it once. It checks the webhook-signature of each delivery. The subscription ends in ${durationWords(Math.min(asked, longest))} unless you subscribe again.` }) } };
};

const endHook = async (database: DatabaseSync, credentials: CredentialStore, hookId: string, why: string, at: string): Promise<void> => {
  database.prepare("UPDATE event_hooks SET status = 'removed', updated_at = ? WHERE hook_id = ?").run(at, hookId);
  database.prepare("UPDATE event_deliveries SET status = 'failed', error = ?, next_try_at = NULL, updated_at = ? WHERE hook_id = ? AND status = 'waiting'").run(why, at, hookId);
  await forgetWebhookSecret(credentials, hookId);
};

/** Ends each harness subscription whose time ran out, and what still waited to go to it. */
export const endExpiredSubscriptions = async (database: DatabaseSync, credentials: CredentialStore, now: number): Promise<void> => {
  const at = new Date(now).toISOString();
  const gone = database.prepare("SELECT hook_id FROM event_hooks WHERE agent_id IS NOT NULL AND status <> 'removed' AND expires_at IS NOT NULL AND expires_at <= ?").all(at) as { hook_id: string }[];
  for (const row of gone) await endHook(database, credentials, row.hook_id, "This subscription ended. The harness did not subscribe again in time.", at);
};

/** Queues one event for each harness subscription that selects it and whose harness may hear it. */
export const queueForHarnesses = (database: DatabaseSync, row: ToolEventRow, at: string): boolean => {
  const hooks = database.prepare("SELECT hook_id, agent_id, events_json, created_at FROM event_hooks WHERE agent_id IS NOT NULL AND status = 'on' AND (expires_at IS NULL OR expires_at > ?)").all(at) as Array<{ hook_id: string; agent_id: string; events_json: string; created_at: string }>;
  const add = database.prepare("INSERT INTO event_deliveries (hook_id, event_id, name, body, status, attempts, next_try_at, response_status, error, created_at, updated_at) VALUES (?, ?, ?, ?, 'waiting', 0, ?, NULL, NULL, ?, ?) ON CONFLICT DO NOTHING");
  let added = false;
  for (const hook of hooks) {
    const [name, selector] = JSON.parse(hook.events_json) as [string, string];
    if (row.occurred_at <= hook.created_at || !selects(selector, row.name) || !mayHear(database, hook.agent_id, row)) continue;
    const data = JSON.parse(row.data_json) as unknown;
    const tool = row.tool_name;
    const body = JSON.stringify({ eventId: row.event_id, name, timestamp: row.occurred_at, data: name === ANY_EVENT ? { tool, event: tool === "connect" ? row.name : row.name.slice(tool.length + 1), data } : data, cursor: null });
    if (body.length > 300_000) continue;
    added = add.run(hook.hook_id, row.event_id, row.name, body, at, at, at).changes === 1 || added;
  }
  return added;
};
