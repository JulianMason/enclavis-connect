import type { DatabaseSync } from "node:sqlite";

let made = 0;

/**
 * Counts this connection's writes of the kinds named, such as "INSERT ON invocations"
 * or "UPDATE OF label ON tool_connections", as SQLite makes them. A temporary trigger
 * calls back into this process, so reading the count runs no SQL. The daemon's one
 * connection is the only writer, so the count sees every write.
 */
export const writeCounter = (database: DatabaseSync, writes: readonly string[]): (() => number) => {
  let count = 0;
  made += 1;
  const name = `connect_writes_${made}`;
  database.function(name, () => { count += 1; return null; });
  writes.forEach((write, index) => database.exec(`CREATE TEMP TRIGGER ${name}_${index} AFTER ${write} BEGIN SELECT ${name}(); END`));
  return () => count;
};
