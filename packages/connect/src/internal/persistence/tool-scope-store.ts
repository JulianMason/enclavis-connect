import type { DatabaseSync } from "node:sqlite";
import type { ResourceAddressV1, ToolScopeV1 } from "../../contracts/types.js";
import { cloudConnectionOf, cloudHosts } from "../credentials/cloud-lease.js";
import { keyConnectionOf, keyHosts, keyTermsOf } from "../credentials/enclavis-keys.js";
import { connectPaused, isHeld, PAUSED_TEXT } from "./connect-hold-store.js";
import { durationWords, trustAmount, trustOn } from "../trust/trust-settings.js";

/*
 * The scope rule is ported from Executor (packages/authorization/src/contracts/policy.ts, scopeSelects).
 * MIT License. Copyright (c) 2026 Rhys Sullivan.
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
 * associated documentation files (the "Software"), to deal in the Software without restriction,
 * subject to the conditions of the MIT License; the above copyright notice and this permission
 * notice shall be included in all copies or substantial portions of the Software.
 *
 * `all` and `read` take in tools added later. `read` takes only a tool Connect knows reads, so an
 * unknown tool counts as one that makes changes. Chosen names are exact and never grow.
 */
export type ToolScopeKind = ToolScopeV1["kind"];
type Raw = { agent_id: string; connection_id: string; kind: ToolScopeKind; names_json: string; used_at: string };
/* How long this harness may go without using this connection before its access ends: the Trust page decides, Never by default. */
const shown = (db: DatabaseSync, raw: Raw, now: number): ToolScopeV1 => {
  const idle = trustAmount(db, "idle_access_end", { agentId: raw.agent_id, connectionId: raw.connection_id });
  return { agentId: raw.agent_id, connectionId: raw.connection_id, kind: raw.kind, names: JSON.parse(raw.names_json) as string[], usedAt: raw.used_at, ended: idle !== undefined && now - Date.parse(raw.used_at) > idle, ...(idle === undefined ? {} : { endsAfter: durationWords(idle) }) };
};

export const listToolScopes = (db: DatabaseSync, now = Date.now()): readonly ToolScopeV1[] =>
  (db.prepare("SELECT agent_id, connection_id, kind, names_json, used_at FROM tool_scopes ORDER BY agent_id, connection_id").all() as Raw[]).map((raw) => shown(db, raw, now));

/* Choosing a scope also gives back access that ended, so the clock starts again. */
export const setToolScope = (db: DatabaseSync, agentId: string, connectionId: string, kind: ToolScopeKind, names: readonly string[], at: string): void => {
  db.prepare("INSERT INTO tool_scopes (agent_id, connection_id, kind, names_json, used_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (agent_id, connection_id) DO UPDATE SET kind = excluded.kind, names_json = excluded.names_json, used_at = excluded.used_at")
    .run(agentId, connectionId, kind, JSON.stringify(kind === "selected" ? [...new Set(names)] : []), at);
};

/**
 * Whether this scope gives the harness more than it has now: more tools, the tools that read where it
 * had chosen ones, or access back that ended. A pair Connect has not seen yet has every tool.
 * ponytail: `read` from `selected` counts as more, since which tools read can change.
 */
export const toolScopeWidens = (db: DatabaseSync, agentId: string, connectionId: string, kind: ToolScopeKind, names: readonly string[], now = Date.now()): boolean => {
  const raw = db.prepare("SELECT agent_id, connection_id, kind, names_json, used_at FROM tool_scopes WHERE agent_id = ? AND connection_id = ?").get(agentId, connectionId) as Raw | undefined;
  if (raw === undefined) return false;
  const current = shown(db, raw, now);
  if (current.ended) return true;
  if (current.kind === "all") return false;
  if (kind === "all") return true;
  if (kind === "read") return current.kind !== "read";
  return current.kind === "read" || names.some((name) => !current.names.includes(name));
};

/* A pair Connect has not seen yet gets every tool, and its clock starts when the later of the harness and the connection arrived. */
const scopeOf = (db: DatabaseSync, agentId: string, connectionId: string, now: number): ToolScopeV1 => {
  const at = new Date(now).toISOString();
  db.prepare(`INSERT INTO tool_scopes (agent_id, connection_id, kind, names_json, used_at)
    SELECT ?, ?, 'all', '[]', max(coalesce((SELECT max(created_at) FROM attachments WHERE agent_id = ? AND lifecycle_state = 'attached'), ?), coalesce((SELECT created_at FROM tool_connections WHERE connection_id = ?), ?))
    ON CONFLICT (agent_id, connection_id) DO NOTHING`).run(agentId, connectionId, agentId, at, connectionId, at);
  return shown(db, db.prepare("SELECT agent_id, connection_id, kind, names_json, used_at FROM tool_scopes WHERE agent_id = ? AND connection_id = ?").get(agentId, connectionId) as Raw, now);
};

/** What a call from a harness the owner detached reads. */
export const HARNESS_DETACHED = "harness_detached: the owner detached this harness from Connect, so it cannot call tools. Do not retry.";

/**
 * Why this harness may not use this tool, or nothing when it may. The answer
 * starts with its code, so a harness and a person read the same reason.
 * `renewAt` marks a call that will run, which restarts the idle clock.
 * `standing` asks only whether this harness was given the tool: a pause, a hold
 * or an idle end leaves the answer as it was.
 */
