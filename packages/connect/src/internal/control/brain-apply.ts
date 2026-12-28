/*
 * Brain sync from the Enclavis team cloud into this Mac. The cloud sends items and turns in the
 * shapes brain.changes gives, and they become Brain's own: Mac agents get them as any other item.
 * Each change is kept with who sent it, so brain.changes never sends it back.
 */
import type { DatabaseSync } from "node:sqlite";
import { currentMemoryProject, registeredMemoryKey } from "../agents/memory-project.js";
import { noteHash } from "../agents/memory-quality.js";
import { redactSecrets } from "../agents/memory-redact.js";
import { keepTurn, turnRefs } from "../agents/memory-turns.js";
import { brainScope, syncDevice } from "../persistence/memory-store.js";
import { projectContaining } from "../persistence/project-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { trustOn } from "../trust/trust-settings.js";
import type { CommandResponse } from "./connection-commands.js";
import { forget } from "./memory-commands.js";

type Input = Readonly<Record<string, unknown>>;

export const syncPaused = (database: DatabaseSync): boolean => !trustOn(database, "brain_cloud_sync");

const answer = (status: number, value: unknown): CommandResponse => ({ status, body: JSON.stringify(value) });
const text = (value: unknown, maximum: number): value is string => typeof value === "string" && value.length >= 1 && value.length <= maximum;
const instant = (value: unknown): string | undefined => typeof value === "string" && value.length <= 64 && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : undefined;
const record = (value: unknown): value is Input => typeof value === "object" && value !== null && !Array.isArray(value);

/** A project as this Mac knows it: its key, else the registered project holding its folder, or null for Personal. */
const projectOf = (database: DatabaseSync, project: unknown, folder: unknown): string | null | undefined => {
  if (typeof project === "string" && currentMemoryProject(database, project)) return project;
  const registered = text(folder, 1024) ? projectContaining(database, folder) : undefined;
  if (registered !== undefined) return registeredMemoryKey(registered);
  return (project === null || project === undefined) && (folder === null || folder === undefined) ? null : undefined;
};

/** The local row an item id names: one of this Mac's own, or one the cloud sent before. */
const localId = (database: DatabaseSync, device: string, itemId: string): number | undefined => {
  const own = new RegExp(`^mac-${device}:(\\d{1,15})$`).exec(itemId)?.[1];
  const row = own !== undefined ? database.prepare("SELECT id FROM memory_items WHERE id = ?").get(Number(own))
    : database.prepare("SELECT id FROM memory_items WHERE sync_item_id = ?").get(itemId);
  return (row as { id: number } | undefined)?.id;
};

const upsert = (database: DatabaseSync, device: string, item: Input, origin: string, scope: string | null): string | undefined => {
  const at = instant(item.happenedAt);
  if (!text(item.itemId, 200) || !text(item.text, 4000) || !["high", "medium", "low"].includes(String(item.priority)) || at === undefined) return "invalid";
  const agents = item.agents === undefined ? ["enclavis-pa"] : item.agents;
  if (!Array.isArray(agents) || !agents.length || !agents.every((agent) => text(agent, 256))) return "invalid";
  const project = projectOf(database, item.project, item.projectFolder);
  if (project === undefined) return "unknown_project";
  const said = redactSecrets(item.text).replace(/\s+/g, " ").trim(), hash = noteHash(said), turns = turnRefs(item.sources);
  // The shape Brain's own lineage checks: one source per agent, the first holding the cited turns.
  const sources = JSON.stringify((agents as string[]).map((agent, index) => ({ agent, at, hash, ...(index === 0 && turns.length ? { turns } : {}) })));
  const values = [said, String(item.priority), project, at, instant(item.learnedAt) ?? at, JSON.stringify(agents), sources, hash, redactSecrets(typeof item.topic === "string" ? item.topic : "").slice(0, 80), origin];
  const id = localId(database, device, item.itemId);
  // A change with no scope keeps the item's scope, and a new item goes to the own brain.
  if (id !== undefined) database.prepare("UPDATE memory_items SET text = ?, priority = ?, project = ?, happened_at = ?, learned_at = ?, agent_ids_json = ?, sources_json = ?, state = 'active', text_hash = ?, topic = ?, sync_origin = ?, scope = coalesce(?, scope) WHERE id = ?").run(...values, scope, id);
  else database.prepare("INSERT INTO memory_items (text, priority, project, happened_at, learned_at, agent_ids_json, sources_json, text_hash, topic, sync_origin, scope, origin, state, sync_item_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, coalesce(?, 'own'), 'observer', 'active', ?)").run(...values, scope, item.itemId);
  return undefined;
};

