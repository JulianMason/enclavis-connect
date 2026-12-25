import type { DatabaseSync } from "node:sqlite";
import type { AgentAccess } from "../../agent-access/index.js";
import type { MemoryBackfillChoicesV1, MemoryChangeV1, MemoryItemV1, MemoryModeV1, MemoryReadQueryV1, MemoryReadV1, MemorySourcesV1 } from "../../contracts/memory-types.js";
import { cancelBackfill, pauseBackfill, resumeBackfill, startBackfill, startBackfillScan } from "../agents/memory-backfill-run.js";
import { readBackfill } from "../agents/memory-backfill-view.js";
import { projectNameOf } from "../agents/memory-project.js";
import { redactSecrets } from "../agents/memory-redact.js";
import { fingerprints, forgottenEvidence, identifierKeys, locationKeys, markErased, scrubQueuedEvidence, type FingerprintRow } from "../agents/memory-quality.js";
import { citedTurns, dropUncitedTurns, readKeptTurn } from "../agents/memory-turns.js";
import { importSession } from "../agents/session-import.js";
import { sharedSession, type SharedStage } from "../agents/shared-session.js";
import { sessionSettings, setSessionReading } from "../agents/session-settings.js";
import { memoryServable } from "../agents/memory-models.js";
import { memorySpentToday, observeTokens, reflectTokens } from "../agents/memory-runner.js";
import { memoryAgentId, syncDevice } from "../persistence/memory-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { agentLabelFor } from "../projection/agent-label.js";
import { setTrust, trustAmount, trustOn } from "../trust/trust-settings.js";
import { changeSource, readSourceProgress, readSources } from "./brain-sources.js";
import { sourceNeedsSeat } from "./memory-backfill-input.js";
import type { CommandResponse } from "./connection-commands.js";

type Row = { id: number; text: string; topic: string; priority: MemoryItemV1["priority"]; project: string | null; happened_at: string; learned_at: string; agent_ids_json: string; origin: MemoryItemV1["origin"]; sources_json: string; sync_item_id: string | null };

