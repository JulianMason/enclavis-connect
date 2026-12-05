/* Schema v113: the skill library. A source is a GitHub repository or a web address a person
   added; a library skill is one installed or own skill. Its text lives once, as package
   revisions, so the live and the waiting version are two revisions of one package. */
import type { MigrationStep } from "./migrations.js";
export const skillSourcesColumns = ["source_id", "kind", "locator", "path", "ref", "connection_id", "checked_at", "created_at"] as const;
export const skillLibraryColumns = ["skill_id", "source_id", "source_path", "name", "live_revision", "waiting_revision", "follows_source", "created_at", "updated_at"] as const;
export const migrationV113: MigrationStep = {
  version: 113,
  statements: [
    `CREATE TABLE skill_sources (
      source_id TEXT NOT NULL PRIMARY KEY CHECK (length(source_id) BETWEEN 1 AND 512),
      kind TEXT NOT NULL CHECK (kind IN ('github', 'address')),
      locator TEXT NOT NULL CHECK (length(locator) BETWEEN 1 AND 2048),
      path TEXT CHECK (path IS NULL OR length(path) BETWEEN 1 AND 1024),
      ref TEXT CHECK (ref IS NULL OR length(ref) BETWEEN 1 AND 256),
      connection_id TEXT CHECK (connection_id IS NULL OR length(connection_id) BETWEEN 1 AND 128),
      checked_at TEXT,
      created_at TEXT NOT NULL
    ) STRICT`,
    `CREATE TABLE skill_library (
      skill_id TEXT NOT NULL PRIMARY KEY CHECK (length(skill_id) BETWEEN 1 AND 1024),
      source_id TEXT CHECK (source_id IS NULL OR length(source_id) BETWEEN 1 AND 512),
      source_path TEXT CHECK (source_path IS NULL OR length(source_path) BETWEEN 1 AND 2048),
      name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
      live_revision INTEGER CHECK (live_revision IS NULL OR live_revision > 0),
      waiting_revision INTEGER CHECK (waiting_revision IS NULL OR waiting_revision > 0),
      follows_source INTEGER NOT NULL CHECK (follows_source IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT`,
  ],
};
