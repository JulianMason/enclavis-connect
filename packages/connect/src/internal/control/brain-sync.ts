/*
 * Brain sync with the Enclavis team cloud, a paired device of kind cloud. The cloud pulls Brain's
 * changes by cursor, sends the Enclavis PA's turns as evidence, and moves a member's items in once
 * when the member links this Mac. Connect stays the only writer of what it learns. An item from a
 * private agent, or with no project (Personal), never leaves this Mac.
 */
import type { DatabaseSync } from "node:sqlite";
import { currentMemoryProject, projectNameOf, registeredMemoryFolder, registeredMemoryKey } from "../agents/memory-project.js";
import { forgottenEvidence, noteHash, remainingEvidence, retiredEvidence } from "../agents/memory-quality.js";
import { redactSecrets } from "../agents/memory-redact.js";
import { keepMemoryTurn, memoryLearningSince, sha256 } from "../persistence/memory-store.js";
import { projectContaining } from "../persistence/project-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import type { CommandResponse } from "./connection-commands.js";
import { observeService } from "./brain-sources.js";
import { modeOf } from "./memory-commands.js";

type Input = Readonly<Record<string, unknown>>;
type Row = { seq: number; item_id: number | null; id: number | null; text: string; topic: string; priority: string; project: string | null; happened_at: string; learned_at: string; agent_ids_json: string; origin: string; state: string };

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
  const top = (database.prepare("SELECT coalesce(max(seq), 0) AS top FROM memory_changes").get() as { top: number }).top;
  const from = after === null ? 0 : /^\d{1,15}$/.test(after) ? Number(after) : Number.NaN;
  const reset = !(from <= top);
  const start = reset ? 0 : from;
  // SAFETY: the change rows with their item's named columns, null where the item is gone.
  const rows = database.prepare("SELECT c.seq, c.item_id, i.id, i.text, i.topic, i.priority, i.project, i.happened_at, i.learned_at, i.agent_ids_json, i.origin, i.state FROM memory_changes c LEFT JOIN memory_items i ON i.id = c.item_id WHERE c.seq > ? ORDER BY c.seq LIMIT ?").all(start, limit as number) as Row[];
  const modes = new Map<string, string>();
  const mode = (agentId: string): string => { if (!modes.has(agentId)) modes.set(agentId, modeOf(database, agentId)); return modes.get(agentId)!; };
  const identity = (database.prepare("SELECT installation_identity FROM connect_installation WHERE singleton = 1").get() as { installation_identity: string }).installation_identity;
  const itemId = (id: number): string => `mac-${sha256(identity).slice(0, 16)}:${id}`;
  const listed = rows.flatMap((row) => {
    if (row.item_id === null) return [{ seq: row.seq, op: "forget_all" }];
    const forget = [{ seq: row.seq, op: "forget", itemId: itemId(row.item_id) }];
    if (row.id === null) return forget;
    // A Personal item (no project) is never sent, not even as a forget.
    if (row.project === null) return [];
    const agents = JSON.parse(row.agent_ids_json) as string[];
    // A forgotten item, or one from a private agent, is a forget, so the cloud erases any copy it holds.
    if (row.state !== "active" || agents.some((agentId) => mode(agentId) === "private")) return forget;
    return [{ seq: row.seq, op: "upsert", item: {
      itemId: itemId(row.id), text: redactSecrets(row.text), topic: redactSecrets(row.topic), priority: row.priority, project: row.project,
      projectFolder: registeredMemoryFolder(row.project) ?? null, projectLabel: projectNameOf(database, row.project), happenedAt: row.happened_at, learnedAt: row.learned_at, agents, origin: row.origin,
    } }];
  });
  const cursor = rows.at(-1)?.seq ?? start;
  const more = database.prepare("SELECT 1 FROM memory_changes WHERE seq > ? LIMIT 1").get(cursor) !== undefined;
  const known = database.prepare("SELECT agent_id FROM attachments WHERE lifecycle_state = 'attached' UNION SELECT DISTINCT value FROM memory_items, json_each(agent_ids_json) WHERE state = 'active' UNION SELECT ?").all(paAgentId) as { agent_id: string }[];
  // SAFETY: the one row of memory_state.
  const learning = database.prepare("SELECT observer_model AS observer, reflector_model AS reflector FROM memory_state WHERE singleton = 1").get() as { observer: string | null; reflector: string | null };
  return answer(200, { schema: "BrainChangesV1", cursor: String(cursor), reset: after !== null && reset, more, changes: listed, modes: known.map(({ agent_id }) => ({ agentId: agent_id, mode: mode(agent_id) })), learning: { observer: learning.observer, reflector: learning.reflector } });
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

/** A member's items the cloud kept before this Mac was linked, moved in once as the PA's. One already here, or forgotten here, is skipped. */
const importItems = (database: DatabaseSync, input: Input): CommandResponse => {
  const { items } = input;
  const itemShape = (item: Input): boolean => only(item, ["text", "topic", "priority", "projectFolder", "happenedAt", "learnedAt"]) && text(item.text, 4000) && (item.topic === undefined || typeof item.topic === "string" && item.topic.length <= 80)
    && ["high", "medium", "low"].includes(String(item.priority)) && (item.projectFolder === null || text(item.projectFolder, 1024)) && instant(item.happenedAt) !== undefined && (item.learnedAt === undefined || instant(item.learnedAt) !== undefined);
  if (!only(input, ["items"]) || !objects(items, 500) || !items.every(itemShape)) return invalid("Send 1 to 500 items, each with text, priority, projectFolder (null for Personal), happenedAt and an optional topic and learnedAt.");
  if (modeOf(database, paAgentId) === "private") return answer(200, { schema: "BrainImportedV1", imported: 0, duplicates: 0, refused: items.map((_, index) => ({ index, code: "private" })) });
  let imported = 0, duplicates = 0;
  const refused: { index: number; code: string }[] = [];
  database.exec("BEGIN IMMEDIATE");
  try {
    items.forEach((item, index) => {
      const registered = item.projectFolder === null ? undefined : projectContaining(database, item.projectFolder as string);
      if (item.projectFolder !== null && registered === undefined) { refused.push({ index, code: "unknown_project" }); return; }
      const project = registered === undefined ? null : registeredMemoryKey(registered), hash = noteHash(item.text as string), at = instant(item.happenedAt)!;
      if (database.prepare("SELECT 1 FROM memory_items WHERE text_hash = ? AND project IS ?").get(hash, project) !== undefined) { duplicates += 1; return; }
      database.prepare("INSERT INTO memory_items (text, priority, project, happened_at, learned_at, agent_ids_json, sources_json, origin, state, text_hash, topic) VALUES (?, ?, ?, ?, ?, ?, ?, 'observer', 'active', ?, ?)")
        .run(item.text as string, item.priority as string, project, at, instant(item.learnedAt) ?? at, JSON.stringify([paAgentId]), JSON.stringify([{ agent: paAgentId, at, hash }]), hash, String(item.topic ?? ""));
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
  return answer(403, { error: "connect_local_only" });
};