const two = (value: number): string => String(value).padStart(2, "0");
const localDay = (iso: string): string => { const at = new Date(iso); return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`; };
export const modeOf = (database: DatabaseSync, agentId: string): MemoryModeV1 => !trustOn(database, "memory_learn", { agentId }) ? "private" : trustOn(database, "memory_use", { agentId }) ? "on" : "learn_only";
const looseness: Readonly<Record<string, number>> = { private: 0, learn_only: 1, on: 2 };
/** Whether a memory.change sets a mode looser than the agent has now (private, then learn only, then on), or lets a source read more. */
export const loosensMemoryMode = (database: DatabaseSync, input: Readonly<Record<string, unknown>>): boolean =>
  input.op === "mode" && typeof input.agentId === "string" && (looseness[String(input.mode)] ?? 0) > looseness[modeOf(database, input.agentId)]! || sourceNeedsSeat(input);
const counted = (keys: readonly string[]): { key: string; count: number }[] => {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return [...counts].map(([key, count]) => ({ key, count }));
};
/* What went wrong, and that Brain tries again. While a pause is set the screen says when, so the cause stands alone. */
const problems: Readonly<Record<string, readonly [cause: string, again: string]>> = {
  unreadable_notes: ["Brain's model gave notes Connect could not read.", "Brain will try again."],
  no_model: ["No model with a known price passed Brain's check. Connect a model with a known price.", ""],
  unreachable: ["Brain could not reach its model.", "Brain will try again."],
  internal: ["Brain hit a problem inside Connect.", "Brain will try again."],
  status_401: ["Brain's model needs you to sign in again.", ""],
  status_403: ["Connect did not let Brain's call through. Check Pause and your limits.", ""],
  status_429: ["Brain's model is busy or past its limit.", "Brain will try again later."],
  spend_held: ["Brain stopped learning for today. Its next step costs more than what is left of today's spend.", "Brain starts again at midnight, or when you raise Daily spend in Brain settings."],
};
const problemOf = (kind: string, paused: boolean): string => {
  const [cause, again] = problems[kind] ?? [kind.startsWith("status_5") ? "Brain's model provider did not answer." : "Brain's model refused the call.", "Brain will try again later."];
  return paused || again === "" ? cause : `${cause} ${again}`;
};

/** Whether Brain's background work has a problem now, and until when it waits. */
const learningProblem = (database: DatabaseSync, now: Date): MemorySourcesV1["learning"] => {
  // SAFETY: the one row of memory_state.
  const state = database.prepare("SELECT backoff_until, last_error_kind FROM memory_state WHERE singleton = 1").get() as { backoff_until: string | null; last_error_kind: string | null };
  const pausedUntil = state.backoff_until !== null && state.backoff_until > now.toISOString() ? state.backoff_until : null;
  return { pausedUntil, problem: state.last_error_kind === null ? null : problemOf(state.last_error_kind, pausedUntil !== null) };
};

const readMemory = async (database: DatabaseSync, agents: AgentAccess, search: string | undefined, backfill: MemoryBackfillChoicesV1 | undefined): Promise<MemoryReadV1> => {
  const snapshot = await agents.snapshot({});
  // SQLite's lower() folds ASCII letters only, so the search folds case here, the same way for every script.
  const fold = (text: string): string => text.normalize("NFKC").toUpperCase().toLowerCase();
  const words = fold(search?.trim() ?? "");
  // SAFETY: the named columns of memory_items.
  const rows = (database.prepare("SELECT id, text, topic, priority, project, happened_at, learned_at, agent_ids_json, origin, sources_json, sync_item_id FROM memory_items WHERE state = 'active' ORDER BY happened_at DESC, id DESC").all() as Row[])
    .map(row => ({ ...row, text: redactSecrets(row.text), topic: redactSecrets(row.topic) }))
    .filter((row) => words === "" || fold(row.text).includes(words) || fold(row.topic).includes(words));
  const device = syncDevice(database);
  const items = rows.map((row): MemoryItemV1 => ({
    id: row.id, syncItemId: row.sync_item_id ?? `mac-${device}:${row.id}`,
    sources: citedTurns(row.sources_json).map(({ turnId, sessionId }) => ({ turnId, sessionId, locator: `turn://${sessionId}/${turnId}` })), text: row.text, topic: row.topic, priority: row.priority, project: row.project, projectLabel: row.project === null ? null : projectNameOf(database, row.project), happenedAt: row.happened_at, learnedAt: row.learned_at, day: localDay(row.happened_at),
    agents: (JSON.parse(row.agent_ids_json) as string[]).map((agentId) => ({ agentId, label: agentLabelFor(snapshot, agentId) })), origin: row.origin,
  }));
  const added = counted(items.flatMap((item) => item.agents.map((agent) => agent.agentId)));
  const attached = (database.prepare("SELECT DISTINCT agent_id FROM attachments WHERE lifecycle_state = 'attached'").all() as { agent_id: string }[]).map((row) => row.agent_id);
  // SAFETY: the one row of memory_state.
  const state = database.prepare("SELECT observer_model, reflector_model, chosen_observer, chosen_reflector FROM memory_state WHERE singleton = 1").get() as { observer_model: string | null; reflector_model: string | null; chosen_observer: string | null; chosen_reflector: string | null };
  const now = new Date();
  return {
    schema: "MemoryReadV1",
    sessionReading: sessionSettings(database),
    sources: readSources(database),
    items,
    days: counted(items.map((item) => item.day)).map(({ key, count }) => ({ day: key, count })),
    topics: counted(items.map((item) => item.topic)).map(({ key, count }) => ({ topic: key, count })).sort((left, right) => right.count - left.count || left.topic.localeCompare(right.topic)),
    agents: [...new Set([...attached, ...added.map((entry) => entry.key)])].filter((agentId) => agentId !== memoryAgentId).sort()
      .map((agentId) => ({ agentId, label: agentLabelFor(snapshot, agentId), mode: modeOf(database, agentId), added: added.find((entry) => entry.key === agentId)?.count ?? 0 })),
    spend: { limitCents: trustAmount(database, "memory_spend") ?? null, spentTodayCents: memorySpentToday(database, now) },
    learning: {
      observer: state.observer_model, reflector: state.reflector_model,
      chosen: { observer: state.chosen_observer, reflector: state.chosen_reflector },
      models: servableModels(database),
      ...learningProblem(database, now),
    },
    backfill: readBackfill(database, (agentId) => agentLabelFor(snapshot, agentId), reflectTokens, backfill),
    cloudSync: trustOn(database, "brain_cloud_sync"),
    cloudSyncedAt: (database.prepare("SELECT max(a.at) AS at FROM phone_actions a JOIN paired_devices d ON d.device_id = a.device_id WHERE d.kind = 'cloud' AND d.removed_at IS NULL AND a.operation = 'control:brain.changes' AND a.stage = 'answered' AND a.status = 200").get() as { at: string | null }).at,
  };
};

