/*
 * Brain sync with the Enclavis team cloud, a paired device of kind cloud. The cloud pulls Brain's
 * changes by cursor, sends its own with brain.apply, sends the Enclavis PA's turns as evidence, and
 * moves a member's items in once when the member links this Mac. Every item and kept turn goes,
 * Personal and private ones too, each with its mode, while Sync Brain with Enclavis is on.
 */
import type { DatabaseSync } from "node:sqlite";
import { currentMemoryProject, projectNameOf, registeredMemoryFolder, registeredMemoryKey } from "../agents/memory-project.js";
import { forgottenEvidence, noteHash, remainingEvidence, retiredEvidence } from "../agents/memory-quality.js";
import { redactSecrets } from "../agents/memory-redact.js";
import { keepMemoryTurn, memoryLearningSince, servicesAgentId, sha256, syncDevice } from "../persistence/memory-store.js";
import { projectContaining } from "../persistence/project-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import type { CommandResponse } from "./connection-commands.js";
import { observeService } from "./brain-sources.js";
import { modeOf } from "./memory-commands.js";
import { brainApply, syncPaused } from "./brain-apply.js";
import { citedTurns } from "../agents/memory-turns.js";

type Input = Readonly<Record<string, unknown>>;
type Row = { seq: number; item_id: number | null; turn_id: string | null; made_by: string | null; id: number | null; text: string; topic: string; priority: string; project: string | null; happened_at: string; learned_at: string; agent_ids_json: string; sources_json: string; origin: string; state: string; sync_item_id: string | null; gone_sync_id: string | null; scope: string; turn_scope: string;
  kept: string | null; session_hash: string; agent_id: string; turn_project: string | null; at: string; user_text: string; assistant_text: string; session_mode: string | null; source_json: string | null; turn_source: string | null };

const paAgentId = "enclavis-pa";
const answer = (status: number, value: unknown): CommandResponse => ({ status, body: JSON.stringify(value) });
const invalid = (message: string): CommandResponse => answer(400, { error: "invalid_input", message });
const only = (input: Input, keys: readonly string[]): boolean => Object.keys(input).every((key) => keys.includes(key));
const text = (value: unknown, maximum: number): value is string => typeof value === "string" && value.length >= 1 && value.length <= maximum;
const instant = (value: unknown): string | undefined => typeof value === "string" && value.length <= 64 && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : undefined;
const objects = (value: unknown, maximum: number): value is Input[] => Array.isArray(value) && value.length >= 1 && value.length <= maximum && value.every((each) => typeof each === "object" && each !== null && !Array.isArray(each));

