import type { DatabaseSync } from "node:sqlite";
import type { MemoryBackfillChoicesV1 } from "../../contracts/memory-types.js";
import { memoryLearningSince, memorySpentSince, sha256 } from "../persistence/memory-store.js";
import { trustOn } from "../trust/trust-settings.js";
import { pastHomes } from "./memory-backfill-read.js";
import { batchesOf, notLive, pastProject, readPastSource, scanPastHistory, sourceRevision, turnTokens } from "./memory-backfill-scan.js";
import { redactSecrets } from "./memory-redact.js";
import type { ObserveTurns } from "./memory-runner.js";
import { turnIdOf } from "./memory-turns.js";

export type BackfillState = "none" | "scanning" | "ready" | "running" | "paused" | "done";
type Source = { source_key: string; kind: "session" | "notes"; agent_id: string; locator: string; session_hash: string | null; folder: string | null; project: string | null; done_at: string | null; last_at: string; turns: number; tokens: number; size: number };

/** The time one runner pass gives the backfill before live work gets its turn again. A slice of time, not a count. */
const sliceMs = 45_000;

/** Sources the owner picked: by project, agent and the time of their last message or change. Left out sessions never count. */
export const pickedWhere = `skip IS NULL AND EXISTS (SELECT 1 FROM (SELECT ? AS picked)
  WHERE agent_id IN (SELECT value FROM json_each(picked, '$.agents'))
    AND EXISTS (SELECT 1 FROM json_each(picked, '$.projects') WHERE value IS project)
    AND (json_extract(picked, '$.from') IS NULL OR last_at >= json_extract(picked, '$.from'))
    AND (json_extract(picked, '$.to') IS NULL OR last_at <= json_extract(picked, '$.to')))`;

export const backfillRow = (database: DatabaseSync): { state: BackfillState; choices_json: string | null; scanned_at: string | null; started_at: string | null; finished_at: string | null; spent_cents: number } =>
  // SAFETY: the one row of memory_backfill with the named columns.
  database.prepare("SELECT state, choices_json, scanned_at, started_at, finished_at, spent_cents FROM memory_backfill WHERE singleton = 1").get() as ReturnType<typeof backfillRow>;
const moveState = (database: DatabaseSync, from: readonly BackfillState[], to: BackfillState, extra = "", ...values: (string | null)[]): boolean =>
  // SAFETY: the states are fixed words of this file, never input.
  Number(database.prepare(`UPDATE memory_backfill SET state = '${to}'${extra} WHERE singleton = 1 AND state IN (${from.map((state) => `'${state}'`).join(", ")})`).run(...values).changes) === 1;

export const backfillRunning = (database: DatabaseSync): boolean => backfillRow(database).state === "running";

/** A scan the daemon stopped in the middle is over; what it already found stays. A running backfill goes on where it was. */
export const recoverBackfill = (database: DatabaseSync): void => {
  database.prepare("UPDATE memory_backfill SET state = CASE WHEN EXISTS (SELECT 1 FROM memory_backfill_sources) THEN 'ready' ELSE 'none' END WHERE singleton = 1 AND state = 'scanning'").run();
};

let scanning = false;
/** Finds past history in the background. Counts, times, projects and agent names only; no text is kept or sent. */
export const startBackfillScan = (database: DatabaseSync, batchTokens: number): boolean => {
  if (scanning || !moveState(database, ["none", "ready", "done"], "scanning")) return false;
  scanning = true;
  void scanPastHistory(database, pastHomes(), batchTokens).then(({ unreadable }) => {
    moveState(database, ["scanning"], "ready", ", scanned_at = ?", new Date().toISOString());
    // SAFETY: one aggregate row.
    const found = database.prepare("SELECT count(*) AS sources, coalesce(sum(skip IS NOT NULL), 0) AS skipped FROM memory_backfill_sources").get() as { sources: number; skipped: number };
    console.error(JSON.stringify({ event: "memory_backfill_scanned", sources: Number(found.sources), skipped: Number(found.skipped), unreadable }));
  }, (error: unknown) => {
    recoverBackfill(database);
    // The error's name only: a message may hold a path or a line of history.
    console.error(JSON.stringify({ event: "memory_backfill_scan_failed", error: error instanceof Error ? error.name : typeof error }));
  }).finally(() => { scanning = false; });
  return true;
};

/**
 * Starts or restarts learning from the picked history. Parts read before are not read again, so
 * the run is the picked parts still waiting, and its count and spend start from nothing. A run
 * with nothing waiting is done at once.
 */
export const startBackfill = (database: DatabaseSync, choices: MemoryBackfillChoicesV1): boolean => {
  const picked = JSON.stringify(choices);
  const at = new Date().toISOString();
  database.exec("BEGIN IMMEDIATE");
  try {
    const moved = moveState(database, ["ready", "done"], "running", ", choices_json = ?, started_at = ?, finished_at = NULL, spent_cents = 0", picked, at);
    if (moved) {
      database.prepare(`UPDATE memory_backfill_sources SET in_run = coalesce(state = 'waiting' AND ${pickedWhere}, 0)`).run(picked);
      if (database.prepare("SELECT 1 FROM memory_backfill_sources WHERE in_run = 1").get() === undefined) moveState(database, ["running"], "done", ", finished_at = ?", at);
    }
    database.exec("COMMIT");
    return moved;
  } catch (error) { try { database.exec("ROLLBACK"); } catch { /* already ended */ } throw error; }
};
export const pauseBackfill = (database: DatabaseSync): boolean => moveState(database, ["running"], "paused");
export const resumeBackfill = (database: DatabaseSync): boolean => moveState(database, ["paused"], "running");
/** Stops for good. Everything learned so far stays, and so does how far each part was read. */
export const cancelBackfill = (database: DatabaseSync): boolean => moveState(database, ["running", "paused"], "ready", ", finished_at = ?", new Date().toISOString());

