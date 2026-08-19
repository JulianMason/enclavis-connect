import type { DatabaseSync } from "node:sqlite";

/**
 * The next authority revision, across every kind of connection.
 *
 * One number covers models and tool sources together. A consumer that sees it
 * move knows something in Connections changed, and a plan bound to an older
 * number is stale whichever table the change landed in. Allocated inside the
 * same write as the row it stamps.
 */
const highestRevision = (db: DatabaseSync, settledOnly: boolean): number => {
  const where = settledOnly ? " WHERE lifecycle_state <> 'staging'" : "";
  const highest = Number((db.prepare(
    "SELECT MAX(highest) AS highest FROM ("
    + ` SELECT COALESCE(MAX(revision), 0) AS highest FROM model_connections${where}`
    + ` UNION ALL SELECT COALESCE(MAX(revision), 0) AS highest FROM tool_connections${where})`,
  ).get() as { highest?: number }).highest ?? 0);
  if (!Number.isSafeInteger(highest)) throw new Error("connectd read an authority revision outside the safe integer range");
  return highest;
};

/**
 * The revision every reader answers with, so one number describes the whole
 * authority.
 *
 * A staging row holds a number but is not part of the catalogue yet. Counting
 * it would move this number before the catalogue changed, and a reader holding
 * the old page would see no change and treat it as current. So only settled
 * rows are counted here.
 */
export const currentAuthorityRevision = (db: DatabaseSync): number => highestRevision(db, true);

/** Allocated over every row, staging included, so no live number is handed out twice. */
export const nextAuthorityRevision = (db: DatabaseSync): number => highestRevision(db, false) + 1;