/** Brain's changes after the cursor, oldest first. An unknown cursor starts again from the beginning with reset. */
const changes = (database: DatabaseSync, input: Input): CommandResponse => {
  const { after = null, limit = 200 } = input;
  if (!only(input, ["after", "limit"]) || !(after === null || text(after, 32)) || !Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > 500) return invalid("Send after as a cursor or null, and a limit from 1 to 500.");
  const modes = new Map<string, string>();
  const mode = (agentId: string): string => { if (!modes.has(agentId)) modes.set(agentId, modeOf(database, agentId)); return modes.get(agentId)!; };
  const known = database.prepare("SELECT agent_id FROM attachments WHERE lifecycle_state = 'attached' UNION SELECT DISTINCT value FROM memory_items, json_each(agent_ids_json) WHERE state = 'active' UNION SELECT ?").all(paAgentId) as { agent_id: string }[];
  // SAFETY: the one row of memory_state.
  const learning = database.prepare("SELECT observer_model AS observer, reflector_model AS reflector FROM memory_state WHERE singleton = 1").get() as { observer: string | null; reflector: string | null };
  const device = syncDevice(database), origin = `connect:${device}`;
  const about = { modes: known.map(({ agent_id }) => ({ agentId: agent_id, mode: mode(agent_id) })), learning: { observer: learning.observer, reflector: learning.reflector }, origin };
  const top = (database.prepare("SELECT coalesce(max(seq), 0) AS top FROM memory_changes").get() as { top: number }).top;
  const from = after === null ? 0 : /^\d{1,15}$/.test(after) ? Number(after) : Number.NaN;
  const reset = !(from <= top);
  const start = reset ? 0 : from;
  // Off sends nothing and moves no cursor, so on again picks up where it stopped. held counts what on would send: this Connect's own changes.
  if (syncPaused(database)) {
    // SAFETY: one aggregate row.
    const held = (database.prepare("SELECT count(*) AS held FROM memory_changes WHERE seq > ? AND origin IS NULL").get(start) as { held: number }).held;
    return answer(200, { schema: "BrainChangesV1", paused: true, held, cursor: after ?? "0", reset: false, more: false, changes: [], ...about });
  }
  // SAFETY: the change rows with their item's or kept turn's named columns, null where it is gone.
  const rows = database.prepare(`SELECT c.seq, c.item_id, c.turn_id, c.origin AS made_by, c.sync_item_id AS gone_sync_id, i.id, i.text, i.topic, i.priority, i.project, i.happened_at, i.learned_at, i.agent_ids_json, i.sources_json, i.origin, i.state, i.sync_item_id, i.scope,
    t.turn_id AS kept, t.session_hash, t.agent_id, t.project AS turn_project, t.scope AS turn_scope, t.at, t.user_text, t.assistant_text, s.mode AS session_mode, c.source_json,
    (SELECT json_object('connectionId', b.connection_id, 'service', b.service, 'itemId', substr(b.item_key, length(b.connection_id) + 2)) FROM brain_source_items b WHERE b.turn_id = c.turn_id AND b.service IS NOT NULL LIMIT 1) AS turn_source
    FROM memory_changes c LEFT JOIN memory_items i ON i.id = c.item_id LEFT JOIN memory_kept_turns t ON t.turn_id = c.turn_id LEFT JOIN memory_sessions s ON s.session_hash = t.session_hash
    WHERE c.seq > ? ORDER BY c.seq LIMIT ?`).all(start, limit as number) as Row[];
  // The strictest mode of the agents behind a change: private, then learn only, then on.
  const strictest = (each: readonly (string | null)[]): string => ["private", "learn_only"].find((one) => each.includes(one)) ?? "on";
  // An item the cloud sent keeps the cloud's id, even after it is removed here.
  const itemId = (row: Row): string => row.sync_item_id ?? row.gone_sync_id ?? `mac-${device}:${row.item_id}`;
  const folderOf = (project: string | null) => ({ projectFolder: project === null ? null : registeredMemoryFolder(project) ?? null, projectLabel: project === null ? null : projectNameOf(database, project) });
  const listed = rows.flatMap((row) => {
    // A change the cloud sent with brain.apply goes no further.
    if (row.made_by !== null) return [];
    if (row.source_json !== null) return [{ seq: row.seq, op: "source", origin, ...JSON.parse(row.source_json) as object }];
    if (row.turn_id !== null) {
      if (row.kept === null) return [{ seq: row.seq, op: "turn_forget", origin, turnId: row.turn_id }];
      return [{ seq: row.seq, op: "turn", origin, mode: strictest([mode(row.agent_id), row.session_mode]), scope: row.turn_scope, turnId: row.kept, sessionId: row.session_hash, agentId: row.agent_id, at: row.at,
        project: row.turn_project, ...folderOf(row.turn_project), user: redactSecrets(row.user_text), assistant: redactSecrets(row.assistant_text),
        ...(row.agent_id === servicesAgentId && row.turn_source !== null ? { source: JSON.parse(row.turn_source) as object } : {}) }];
    }
    if (row.item_id === null) return [{ seq: row.seq, op: "forget_all", origin }];
    if (row.id === null || row.state !== "active") return [{ seq: row.seq, op: "forget", origin, itemId: itemId(row) }];
    const agents = JSON.parse(row.agent_ids_json) as string[];
    return [{ seq: row.seq, op: "upsert", origin, mode: strictest(agents.map(mode)), scope: row.scope, item: {
      itemId: itemId(row), text: redactSecrets(row.text), topic: redactSecrets(row.topic), priority: row.priority, project: row.project, ...folderOf(row.project),
      happenedAt: row.happened_at, learnedAt: row.learned_at, agents, origin: row.origin, sources: citedTurns(row.sources_json),
    } }];
  });
  const cursor = rows.at(-1)?.seq ?? start;
  const more = database.prepare("SELECT 1 FROM memory_changes WHERE seq > ? LIMIT 1").get(cursor) !== undefined;
  return answer(200, { schema: "BrainChangesV1", paused: false, held: 0, cursor: String(cursor), reset: after !== null && reset, more, changes: listed, ...about });
};

