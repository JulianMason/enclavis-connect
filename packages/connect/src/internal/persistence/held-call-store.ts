import type { DatabaseSync } from "node:sqlite";
import type { HeldCallV1, InvocationFailureReasonV1 } from "../../contracts/types.js";
import { settleInvocation } from "./invocation-store.js";

/** What a harness hears when the owner pressed Undo on its call. */
export const UNDONE_TEXT = "The owner cancelled this call in Connect, so it did not run.";

export const holdsSends = (db: DatabaseSync, connectionId: string): boolean =>
  db.prepare("SELECT 1 AS held FROM connections_holding_sends WHERE connection_id = ?").get(connectionId) !== undefined;

export const connectionsHoldingSends = (db: DatabaseSync): readonly string[] =>
  (db.prepare("SELECT connection_id FROM connections_holding_sends ORDER BY connection_id").all() as Array<{ connection_id: string }>).map((value) => value.connection_id);

export const setHoldsSends = (db: DatabaseSync, connectionId: string, on: boolean, at: string): void => {
  if (on) db.prepare("INSERT INTO connections_holding_sends (connection_id, set_at) VALUES (?, ?) ON CONFLICT (connection_id) DO NOTHING").run(connectionId, at);
  else db.prepare("DELETE FROM connections_holding_sends WHERE connection_id = ?").run(connectionId);
};

type Raw = { invocation_id: string; label: string; held_at: string; run_at: string };
const shown = (raw: Raw): HeldCallV1 => ({ invocationId: raw.invocation_id, label: raw.label, heldAt: raw.held_at, runAt: raw.run_at });

export const listHeldCalls = (db: DatabaseSync): readonly HeldCallV1[] =>
  (db.prepare("SELECT invocation_id, label, held_at, run_at FROM held_calls ORDER BY held_at").all() as Raw[]).map(shown);

/** One hold per call: holding it again keeps the first window. */
export const holdCall = (db: DatabaseSync, call: HeldCallV1): HeldCallV1 => {
  db.prepare("INSERT INTO held_calls (invocation_id, label, held_at, run_at) VALUES (?, ?, ?, ?) ON CONFLICT (invocation_id) DO NOTHING").run(call.invocationId, call.label, call.heldAt, call.runAt);
  return shown(db.prepare("SELECT invocation_id, label, held_at, run_at FROM held_calls WHERE invocation_id = ?").get(call.invocationId) as Raw);
};

export const callHeld = (db: DatabaseSync, invocationId: string): boolean =>
  db.prepare("SELECT 1 AS held FROM held_calls WHERE invocation_id = ?").get(invocationId) !== undefined;

/** True for the one caller that took the hold away, so only one of run, Undo and pause wins. */
export const releaseHeldCall = (db: DatabaseSync, invocationId: string): boolean =>
  Number(db.prepare("DELETE FROM held_calls WHERE invocation_id = ?").run(invocationId).changes) === 1;

/** Ends a waiting call without running it. True only when this ended it. */
export const endHeldCall = (db: DatabaseSync, invocationId: string, reason: InvocationFailureReasonV1, message: string, at: string): boolean => {
  db.exec("BEGIN IMMEDIATE");
  try {
    const won = releaseHeldCall(db, invocationId);
    if (won) settleInvocation(db, { schema: "InvocationResultV1", status: "failed", invocationId, reason, message }, at);
    db.exec("COMMIT");
    return won;
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
};

/** Held calls one harness request started, from its attachment since the request arrived. */
export const heldCallsSince = (db: DatabaseSync, attachmentId: string, since: string): readonly string[] =>
  (db.prepare("SELECT held_calls.invocation_id FROM held_calls JOIN invocations ON invocations.invocation_id = held_calls.invocation_id WHERE invocations.attachment_id = ? AND invocations.created_at >= ?").all(attachmentId, since) as Array<{ invocation_id: string }>).map((value) => value.invocation_id);
