import type { DatabaseSync } from "node:sqlite";

/**
 * The next authority revision, across every kind of connection.
 *
 * One number covers models and tool sources together. A consumer that sees it
 * move knows something in Connections changed, and a plan bound to an older
 * number is stale whichever table the change landed in. Allocated inside the
 * same write as the row it stamps.
 */
const highestRevision = (db: DatabaseSync): number => {
  const highest = Number((db.prepare(
    "SELECT MAX(highest) AS highest FROM ("
    + " SELECT COALESCE(MAX(revision), 0) AS highest FROM model_connections"
    + " UNION ALL SELECT COALESCE(MAX(revision), 0) AS highest FROM tool_connections)",
  ).get() as { highest?: number }).highest ?? 0);
  if (!Number.isSafeInteger(highest)) throw new Error("connectd read an authority revision outside the safe integer range");
  return highest;
};

/** The revision every reader answers with, so one number describes the whole authority. */
export const currentAuthorityRevision = (db: DatabaseSync): number => highestRevision(db);

export const nextAuthorityRevision = (db: DatabaseSync): number => highestRevision(db) + 1;