/** A project the cloud names by its Connect key: one still registered, or null for Personal. */
const projectKey = (database: DatabaseSync, value: unknown): string | null | undefined =>
  value === undefined || value === null ? null : typeof value === "string" && value.startsWith("registered:") && currentMemoryProject(database, value) ? value : undefined;

/** The PA's turns join Brain's queue as a harness's turns do, each once by its id, under the PA's own mode. An answer joins the person's turn before it. */
const observe = (database: DatabaseSync, input: Input): CommandResponse => {
  const { turns } = input;
  const turnShape = (turn: Input): boolean => only(turn, ["turnId", "at", "role", "text", "project"]) && text(turn.turnId, 200) && instant(turn.at) !== undefined && (turn.role === "user" || turn.role === "assistant") && text(turn.text, 32_768);
  if (!only(input, ["source", "turns"]) || input.source !== paAgentId || !objects(turns, 200) || !turns.every(turnShape)) return invalid("Send source enclavis-pa and 1 to 200 turns, each with turnId, at, role user or assistant, text and an optional project.");
  const since = memoryLearningSince(database, paAgentId);
  if (since === undefined) return answer(200, { schema: "BrainObservedV1", accepted: [], refused: turns.map((turn) => ({ turnId: turn.turnId, code: "private" })) });
  const accepted: string[] = [], refused: { turnId: string; code: string }[] = [];
  const exchanges: { ids: string[]; project: string | null; at: string; user: string; assistant: string }[] = [];
  const seen = database.prepare("SELECT 1 FROM brain_observed WHERE turn_id = ?");
  for (const turn of turns) {
    const turnId = turn.turnId as string, project = projectKey(database, turn.project);
    if (project === undefined) { refused.push({ turnId, code: "unknown_project" }); continue; }
    accepted.push(turnId);
    if (seen.get(turnId) !== undefined || accepted.indexOf(turnId) !== accepted.length - 1) continue;
    const said = redactSecrets(turn.text as string), open = exchanges.at(-1);
    if (turn.role === "assistant" && open !== undefined && open.project === project && open.assistant === "") { open.ids.push(turnId); open.assistant = said; continue; }
    exchanges.push({ ids: [turnId], project, at: instant(turn.at)!, user: turn.role === "user" ? said : "", assistant: turn.role === "assistant" ? said : "" });
  }
  // ponytail: ids are kept 30 days, so a turn sent again after that is queued again.
  database.prepare("DELETE FROM brain_observed WHERE at < ?").run(new Date(Date.now() - 30 * 86_400_000).toISOString());
  const mark = database.prepare("INSERT INTO brain_observed (turn_id, at) VALUES (?, ?) ON CONFLICT DO NOTHING");
  for (const exchange of exchanges) {
    // The same checks as a harness's turn: nothing from before a private interval, and nothing forgotten comes back.
    const excluded = forgottenEvidence(database, exchange.project, true), retired = retiredEvidence(database, exchange.project, true);
    const kept = exchange.at > since ? remainingEvidence(exchange.user, exchange.assistant, (line) => excluded(line, true) || retired(line, exchange.at)) : undefined;
    if (kept !== undefined) keepMemoryTurn(database, { sessionHash: sha256(`${paAgentId}:${exchange.project ?? ""}`), agentId: paAgentId, project: exchange.project, at: exchange.at, humanDigest: sha256(`${exchange.ids[0]}:${kept.user}`), userText: kept.user, assistantText: kept.assistant });
    for (const turnId of exchange.ids) mark.run(turnId, new Date().toISOString());
  }
  return answer(200, { schema: "BrainObservedV1", accepted, refused });
};

/** A member's items the cloud kept before this Mac was linked, moved in once as the PA's. One already here, or forgotten here, is skipped.
 * Each keeps the cloud's itemId and origin, so brain.changes never sends it back. */
