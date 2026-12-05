/* Schema v117: built tools with npm packages and a known origin. Each package a tool's lockfile names is
   kept once, by its integrity digest, with only the CommonJS and JSON files a tool can load. A version
   may say where it came from, such as a GitHub repository at one commit, so an update can be checked. */
import type { MigrationStep } from "./migrations.js";
import { builtToolVersionsColumnsV86 } from "./migration-v86-tool-folders.js";

export const npmPackagesColumns = ["integrity", "name", "version", "tarball_bytes", "description", "files_json", "install_script", "fetched_at"] as const;
export const builtToolVersionsColumnsV117 = [...builtToolVersionsColumnsV86, "origin_json"] as const;
export const migrationV117: MigrationStep = {
  version: 117,
  statements: [
    `CREATE TABLE npm_packages (
      integrity TEXT NOT NULL PRIMARY KEY CHECK (length(integrity) BETWEEN 8 AND 200),
      name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 214),
      version TEXT NOT NULL CHECK (length(version) BETWEEN 1 AND 64),
      tarball_bytes INTEGER NOT NULL CHECK (tarball_bytes >= 0),
      description TEXT NOT NULL CHECK (length(description) <= 300),
      files_json TEXT NOT NULL CHECK (length(CAST(files_json AS BLOB)) <= 8388608 AND json_valid(files_json) AND json_type(files_json) = 'object'),
      install_script INTEGER NOT NULL CHECK (install_script IN (0, 1)),
      fetched_at TEXT NOT NULL CHECK (length(fetched_at) <= 64)
    ) STRICT`,
    "ALTER TABLE built_tool_versions ADD COLUMN origin_json TEXT CHECK (origin_json IS NULL OR (length(origin_json) <= 4096 AND json_valid(origin_json) AND json_type(origin_json) = 'object'))",
  ],
};
