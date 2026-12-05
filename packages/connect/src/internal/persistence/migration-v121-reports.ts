/* Schema v121: Connect's reports about its own problems. The local record and queue, the event ledger of each send, and the owner's setting. */
import type { MigrationStep } from "./migrations.js";

/* One row per fingerprint, so the same fault is never filed twice. The body is the exact text that goes out. */
export const reportsColumns = ["report_id", "fingerprint", "trigger", "component", "error_class", "status", "title", "body", "seen_count", "versions_json", "sent_to", "issue_number", "issue_url", "comment_owed", "last_comment_at", "tries", "next_try_at", "first_seen_at", "last_seen_at"] as const;
const reports = `CREATE TABLE reports (
  report_id       TEXT PRIMARY KEY CHECK (length(report_id) BETWEEN 4 AND 32),
  fingerprint     TEXT NOT NULL UNIQUE CHECK (length(fingerprint) = 64),
  trigger         TEXT NOT NULL CHECK (trigger IN ('crash', 'startup', 'health', 'migration', 'update', 'harness', 'route_shape', 'feedback', 'by_hand')),
  component       TEXT NOT NULL CHECK (length(component) BETWEEN 1 AND 80),
  error_class     TEXT NOT NULL CHECK (length(error_class) BETWEEN 1 AND 120),
  status          TEXT NOT NULL CHECK (status IN ('held', 'queued', 'sent', 'dropped', 'refused')),
  title           TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 256),
  body            TEXT NOT NULL CHECK (length(body) <= 65536),
  seen_count      INTEGER NOT NULL CHECK (seen_count >= 1),
  versions_json   TEXT NOT NULL CHECK (length(versions_json) <= 4096),
  sent_to         TEXT CHECK (sent_to IS NULL OR sent_to IN ('github', 'intake')),
  issue_number    INTEGER CHECK (issue_number IS NULL OR issue_number >= 1),
  issue_url       TEXT CHECK (issue_url IS NULL OR length(issue_url) <= 2048),
  comment_owed    INTEGER NOT NULL CHECK (comment_owed IN (0, 1)),
  last_comment_at TEXT CHECK (last_comment_at IS NULL OR length(last_comment_at) <= 64),
  tries           INTEGER NOT NULL CHECK (tries >= 0),
  next_try_at     TEXT CHECK (next_try_at IS NULL OR length(next_try_at) <= 64),
  first_seen_at   TEXT NOT NULL CHECK (length(first_seen_at) <= 64),
  last_seen_at    TEXT NOT NULL CHECK (length(last_seen_at) <= 64)
) STRICT`;

/* Append only. Every send, hold, drop and mode change is one event. */
export const reportEventsColumns = ["seq", "report_id", "kind", "detail", "at"] as const;
const reportEvents = `CREATE TABLE report_events (
  seq       INTEGER PRIMARY KEY,
  report_id TEXT CHECK (report_id IS NULL OR length(report_id) BETWEEN 4 AND 32),
  kind      TEXT NOT NULL CHECK (kind IN ('made', 'repeat', 'held', 'queued', 'sent', 'commented', 'dropped', 'refused', 'failed', 'mode', 'settings')),
  detail    TEXT NOT NULL CHECK (length(detail) <= 512),
  at        TEXT NOT NULL CHECK (length(at) <= 64)
) STRICT`;

/* One row: ask (the default), auto or off, and where reports go. Empty until the owner names a place. */
export const reportSettingsColumns = ["settings_id", "mode", "repository", "connection_id", "intake_url", "set_at"] as const;
const reportSettings = `CREATE TABLE report_settings (
  settings_id   INTEGER PRIMARY KEY CHECK (settings_id = 1),
  mode          TEXT NOT NULL CHECK (mode IN ('ask', 'auto', 'off')),
  repository    TEXT CHECK (repository IS NULL OR length(repository) BETWEEN 3 AND 201),
  connection_id TEXT CHECK (connection_id IS NULL OR length(connection_id) BETWEEN 1 AND 128),
  intake_url    TEXT CHECK (intake_url IS NULL OR (length(intake_url) <= 2048 AND intake_url LIKE 'https://%')),
  set_at        TEXT NOT NULL CHECK (length(set_at) <= 64)
) STRICT`;

export const migrationV121: MigrationStep = { version: 121, statements: [reports, reportEvents, reportSettings, "INSERT INTO report_settings (settings_id, mode, set_at) VALUES (1, 'ask', '1970-01-01T00:00:00.000Z')"] };
