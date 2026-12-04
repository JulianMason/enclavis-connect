/* Schema v109: notes, turns and sessions Brain kept before projects were named by repository
   still carry the plain folder they were learned in. Each such folder that is still on this Mac
   takes the project name Brain gives it now. A folder that is gone, and the home folder, keep
   their old name, so nothing learned there is lost or turned into a general note. */
import { existsSync } from "node:fs";
import { projectKeyOf } from "../agents/memory-project.js";
import type { MigrationStep } from "./migrations.js";

export const migrationV109: MigrationStep = {
  version: 109,
  statements: [],
  after: (db) => {
    for (const table of ["memory_items", "memory_turns", "memory_sessions"] as const) {
      // SAFETY: one named text column of a fixed table.
      const folders = (db.prepare(`SELECT DISTINCT project FROM ${table} WHERE project LIKE '/%'`).all() as { project: string }[]).map((row) => row.project);
      for (const folder of folders) {
        const key = existsSync(folder) ? projectKeyOf(folder) : null;
        if (key !== null && key !== folder) db.prepare(`UPDATE ${table} SET project = ? WHERE project = ?`).run(key, folder);
      }
    }
  },
};