/**
 * Feeds picked past history to the observer, newest source first and each source in its own
 * order, one batch at a time, while the owner's daily limit allows and this pass has time.
 * Each batch's notes and its progress are kept in one step, so a restart, pause or cancel
 * never reads a batch twice. The same redactor as live capture runs on every turn first.
 */
export const runBackfill = async (database: DatabaseSync, observe: ObserveTurns, canSpend: () => boolean, batchTokens: number): Promise<void> => {
  const started = performance.now();
  const going = (): boolean => backfillRunning(database) && canSpend() && performance.now() - started < sliceMs;
  while (going()) {
    const { choices_json: choices, started_at: startedAt } = backfillRow(database);
    // SAFETY: the named columns of memory_backfill_sources.
    const waiting = database.prepare(`SELECT source_key, kind, agent_id, locator, session_hash, folder, project, done_at, last_at, turns, tokens, size FROM memory_backfill_sources WHERE state = 'waiting' AND in_run = 1 AND ${pickedWhere} ORDER BY last_at DESC, source_key`).all(choices) as Source[];
    if (!waiting.length) { moveState(database, ["running"], "done", ", finished_at = ?", new Date().toISOString()); return; }
    const source = waiting.find(row => trustOn(database, "memory_learn", { agentId: row.agent_id }));
    // Disabled sources still belong to the approved run. Keep their progress for resume.
    if (!source) { pauseBackfill(database); return; }
    const since = memoryLearningSince(database, source.agent_id);
    if (since === undefined) return;
    const unchanged = () => source.size >= 0 && sourceRevision(source.locator, source.folder ?? undefined, source.agent_id) === source.size
      && pastProject(database, source.folder ?? undefined) === source.project;
    const rescan = () => {
      database.prepare("UPDATE memory_backfill_sources SET size = -1 WHERE source_key = ?").run(source.source_key);
      moveState(database, ["running"], "ready");
    };
    if (!unchanged() || source.kind === "session" && !source.session_hash) return rescan();
    const past = await readPastSource({ kind: source.kind, agentId: source.agent_id, locator: source.locator, folder: source.folder ?? undefined, general: source.kind === "notes" && source.folder === null });
    const eligible = () => source.kind === "notes" ? past.turns : notLive(database, source.session_hash ?? undefined, past.turns, source.agent_id, source.project);
    const left = eligible();
    const current = () => {
      const run = backfillRow(database);
      return run.state === "running" && run.started_at === startedAt && run.choices_json === choices
        && memoryLearningSince(database, source.agent_id) === since && unchanged()
        && eligible().length === left.length;
    };
    if (!going() || backfillRow(database).started_at !== startedAt || memoryLearningSince(database, source.agent_id) !== since) return;
    // Never extend the approved preview with newer messages.
    if (past.helper || past.moved || (past.folder ?? null) !== source.folder || !unchanged()
      || (past.sessionId === undefined ? null : sha256(past.sessionId)) !== source.session_hash
      || !past.marked && left.length > 0 && (left.length !== source.turns || left.at(-1)?.at !== source.last_at
        || left.reduce((total, turn) => total + turnTokens(turn), 0) !== source.tokens)) return rescan();
    if (past.marked || left.length === 0) {
      database.prepare("UPDATE memory_backfill_sources SET skip = ?, state = 'done' WHERE source_key = ?").run(past.marked ? "marked" : "live", source.source_key);
      continue;
    }
    for (const batch of batchesOf(left.filter((turn) => source.done_at === null || turn.at > source.done_at), batchTokens)) {
      if (!going() || !current()) return;
      const last = batch.at(-1)!.at;
      const askedAt = new Date().toISOString();
      let advanced = false;
      try {
        const sessionId = source.session_hash ?? sha256(source.source_key);
        await observe(batch.map((turn) => ({ at: turn.at, agentId: source.agent_id, canCorrect: source.kind === "session", sessionId, turnId: turnIdOf(sessionId, turn.at, turn.user, turn.assistant),
          user: redactSecrets(turn.user), assistant: redactSecrets(turn.assistant) })), source.project, () => {
          database.prepare("UPDATE memory_backfill_sources SET done_at = ?, done_tokens = done_tokens + ? WHERE source_key = ?").run(last, batch.reduce((sum, turn) => sum + turnTokens(turn), 0), source.source_key);
          advanced = true;
        }, current, [source.source_key, startedAt, source.size, source.done_at]);
      } finally {
        database.prepare("UPDATE memory_backfill SET spent_cents = spent_cents + ? WHERE singleton = 1 AND started_at IS ?").run(memorySpentSince(database, askedAt), startedAt);
      }
      if (!advanced) return;
    }
    if (!current()) return;
    database.prepare("UPDATE memory_backfill_sources SET state = 'done' WHERE source_key = ?").run(source.source_key);
    await new Promise((next) => setImmediate(next));
  }
};
