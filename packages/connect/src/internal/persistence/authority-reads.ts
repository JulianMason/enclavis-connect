import type { DatabaseSync } from "node:sqlite";
import { writeCounter } from "./write-counter.js";

const authorityWrites = ["attachments", "attachment_repairs", "harness_tokens"].flatMap((table) => ["INSERT", "UPDATE", "DELETE"].map((write) => `${write} ON ${table}`));
const counters = new WeakMap<DatabaseSync, () => number>();

/**
 * Keeps one read of who may call Connect until an attachment, an attachment repair or a
 * harness token is next written, so a stream can ask on every chunk without asking SQLite.
 * A read made inside an open transaction is not kept: that transaction may still roll back.
 */
export const readUntilAuthorityWrite = <T>(database: DatabaseSync, read: () => T): (() => T) => {
  let seen: number | undefined;
  let kept: T;
  return () => {
    if (database.isTransaction) return read();
    let writes = counters.get(database);
    if (writes === undefined) { writes = writeCounter(database, authorityWrites); counters.set(database, writes); }
    const count = writes();
    if (seen === count) return kept;
    kept = read();
    seen = count;
    return kept;
  };
};
