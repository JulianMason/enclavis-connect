import type { DatabaseSync } from "node:sqlite";

/* A run may take as many steps as it needs; what it keeps for them is bounded by size. Each step counts its key besides what it saved. */
const maximumRunBytes = 64 * 1024 * 1024;
const stepRowBytes = 256;
const maximumStepBytes = 1024 * 1024;
const standIn = /exsec2_[0-9a-f]{64}_/g;
type StepRow = { readonly result_json: string | null; readonly sending: number; readonly attempts: number; readonly receipts_json: string };
type Receipt = { readonly fingerprint: string; readonly answer: unknown };

/*
 * What each run keeps, summed once from its rows and then kept current by
 * each write, so a new step costs the same at the ten thousandth as at the first.
 */
const keptBytes = new WeakMap<DatabaseSync, Map<string, number>>();
const rowBytes = (db: DatabaseSync, invocationId: string, name: string): number =>
  (db.prepare("SELECT ? + length(CAST(name AS BLOB)) + coalesce(length(CAST(result_json AS BLOB)), 0) + length(CAST(receipts_json AS BLOB)) AS n FROM built_tool_steps WHERE invocation_id = ? AND name = ?").get(stepRowBytes, invocationId, name) as { n: number } | undefined)?.n ?? 0;
const runBytes = (db: DatabaseSync, invocationId: string): number => {
  const runs = keptBytes.get(db) ?? new Map<string, number>();
  keptBytes.set(db, runs);
  const known = runs.get(invocationId);
  if (known !== undefined) return known;
  const summed = (db.prepare("SELECT coalesce(sum(? + length(CAST(name AS BLOB)) + coalesce(length(CAST(result_json AS BLOB)), 0) + length(CAST(receipts_json AS BLOB))), 0) AS n FROM built_tool_steps WHERE invocation_id = ?").get(stepRowBytes, invocationId) as { n: number }).n;
  runs.set(invocationId, summed);
  return summed;
};
/** Runs one write to a step's row and moves the run's total by what the row grew. A run not yet summed is summed when next needed. */
const changing = (db: DatabaseSync, invocationId: string, name: string, write: () => unknown): void => {
  const runs = keptBytes.get(db);
  if (runs?.has(invocationId) !== true) { write(); return; }
  const before = rowBytes(db, invocationId, name);
  write();
  runs.set(invocationId, runs.get(invocationId)! - before + rowBytes(db, invocationId, name));
};

const stepRow = (db: DatabaseSync, invocationId: string, name: string): StepRow | undefined =>
  db.prepare("SELECT result_json, sending, attempts, receipts_json FROM built_tool_steps WHERE invocation_id = ? AND name = ?").get(invocationId, name) as StepRow | undefined;

/** A step's saved result, or a mark that it began with the tries it has had. A step that began and never sent anything may run again. */
export const readStep = (db: DatabaseSync, invocationId: string, name: string): { readonly done: boolean; readonly value?: unknown; readonly attempts: number } => {
  const saved = stepRow(db, invocationId, name);
  if (saved?.result_json != null) return { done: true, value: JSON.parse(saved.result_json) as unknown, attempts: saved.attempts };
  if (saved === undefined && runBytes(db, invocationId) >= maximumRunBytes) throw new Error("A run may keep at most 64 MiB for its steps. Save only what the next steps need.");
  changing(db, invocationId, name, () => db.prepare("INSERT OR IGNORE INTO built_tool_steps (invocation_id, name, result_json, sending) VALUES (?, ?, NULL, 0)").run(invocationId, name));
  return { done: false, attempts: saved?.attempts ?? 0 };
};

/** Saves when the next try of a step may start, so a wait between tries outlasts a restart. */
export const saveNextTry = (db: DatabaseSync, invocationId: string, name: string, at: number): void => { db.prepare("UPDATE built_tool_steps SET next_try_at = ? WHERE invocation_id = ? AND name = ? AND result_json IS NULL").run(at, invocationId, name); };
export const nextTryAt = (db: DatabaseSync, invocationId: string, name: string): number | undefined => (db.prepare("SELECT next_try_at FROM built_tool_steps WHERE invocation_id = ? AND name = ?").get(invocationId, name) as { next_try_at: number | null } | undefined)?.next_try_at ?? undefined;

/** Counts one more try of a step. A try is refused when a change from an earlier one may have gone out with no answer saved. */
export const beginAttempt = (db: DatabaseSync, invocationId: string, name: string): number | string => {
  const row = db.prepare("UPDATE built_tool_steps SET attempts = attempts + 1, next_try_at = NULL WHERE invocation_id = ? AND name = ? AND result_json IS NULL AND sending = 0 AND attempts < 100 RETURNING attempts").get(invocationId, name) as { attempts: number } | undefined;
  return row?.attempts ?? `The step ${name} may have sent a change with no answer, so Connect does not try it again.`;
};

export const stepSending = (db: DatabaseSync, invocationId: string, name: string): boolean => stepRow(db, invocationId, name)?.sending === 1;

