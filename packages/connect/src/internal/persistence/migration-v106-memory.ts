/* Schema v106: Brain, one memory shared by the owner's agents. Turns wait here until the
   observer reads them; items are what it learned; sessions keep each conversation's mode and
   the memory text pinned for it; one state row keeps the memory models and the backoff. */
import type { MigrationStep } from "./migrations.js";

export const memoryTurnsColumns = ["id", "session_hash", "agent_id", "project", "at", "user_text", "assistant_text", "tokens"] as const;
export const memoryItemsColumns = ["id", "text", "priority", "project", "happened_at", "learned_at", "agent_ids_json", "sources_json", "origin", "state", "text_hash", "topic"] as const;
export const memorySessionsColumns = ["session_hash", "agent_id", "project", "mode", "snapshot_text", "snapshot_tokens", "snapshot_at", "seen_at", "prefix_fingerprint", "last_human_digest", "no_inject"] as const;
export const memoryStateColumns = ["singleton", "observer_model", "reflector_model", "probe_json", "catalogue_revision", "backoff_until", "failures", "last_error_kind"] as const;

export const migrationV106: MigrationStep = {
  version: 106,
  statements: [
    `CREATE TABLE memory_turns (
      id INTEGER PRIMARY KEY,
      session_hash TEXT NOT NULL CHECK (length(session_hash) = 64),
      agent_id TEXT NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 256),
      project TEXT CHECK (project IS NULL OR length(project) BETWEEN 1 AND 1024),
      at TEXT NOT NULL,
      user_text TEXT NOT NULL,
      assistant_text TEXT NOT NULL,
      tokens INTEGER NOT NULL CHECK (tokens >= 0)
    ) STRICT`,
    `CREATE TABLE memory_items (
      id INTEGER PRIMARY KEY,
      text TEXT NOT NULL,
      priority TEXT NOT NULL CHECK (priority IN ('high', 'medium', 'low')),
      project TEXT CHECK (project IS NULL OR length(project) BETWEEN 1 AND 1024),
      happened_at TEXT NOT NULL,
      learned_at TEXT NOT NULL,
      agent_ids_json TEXT NOT NULL CHECK (json_valid(agent_ids_json)),
      sources_json TEXT NOT NULL CHECK (json_valid(sources_json)),
      origin TEXT NOT NULL CHECK (origin IN ('observer', 'reflector')),
      state TEXT NOT NULL CHECK (state IN ('active', 'forgotten')),
      text_hash TEXT NOT NULL CHECK (length(text_hash) = 64),
      topic TEXT NOT NULL CHECK (length(topic) <= 80)
    ) STRICT`,
    `CREATE TABLE memory_sessions (
      session_hash TEXT PRIMARY KEY CHECK (length(session_hash) = 64),
      agent_id TEXT NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 256),
      project TEXT CHECK (project IS NULL OR length(project) BETWEEN 1 AND 1024),
      mode TEXT CHECK (mode IS NULL OR mode IN ('learn_only', 'private')),
      snapshot_text TEXT,
      snapshot_tokens INTEGER,
      snapshot_at TEXT,
      seen_at TEXT NOT NULL,
      prefix_fingerprint TEXT,
      last_human_digest TEXT,
      no_inject INTEGER NOT NULL DEFAULT 0 CHECK (no_inject IN (0, 1))
    ) STRICT`,
    `CREATE TABLE memory_state (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      observer_model TEXT,
      reflector_model TEXT,
      probe_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(probe_json)),
      catalogue_revision TEXT,
      backoff_until TEXT,
      failures INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
      last_error_kind TEXT
    ) STRICT`,
    "INSERT INTO memory_state (singleton) VALUES (1)",
  ],
};