const turn = (database: DatabaseSync, change: Input, origin: string, scope: string | null): string | undefined => {
  const at = instant(change.at);
  if (!text(change.turnId, 200) || !text(change.sessionId, 200) || !text(change.agentId, 256) || at === undefined || typeof change.user !== "string" || typeof change.assistant !== "string") return "invalid";
  const project = projectOf(database, change.project, change.projectFolder);
  if (project === undefined) return "unknown_project";
  keepTurn(database, { turnId: change.turnId, sessionId: change.sessionId, agentId: change.agentId, project, at, user: redactSecrets(change.user), assistant: redactSecrets(change.assistant), origin, ...(scope === null ? {} : { scope }) });
  return undefined;
};

/** A member left a workspace: that workspace's brain leaves this Mac, and no session keeps notes read from it. */
const revoke = (database: DatabaseSync, scope: string): void => {
  for (const table of ["memory_items", "memory_kept_turns", "memory_turns"]) database.prepare(`DELETE FROM ${table} WHERE scope = ?`).run(scope);
  database.prepare("UPDATE memory_sessions SET snapshot_text = NULL").run();
};

/** Apply the cloud's changes in order, each once by its itemId or turnId. A change this Connect made is skipped. */
export const brainApply = (database: DatabaseSync, input: Input): CommandResponse => {
  const { changes } = input;
  if (!Object.keys(input).every((key) => key === "changes") || !Array.isArray(changes) || changes.length < 1 || changes.length > 500 || !changes.every(record))
    return answer(400, { error: "invalid_input", message: "Send changes as 1 to 500 changes in the shapes brain.changes gives." });
  if (syncPaused(database)) return answer(409, { error: "brain_sync_paused", message: "Sync Brain with Enclavis is off on this Mac." });
  const device = syncDevice(database), self = `connect:${device}`;
  let applied = 0, ignored = 0;
  const refused: { index: number; code: string }[] = [];
  const top = (): number => (database.prepare("SELECT coalesce(max(seq), 0) AS top FROM memory_changes").get() as { top: number }).top;
  changes.forEach((change, index) => {
    const origin = change.origin === undefined ? "cloud" : change.origin;
    if (!text(origin, 200)) { refused.push({ index, code: "invalid" }); return; }
    if (origin === self) { ignored += 1; return; }
    const scope = change.scope === undefined || change.scope === null ? null : brainScope(change.scope);
    if (scope === undefined) { refused.push({ index, code: "invalid" }); return; }
    const before = top();
    let code: string | undefined;
    if (change.op === "upsert") code = record(change.item) ? upsert(database, device, change.item, origin, scope) : "invalid";
    else if (change.op === "turn") code = turn(database, change, origin, scope);
    else if (change.op === "scope_revoked") code = scope === null || scope === "own" ? "invalid" : void revoke(database, scope);
    else if (change.op === "turn_forget") code = text(change.turnId, 200) ? void database.prepare("DELETE FROM memory_kept_turns WHERE turn_id = ?").run(change.turnId) : "invalid";
    else if (change.op === "forget") {
      const id = text(change.itemId, 200) ? localId(database, device, change.itemId) : undefined;
      code = text(change.itemId, 200) ? void (id !== undefined && forget(database, id)) : "invalid";
    } else if (change.op === "forget_all") forget(database, undefined);
    else code = "unknown_op";
    if (code !== undefined) { refused.push({ index, code }); return; }
    // What the cloud sent is marked as the cloud's, so brain.changes never sends it back.
    database.prepare("UPDATE memory_changes SET origin = ? WHERE seq > ?").run(origin, before);
    applied += 1;
  });
  if (applied > 0) projectionChanged(database);
  return answer(200, { schema: "BrainAppliedV1", applied, ignored, refused });
};