/** Saves a finished step. Keys never reach the database: a result holding a stand in is refused. */
export const saveStep = (db: DatabaseSync, invocationId: string, name: string, value: unknown): string | undefined => {
  const text = JSON.stringify(value === undefined ? null : value);
  if (text === undefined) return "A step result must be JSON.";
  if (Buffer.byteLength(text, "utf8") > maximumStepBytes) return "A step result may be at most 1 MiB. Save only what the next steps need.";
  if (new RegExp(standIn.source).test(text)) return "A step result cannot hold a key. Save only what the next steps need, without the key.";
  changing(db, invocationId, name, () => db.prepare("INSERT INTO built_tool_steps (invocation_id, name, result_json, sending) VALUES (?, ?, ?, 0) ON CONFLICT (invocation_id, name) DO UPDATE SET result_json = excluded.result_json").run(invocationId, name, text));
  return undefined;
};

/**
 * The answer an earlier try or run got for the n-th change of this step, if
 * it sent the same change. A different change at the same place is refused:
 * the step must send the same changes in the same order when it runs again.
 */
export const savedReceipt = (db: DatabaseSync, invocationId: string, name: string, index: number, fingerprint: string): { readonly answer: unknown } | string | undefined => {
  const receipts = JSON.parse(stepRow(db, invocationId, name)?.receipts_json ?? "[]") as Receipt[];
  const receipt = receipts[index];
  if (receipt === undefined) return undefined;
  return receipt.fingerprint === fingerprint ? { answer: receipt.answer } : `The step ${name} already sent a different change at this point, so Connect does not send this one.`;
};

/** One open send per step: a parallel reply must not clear another send's crash guard. */
export const markSending = (db: DatabaseSync, invocationId: string, name: string): void => {
  if (!db.prepare("UPDATE built_tool_steps SET sending = 1 WHERE invocation_id = ? AND name = ? AND sending = 0 AND result_json IS NULL").run(invocationId, name).changes)
    throw Object.assign(new Error("Wait for the previous change in this step to finish before sending another."), { name: "ConnectRefusal" });
};

/**
 * Keeps the answer to a sent change and clears the sending mark in one
 * statement, so the answer and the mark never disagree. Keys in the answer
 * are kept out. An answer too large to keep leaves the mark: a stopped run then
 * settles as may have sent, and never sends again.
 */
export const saveReceipt = (db: DatabaseSync, invocationId: string, name: string, fingerprint: string, answer: unknown): void => {
  const text = JSON.stringify({ fingerprint, answer }).replace(standIn, "[sealed]");
  try { changing(db, invocationId, name, () => db.prepare("UPDATE built_tool_steps SET receipts_json = json_insert(receipts_json, '$[#]', json(?)), sending = 0 WHERE invocation_id = ? AND name = ?").run(text, invocationId, name)); } catch { /* too large: the mark stays */ }
};

/** An effect outside a receipted step makes replay of the whole run unsafe. A later step cannot clear this marker. */
export const markStepSending = (db: DatabaseSync, invocationId: string): void => {
  changing(db, invocationId, "", () => db.prepare("INSERT INTO built_tool_steps (invocation_id, name, result_json, sending) VALUES (?, '', NULL, 1) ON CONFLICT(invocation_id, name) DO UPDATE SET result_json = NULL, sending = 1").run(invocationId));
};

/** Keep the actual replies to earlier writes, even if a later send lost its answer.
 * A terminal invocation is never a candidate for step recovery. */
const keepReceipt = `receipts_json <> '[]' AND EXISTS (
  SELECT 1 FROM invocations i WHERE i.invocation_id = built_tool_steps.invocation_id
    AND i.lifecycle_state IN ('failed', 'effect_unknown')
    AND coalesce(i.parent_invocation_id, i.invocation_id) IN (SELECT invocation_id FROM schedule_runs WHERE invocation_id IS NOT NULL))`;

export const clearSteps = (db: DatabaseSync, invocationId: string): void => {
  keptBytes.get(db)?.delete(invocationId);
  if (!db.prepare("SELECT 1 FROM built_tool_steps WHERE invocation_id = ? UNION ALL SELECT 1 FROM built_tool_stops WHERE invocation_id = ? LIMIT 1").get(invocationId, invocationId)) return;
  db.prepare(`DELETE FROM built_tool_steps WHERE invocation_id = ? AND NOT (${keepReceipt})`).run(invocationId);
  db.prepare("DELETE FROM built_tool_stops WHERE invocation_id = ?").run(invocationId);
};

export const stopRun = (db: DatabaseSync, invocationId: string, at: string): void => { db.prepare("INSERT OR IGNORE INTO built_tool_stops (invocation_id, stopped_at) VALUES (?, ?)").run(invocationId, at); };
export const runStopped = (db: DatabaseSync, invocationId: string): boolean => db.prepare("SELECT 1 FROM built_tool_stops WHERE invocation_id = ?").get(invocationId) !== undefined;

/** Finish cleanup if the previous owner stopped between settlement and cleanup. */
export const dropFinishedStepRows = (db: DatabaseSync): void => {
  db.prepare(`DELETE FROM built_tool_steps WHERE invocation_id NOT IN (SELECT invocation_id FROM invocations WHERE lifecycle_state IN ('accepted', 'dispatching')) AND NOT (${keepReceipt})`).run();
  keptBytes.delete(db);
  db.prepare("DELETE FROM built_tool_stops WHERE invocation_id NOT IN (SELECT invocation_id FROM invocations WHERE lifecycle_state IN ('accepted', 'dispatching', 'approval_pending'))").run();
};