const importItems = (database: DatabaseSync, input: Input): CommandResponse => {
  const { items } = input;
  const itemShape = (item: Input): boolean => only(item, ["itemId", "origin", "text", "topic", "priority", "projectFolder", "happenedAt", "learnedAt"]) && (item.itemId === undefined || text(item.itemId, 200)) && (item.origin === undefined || text(item.origin, 200)) && text(item.text, 4000) && (item.topic === undefined || typeof item.topic === "string" && item.topic.length <= 80)
    && ["high", "medium", "low"].includes(String(item.priority)) && (item.projectFolder === null || text(item.projectFolder, 1024)) && instant(item.happenedAt) !== undefined && (item.learnedAt === undefined || instant(item.learnedAt) !== undefined);
  if (!only(input, ["items"]) || !objects(items, 500) || !items.every(itemShape)) return invalid("Send 1 to 500 items, each with text, priority, projectFolder (null for Personal), happenedAt and an optional itemId, origin, topic and learnedAt.");
  if (modeOf(database, paAgentId) === "private") return answer(200, { schema: "BrainImportedV1", imported: 0, duplicates: 0, refused: items.map((_, index) => ({ index, code: "private" })) });
  let imported = 0, duplicates = 0;
  const refused: { index: number; code: string }[] = [];
  database.exec("BEGIN IMMEDIATE");
  try {
    items.forEach((item, index) => {
      const registered = item.projectFolder === null ? undefined : projectContaining(database, item.projectFolder as string);
      if (item.projectFolder !== null && registered === undefined) { refused.push({ index, code: "unknown_project" }); return; }
      const project = registered === undefined ? null : registeredMemoryKey(registered), hash = noteHash(item.text as string), at = instant(item.happenedAt)!;
      const syncId = (item.itemId as string | undefined) ?? null, origin = (item.origin as string | undefined) ?? "cloud";
      if (database.prepare("SELECT 1 FROM memory_items WHERE (text_hash = ? AND project IS ?) OR sync_item_id = ?").get(hash, project, syncId) !== undefined) { duplicates += 1; return; }
      const before = (database.prepare("SELECT coalesce(max(seq), 0) AS top FROM memory_changes").get() as { top: number }).top;
      database.prepare("INSERT INTO memory_items (text, priority, project, happened_at, learned_at, agent_ids_json, sources_json, origin, state, text_hash, topic, sync_item_id, sync_origin) VALUES (?, ?, ?, ?, ?, ?, ?, 'observer', 'active', ?, ?, ?, ?)")
        .run(item.text as string, item.priority as string, project, at, instant(item.learnedAt) ?? at, JSON.stringify([paAgentId]), JSON.stringify([{ agent: paAgentId, at, hash }]), hash, String(item.topic ?? ""), syncId, origin);
      database.prepare("UPDATE memory_changes SET origin = ? WHERE seq > ?").run(origin, before);
      imported += 1;
    });
    database.exec("COMMIT");
  } catch (error) { database.exec("ROLLBACK"); throw error; }
  if (imported > 0) projectionChanged(database);
  return answer(200, { schema: "BrainImportedV1", imported, duplicates, refused });
};

/** The only actions a cloud device may send. Anything else is refused, as off a phone's list. */
export const brainSync = (database: DatabaseSync, raw: string): CommandResponse => {
  let sent: { actionId?: unknown; operation?: unknown; input?: unknown } = {};
  try { sent = JSON.parse(raw) as typeof sent; } catch { /* refused below */ }
  const input = typeof sent.input === "object" && sent.input !== null && !Array.isArray(sent.input) ? sent.input as Input : undefined;
  if (input !== undefined && sent.actionId === "brain.changes" && sent.operation === "query") return changes(database, input);
  if (input !== undefined && sent.actionId === "brain.observe" && sent.operation === "commit") return input.source === "service" ? observeService(database, input) : observe(database, input);
  if (input !== undefined && sent.actionId === "brain.import" && sent.operation === "commit") return importItems(database, input);
  if (input !== undefined && sent.actionId === "brain.apply" && sent.operation === "commit") return brainApply(database, input);
  return answer(403, { error: "connect_local_only" });
};