const servableModels = (database: DatabaseSync): string[] => [...new Set(memoryServable(database).map((row) => row.operationKey))].sort();

/* Erase matching copies too, including notes learned before fingerprints existed, and the turns only they cited. */
export const forget = (database: DatabaseSync, itemId: number | undefined): number => {
  database.exec("BEGIN IMMEDIATE");
  try {
    // SAFETY: named active item columns.
    const rows = database.prepare("SELECT id, project, topic, text, text_hash, sources_json FROM memory_items WHERE state = 'active'").all() as (FingerprintRow & { id: number; project: string | null; topic: string })[];
    const target = rows.find(row => row.id === itemId);
    const match = target && fingerprints(target);
    const erase = database.prepare("UPDATE memory_items SET text = '', topic = '', state = 'forgotten', sources_json = ? WHERE id = ?");
    let changed = 0;
    const cited: string[] = [];
    for (const row of rows) {
      if (itemId !== undefined && (!target || target.project !== null && row.project !== target.project)) continue;
      const lengths = new Set<number>();
      const keys = fingerprints(row, lengths);
      if (match && row.id !== itemId && ![...keys].some(key => match.has(key))) continue;
      for (const key of identifierKeys(`${row.topic} ${row.text}`)) keys.add(key);
      for (const key of locationKeys(row.text)) keys.add(key);
      cited.push(...citedTurns(row.sources_json).map((ref) => ref.turnId));
      erase.run(JSON.stringify([{ keys: [...keys], lengths: [...lengths] }]), row.id);
      changed++;
    }
    if (itemId !== undefined) dropUncitedTurns(database, cited);
    if (itemId === undefined) {
      database.prepare("DELETE FROM memory_kept_turns").run();
      // One forget_all change replaces every change before it, so a cloud copy erases all it holds.
      const marker = database.prepare("INSERT INTO memory_changes (item_id) VALUES (NULL)").run().lastInsertRowid;
      database.prepare("DELETE FROM memory_changes WHERE seq < ?").run(marker);
      database.prepare("DELETE FROM memory_turns").run();
      // An existing selection must not refill Brain after an explicit reset.
      database.prepare("UPDATE memory_backfill SET state = 'ready', finished_at = ? WHERE state IN ('running', 'paused')").run(new Date().toISOString());
    } else if (target) {
      const matches = forgottenEvidence(database, target.project);
      scrubQueuedEvidence(database, target.project, text => matches(text, true));
    }
    database.prepare("UPDATE memory_sessions SET snapshot_text = NULL, last_human_digest = NULL WHERE project IS NULL OR project = ? OR ? IS NULL").run(target?.project ?? null, target?.project ?? null);
    database.exec("COMMIT");
    if (itemId === undefined) markErased(database);
    return Number(changed);
  } catch (error) { database.exec("ROLLBACK"); throw error; }
};

