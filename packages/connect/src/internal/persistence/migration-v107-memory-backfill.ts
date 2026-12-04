/* Schema v107: Brain learns from past history the owner picks. One row keeps the backfill's state
   and choices; each found session or notes file keeps how far Brain read it, so a restart or a
   second start never reads the same part twice. Sessions keep when Connect first saw them, so
   a backfill stops where live learning began. */
import type { MigrationStep } from "./migrations.js";

export const memoryBackfillColumns = ["singleton", "state", "choices_json", "scanned_at", "started_at", "finished_at", "spent_cents"] as const;
export const memoryBackfillSourcesColumns = ["source_key", "kind", "agent_id", "locator", "session_hash", "folder", "project", "folder_gone", "first_at", "last_at", "turns", "tokens", "chunks", "size", "skip", "done_at", "done_tokens", "state"] as const;

export const migrationV107: MigrationStep = {
  version: 107,
  statements: [
    "ALTER TABLE memory_sessions ADD COLUMN first_seen_at TEXT",
    `CREATE TABLE memory_backfill (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      state TEXT NOT NULL CHECK (state IN ('none', 'scanning', 'ready', 'running', 'paused', 'done')),
      choices_json TEXT CHECK (choices_json IS NULL OR json_valid(choices_json)),
      scanned_at TEXT,
      started_at TEXT,
      finished_at TEXT,
      spent_cents REAL NOT NULL DEFAULT 0 CHECK (spent_cents >= 0)
    ) STRICT`,
    `CREATE TABLE memory_backfill_sources (
      source_key TEXT PRIMARY KEY CHECK (length(source_key) = 64),
      kind TEXT NOT NULL CHECK (kind IN ('session', 'notes')),
      agent_id TEXT NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 256),
      locator TEXT NOT NULL CHECK (length(locator) BETWEEN 1 AND 4096),
      session_hash TEXT CHECK (session_hash IS NULL OR length(session_hash) = 64),
      folder TEXT,
      project TEXT CHECK (project IS NULL OR length(project) BETWEEN 1 AND 1024),
      folder_gone INTEGER NOT NULL DEFAULT 0 CHECK (folder_gone IN (0, 1)),
      first_at TEXT NOT NULL,
      last_at TEXT NOT NULL,
      turns INTEGER NOT NULL CHECK (turns >= 0),
      tokens INTEGER NOT NULL CHECK (tokens >= 0),
      chunks INTEGER NOT NULL CHECK (chunks >= 0),
      size INTEGER NOT NULL,
      skip TEXT CHECK (skip IS NULL OR skip IN ('marked', 'live')),
      done_at TEXT,
      done_tokens INTEGER NOT NULL DEFAULT 0 CHECK (done_tokens >= 0),
      state TEXT NOT NULL CHECK (state IN ('waiting', 'done'))
    ) STRICT`,
    "INSERT INTO memory_backfill (singleton, state) VALUES (1, 'none')",
  ],
};
