import type { DatabaseSync } from "node:sqlite";

const maximumSteps = 50;
const maximumStepBytes = 1024 * 1024;
const standIn = /exsec2_[0-9a-f]{64}_/g;
type StepRow = { readonly result_json: string | null; readonly sending: number; readonly attempts: number; readonly receipts_json: string };
type Receipt = { readonly fingerprint: string; readonly answer: unknown };

const stepRow = (db: DatabaseSync, invocationId: string, name: string): StepRow | undefined =>
  db.prepare("SELECT result_json, sending, attempts, receipts_json FROM built_tool_steps WHERE invocation_id = ? AND name = ?").get(invocationId, name) as StepRow | undefined;

/** A step's saved result, or a mark that it began with the tries it has had. A step that began and never sent anything may run again. */
export const readStep = (db: DatabaseSync, invocationId: string, name: string): { readonly done: boolean; readonly value?: unknown; readonly attempts: number } => {
  const saved = stepRow(db, invocationId, name);
  if (saved?.result_json != null) return { done: true, value: JSON.parse(saved.result_json) as unknown, attempts: saved.attempts };
  if (saved === undefined && (db.prepare("SELECT count(*) AS n FROM built_tool_steps WHERE invocation_id = ? AND name <> ''").get(invocationId) as { n: number }).n >= maximumSteps) throw new Error(`A run may have at most ${maximumSteps} steps.`);
  db.prepare("INSERT OR IGNORE INTO built_tool_steps (invocation_id, name, result_json, sending) VALUES (?, ?, NULL, 0)").run(invocationId, name);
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
  db.prepare("INSERT INTO built_tool_steps (invocation_id, name, result_json, sending) VALUES (?, ?, ?, 0) ON CONFLICT (invocation_id, name) DO UPDATE SET result_json = excluded.result_json").run(invocationId, name, text);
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

/** Marks a step as sending before its change goes out. */
export const markSending = (db: DatabaseSync, invocationId: string, name: string): void => { db.prepare("UPDATE built_tool_steps SET sending = 1 WHERE invocation_id = ? AND name = ?").run(invocationId, name); };

/**
 * Keeps the answer to a sent change and clears the sending mark in one
 * statement, so the answer and the mark never disagree. Keys in the answer
 * are kept out. An answer too large to keep leaves the mark: a stopped run then
 * settles as may have sent, and never sends again.
 */
export const saveReceipt = (db: DatabaseSync, invocationId: string, name: string, fingerprint: string, answer: unknown): void => {
  const text = JSON.stringify({ fingerprint, answer }).replace(standIn, "[sealed]");
  try { db.prepare("UPDATE built_tool_steps SET receipts_json = json_insert(receipts_json, '$[#]', json(?)), sending = 0 WHERE invocation_id = ? AND name = ?").run(text, invocationId, name); } catch { /* too large: the mark stays */ }
};

/** Marks every open step as sending before a change goes out. A change outside any step marks the whole run. */
export const markStepSending = (db: DatabaseSync, invocationId: string): void => {
  if (db.prepare("UPDATE built_tool_steps SET sending = 1 WHERE invocation_id = ? AND result_json IS NULL").run(invocationId).changes === 0) db.prepare("INSERT OR IGNORE INTO built_tool_steps (invocation_id, name, result_json, sending) VALUES (?, '', NULL, 1)").run(invocationId);
};

export const clearSteps = (db: DatabaseSync, invocationId: string): void => {
  db.prepare("DELETE FROM built_tool_steps WHERE invocation_id = ?").run(invocationId);
  db.prepare("DELETE FROM built_tool_stops WHERE invocation_id = ?").run(invocationId);
};

export const stopRun = (db: DatabaseSync, invocationId: string, at: string): void => { db.prepare("INSERT OR IGNORE INTO built_tool_stops (invocation_id, stopped_at) VALUES (?, ?)").run(invocationId, at); };
export const runStopped = (db: DatabaseSync, invocationId: string): boolean => db.prepare("SELECT 1 FROM built_tool_stops WHERE invocation_id = ?").get(invocationId) !== undefined;

/**
 * Runs a stopped daemon left in the middle that can go on: they saved steps
 * and no change was in flight. Each goes back to accepted so the same call
 * runs again and its saved steps return in place of running. A run with a
 * change in flight stays as it is and settles as effect unknown.
 */
export const takeResumableStepRuns = (db: DatabaseSync): readonly string[] => {
  const rows = db.prepare("SELECT DISTINCT s.invocation_id AS id FROM built_tool_steps s JOIN invocations i ON i.invocation_id = s.invocation_id WHERE i.lifecycle_state = 'dispatching' AND NOT EXISTS (SELECT 1 FROM built_tool_steps o WHERE o.invocation_id = s.invocation_id AND o.sending = 1 AND o.result_json IS NULL)").all() as Array<{ id: string }>;
  for (const { id } of rows) db.prepare("UPDATE invocations SET lifecycle_state = 'accepted' WHERE invocation_id = ? AND lifecycle_state = 'dispatching'").run(id);
  db.prepare("DELETE FROM built_tool_steps WHERE invocation_id NOT IN (SELECT invocation_id FROM invocations WHERE lifecycle_state IN ('accepted', 'dispatching'))").run();
  db.prepare("DELETE FROM built_tool_stops WHERE invocation_id NOT IN (SELECT invocation_id FROM invocations WHERE lifecycle_state IN ('accepted', 'dispatching', 'approval_pending'))").run();
  return rows.map((row) => row.id);
};
