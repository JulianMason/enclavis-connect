import type { DatabaseSync } from "node:sqlite";

/*
 * When a use of a login or a program ends, triggers rewrite what Connect
 * stored for it (migrations v126 and v130), and secure_delete zeroes the old
 * bytes in the page. The write-ahead log still holds the earlier copy of each page until a
 * checkpoint, so Connect moves the log into the file and empties it.
 */
const forgotten = "SELECT 1 FROM invocations WHERE invocation_id = ? AND ((CASE WHEN json_valid(policy_context) THEN json_type(policy_context, '$.loginBinding') END) = 'object' OR (CASE WHEN json_valid(resource_address) THEN json_extract(resource_address, '$.schema') END) = 'ConductorAddressV1')";
const flushing = new WeakSet<DatabaseSync>();

const flush = (database: DatabaseSync, triesLeft: number): void => {
  if (!database.isOpen) { flushing.delete(database); return; }
  // A checkpoint cannot take pages an open transaction has not committed. It waits for the transaction to end.
  const busy = database.isTransaction || Number((database.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy?: number } | undefined)?.busy ?? 1) !== 0;
  if (busy && triesLeft > 0) { setTimeout(() => flush(database, triesLeft - 1), 200).unref(); return; }
  flushing.delete(database);
  if (busy) console.error(JSON.stringify({ event: "login_pages_flush_busy" }));
};

/** After a lifecycle move to an end state: empties the log if any moved call used or saved a login, or was a program. */
export const flushLoginPages = (database: DatabaseSync, invocationIds: readonly string[]): void => {
  if (flushing.has(database) || invocationIds.length === 0) return;
  const check = database.prepare(forgotten);
  if (!invocationIds.some((id) => check.get(id) !== undefined)) return;
  flushing.add(database);
  flush(database, 50);
};
