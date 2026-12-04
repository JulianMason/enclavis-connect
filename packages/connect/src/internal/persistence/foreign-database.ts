import { DatabaseSync } from "node:sqlite";

/** Opens another program's SQLite file read only. Its own writes are never touched. */
export const openForeignReadOnly = (path: string): DatabaseSync => new DatabaseSync(path, { readOnly: true });