/** Brain's page: what it knows, and the owner's forget, mode and model choices. The spend limit is a Trust change. */
export const handleMemory = async (path: string, raw: string, database: DatabaseSync | undefined, agents: AgentAccess): Promise<CommandResponse | undefined> => {
  if (path !== "/memory/read" && path !== "/memory/change" && path !== "/memory/sources") return undefined;
  if (database === undefined) return { status: 503, body: JSON.stringify({ error: "memory_unavailable" }) };
  if (path === "/memory/sources") return { status: 200, body: JSON.stringify({ schema: "MemorySourcesV1", learning: learningProblem(database, new Date()), sources: readSourceProgress(database) } satisfies MemorySourcesV1) };
  if (path === "/memory/read") {
    const query = JSON.parse(raw) as MemoryReadQueryV1;
    if (query.turnId !== undefined) {
      const turn = readKeptTurn(database, query.turnId);
      return turn ? { status: 200, body: JSON.stringify(turn) } : { status: 404, body: JSON.stringify({ error: "not_found", message: "Brain keeps no turn with this turnId. It was never kept, or it was forgotten." }) };
    }
    return { status: 200, body: JSON.stringify(await readMemory(database, agents, query.search, query.backfill)) };
  }
  // The spend limit arrives as a Trust change, so raising it takes the Connect window as any looser Trust choice does.
  const change = JSON.parse(raw) as Exclude<MemoryChangeV1, { readonly op: "spend" | "cloud_sync" }>;
  if (change.op === "shared_link" || change.op === "shared_read" || change.op === "shared_unlink") {
    // Opt-in local diagnosis: request-local stage only, fixed category, never history, IDs or errors.
    const diag = change.op === "shared_read" && process.env.ENCLAVIS_RESUME_DIAG === "1";
    let stage: SharedStage | undefined;
    try { return { status: 200, body: JSON.stringify(await sharedSession(database, change, undefined, diag ? (next) => { stage = next; } : undefined)) }; }
    catch {
      if (diag && stage) try { process.stderr.write(`enclavis-resume-diag shared_read 409 ${stage}\n`); } catch { /* never affect the response */ }
      return { status: 409, body: JSON.stringify({ error: "shared_session_unavailable" }) };
    }
  }
  // A backfill step asked for in the wrong state, such as pause when nothing runs, changes nothing.
  const moved = change.op === "backfill_scan" ? startBackfillScan(database, observeTokens) : change.op === "backfill_start" ? startBackfill(database, { projects: change.projects, agents: change.agents, from: change.from, to: change.to })
    : change.op === "backfill_pause" ? pauseBackfill(database) : change.op === "backfill_resume" ? resumeBackfill(database) : change.op === "backfill_cancel" ? cancelBackfill(database) : undefined;
  if (moved !== undefined) return moved ? { status: 200, body: JSON.stringify({ schema: "MemoryChangedV1" }) } : { status: 409, body: JSON.stringify({ error: "backfill_state" }) };
  if (change.op === "import") {
    const imported = await importSession(database, change);
    return imported.data ? { status: 200, body: JSON.stringify({ schema: "MemoryChangedV1", imported: imported.data }) } : { status: 409, body: JSON.stringify({ error: "import_refused", message: imported.error }) };
  }
  if (change.op === "sessions") {
    if (!setSessionReading(database, change.project, change.enabled)) return { status: 409, body: JSON.stringify({ error: "session_project_changed" }) };
    projectionChanged(database);
    return { status: 200, body: JSON.stringify({ schema: "MemoryChangedV1" }) };
  }
  if (change.op === "model") {
    const models = servableModels(database);
    const unknown = [change.observer, change.reflector].find((model) => model !== null && !models.includes(model));
    if (unknown !== undefined) return { status: 400, body: JSON.stringify({ error: "unknown_model", message: `Connect cannot serve the model ${unknown}. Pick one of the models Brain lists.` }) };
    // The pick runs again on Brain's next turn; a chosen model shows at once.
    database.prepare("UPDATE memory_state SET chosen_observer = ?, chosen_reflector = ?, observer_model = coalesce(?, observer_model), reflector_model = coalesce(?, reflector_model), catalogue_revision = NULL WHERE singleton = 1").run(change.observer, change.reflector, change.observer, change.reflector);
    projectionChanged(database);
    return { status: 200, body: JSON.stringify({ schema: "MemoryChangedV1" }) };
  }
  if (change.op === "source") return changeSource(database, change);
  if (change.op === "mode") {
    const at = new Date().toISOString();
    setTrust(database, `harness:${change.agentId}`, "memory_learn", change.mode !== "private", at);
    setTrust(database, `harness:${change.agentId}`, "memory_use", change.mode === "on", at);
    if (change.mode !== "on") database.prepare("UPDATE memory_sessions SET snapshot_text = NULL WHERE agent_id = ?").run(change.agentId);
    if (change.mode === "private") database.prepare("DELETE FROM memory_turns WHERE agent_id = ?").run(change.agentId);
    // Each synced item carries its agent's mode, so each one counts as changed.
    database.prepare("UPDATE memory_items SET id = id WHERE EXISTS (SELECT 1 FROM json_each(agent_ids_json) WHERE value = ?)").run(change.agentId);
    projectionChanged(database);
    return { status: 200, body: JSON.stringify({ schema: "MemoryChangedV1" }) };
  }
  if (change.op !== "forget_all" && (change.op !== "forget" || !Number.isSafeInteger(change.itemId))) return { status: 400, body: JSON.stringify({ error: "invalid_change" }) };
  const forgotten = forget(database, change.op === "forget" ? change.itemId : undefined);
  if (change.op === "forget" && forgotten === 0) return { status: 404, body: JSON.stringify({ error: "not_found" }) };
  return { status: 200, body: JSON.stringify({ schema: "MemoryChangedV1", forgotten }) };
};