export const toolScopeRefusal = (db: DatabaseSync, attachmentId: string | undefined, address: ResourceAddressV1, reads: boolean, renewAt?: string, standing = false): string | undefined => {
  if (attachmentId === undefined || address.resourceKind !== "tool" || address.authorityId !== "local") return undefined;
  // Checked on every call, so a program, built tool or step already running stops at its next call too.
  if (!standing && connectPaused(db)) return `connect_paused: ${PAUSED_TEXT} Do not retry until the owner turns it back on.`;
  // Detach keeps the row, so a detached harness is always found here. A staging one is the attach check
  // itself calling. An id with no row is an internal caller that never had an attachment.
  const attachment = db.prepare("SELECT agent_id AS agentId, lifecycle_state AS state FROM attachments WHERE attachment_id = ?").get(attachmentId) as { agentId: string; state: string } | undefined;
  if (attachment === undefined) return undefined;
  if (!standing && (attachment.state === "detached" || isHeld(db, "harness", attachment.agentId))) return HARNESS_DETACHED;
  const now = Date.now();
  const scope = scopeOf(db, attachment.agentId, address.connectionId, now);
  if (!standing && scope.ended) return `access_ended: this harness went ${scope.endsAfter} without using this connection, so its access ended. The owner can give it back in Connect.`;
  const inScope = scope.kind === "all" || (scope.kind === "read" ? reads : scope.names.includes(address.operationKey));
  if (!inScope) return `outside_tool_scope: the owner gave this harness only ${scope.kind === "read" ? "the tools of this connection that read" : "chosen tools of this connection"}, and this is not one of them.`;
  if (renewAt !== undefined) db.prepare("UPDATE tool_scopes SET used_at = ? WHERE agent_id = ? AND connection_id = ?").run(renewAt, attachment.agentId, address.connectionId);
  return undefined;
};

/** What a harness can reach, in the words the owner sees in Connect: no ids. `given` holds the connections it was given, and no other is named. */
export const harnessWhoami = (db: DatabaseSync, agentId: string | undefined, harness: string, given: ReadonlySet<string>): Record<string, unknown> => {
  const paused = connectPaused(db);
  const detached = agentId !== undefined && isHeld(db, "harness", agentId);
  const now = Date.now();
  const rows = db.prepare("SELECT connection_id AS connectionId, label, protocol, enabled, lifecycle_state AS state, account_label AS accountLabel, server FROM tool_connections WHERE lifecycle_state IN ('connected', 'disabled', 'verification_required') ORDER BY label").all() as { connectionId: string; label: string; protocol: string; enabled: number; state: string; accountLabel: string | null; server: string | null }[];
  // An account the Enclavis team cloud offered, or a key from Enclavis, may have no tools of its own: code mode reaches it by connectionId.
  const connections = agentId === undefined ? [] : rows.filter((row) => given.has(row.connectionId) || cloudConnectionOf(row.accountLabel ?? undefined) !== undefined || keyConnectionOf(row.accountLabel ?? undefined) !== undefined).map(({ connectionId, label, protocol, enabled, state, accountLabel, server }) => {
    const scope = scopeOf(db, agentId, connectionId, now);
    const health = enabled !== 1 || state === "disabled" ? "off" : state === "connected" ? "ready" : "needs the owner to sign in again";
    const cloud = cloudConnectionOf(accountLabel ?? undefined);
    const terms = keyConnectionOf(accountLabel ?? undefined) === undefined ? undefined : keyTermsOf(server ?? undefined);
    return { connection: label, ...cloud !== undefined ? { connectionId, hosts: cloudHosts(cloud) } : terms !== undefined ? { connectionId, hosts: keyHosts(terms) } : {}, kind: protocol, health, access: scope.ended ? `ended after ${scope.endsAfter} without use; the owner can give it back` : scope.kind === "all" ? "every tool" : scope.kind === "read" ? "only the tools that read" : `${scope.names.length} chosen tools` };
  });
  const state = paused ? PAUSED_TEXT : detached ? "The owner detached this harness in Connect, so it cannot call tools." : "Ready to call tools.";
  return { schema: "ConnectWhoamiV1", harness, canCallTools: !paused && !detached, state, connections };
};

/** A link that opens one service's connect form in Connect. The harness connects nothing itself: only the owner can finish it there. */
export const askToConnect = (db: DatabaseSync, agentId: string | undefined, service: unknown): { readonly ok: boolean; readonly text: string; readonly link?: string } => {
  const name = typeof service === "string" ? service.trim() : "";
  if (connectPaused(db)) return { ok: false, text: PAUSED_TEXT };
  if (agentId !== undefined && isHeld(db, "harness", agentId)) return { ok: false, text: "The owner detached this harness in Connect." };
  if (!trustOn(db, "ask_to_connect", agentId === undefined ? {} : { agentId })) return { ok: false, text: "The owner turned off asks to connect a service. Tell them what you need instead." };
  if (!/^[\p{L}\p{N}][\p{L}\p{N} .&+'()_-]{0,63}$/u.test(name)) return { ok: false, text: "Name the service in at most 64 letters, numbers and spaces, such as Linear." };
  return { ok: true, link: `enclavis-connect://connect?service=${encodeURIComponent(name)}`, text: `Give the owner this link. It opens ${name} in Enclavis Connect, where they connect it. Call whoami once they say it is done.` };
};
