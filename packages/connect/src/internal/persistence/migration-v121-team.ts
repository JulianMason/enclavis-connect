/* Schema v121: a team on one Connect. Members, their own connections and client keys, who approves what, and the sets the team shares. */
import type { MigrationStep } from "./migrations.js";

/* A paired device's place in the team. A paired device with no row is a member who may not approve. */
export const teamMembersColumns = ["device_id", "role", "may_approve", "approve_key", "joined_at"] as const;
const teamMembers = `CREATE TABLE team_members (
  device_id   TEXT PRIMARY KEY CHECK (length(device_id) BETWEEN 8 AND 64),
  role        TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  may_approve INTEGER NOT NULL DEFAULT 0 CHECK (may_approve IN (0, 1)),
  approve_key TEXT CHECK (approve_key IS NULL OR length(approve_key) = 43),
  joined_at   TEXT NOT NULL CHECK (length(joined_at) <= 64)
) STRICT`;

/* A tool connection one member made for themself. Only that member's callers may use or see it. */
export const teamConnectionOwnersColumns = ["connection_id", "device_id"] as const;
const teamConnectionOwners = `CREATE TABLE team_connection_owners (
  connection_id TEXT PRIMARY KEY CHECK (length(connection_id) BETWEEN 1 AND 128),
  device_id     TEXT NOT NULL CHECK (length(device_id) BETWEEN 8 AND 64)
) STRICT`;

/* A key a member made for one of their own agents. Only its hash is kept; revoking it ends it at once. */
export const teamClientKeysColumns = ["key_id", "device_id", "label", "toolkit_id", "project_id", "secret_sha256", "created_at", "revoked_at"] as const;
const teamClientKeys = `CREATE TABLE team_client_keys (
  key_id        TEXT PRIMARY KEY CHECK (length(key_id) = 16),
  device_id     TEXT NOT NULL CHECK (length(device_id) BETWEEN 8 AND 64),
  label         TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 80),
  toolkit_id    TEXT NOT NULL CHECK (length(toolkit_id) BETWEEN 1 AND 128),
  project_id    TEXT CHECK (project_id IS NULL OR length(project_id) BETWEEN 1 AND 64),
  secret_sha256 TEXT NOT NULL UNIQUE CHECK (length(secret_sha256) = 64),
  created_at    TEXT NOT NULL CHECK (length(created_at) <= 64),
  revoked_at    TEXT CHECK (revoked_at IS NULL OR length(revoked_at) <= 64)
) STRICT`;

/* Toolkits an owner or admin opened to members' keys, beside the one every new caller gets. */
export const teamToolkitsColumns = ["toolkit_id", "opened_at"] as const;
const teamToolkits = `CREATE TABLE team_toolkits (
  toolkit_id TEXT PRIMARY KEY CHECK (length(toolkit_id) BETWEEN 1 AND 128),
  opened_at  TEXT NOT NULL CHECK (length(opened_at) <= 64)
) STRICT`;

/* Who answers approvals for one connection, or for every connection when the id is '*'. */
export const teamApprovalRulesColumns = ["connection_id", "approvers_json", "allow_self", "set_at"] as const;
const teamApprovalRules = `CREATE TABLE team_approval_rules (
  connection_id  TEXT PRIMARY KEY CHECK (length(connection_id) BETWEEN 1 AND 128),
  approvers_json TEXT NOT NULL CHECK (length(approvers_json) BETWEEN 2 AND 8192),
  allow_self     INTEGER NOT NULL CHECK (allow_self IN (0, 1)),
  set_at         TEXT NOT NULL CHECK (length(set_at) <= 64)
) STRICT`;

/* Each answer a member gave, with the signature their device made over it. */
export const teamApprovalAnswersColumns = ["invocation_id", "continuation_id", "device_id", "decision", "signature", "answered_at"] as const;
const teamApprovalAnswers = `CREATE TABLE team_approval_answers (
  invocation_id   TEXT NOT NULL CHECK (length(invocation_id) BETWEEN 1 AND 128),
  continuation_id TEXT NOT NULL CHECK (length(continuation_id) BETWEEN 1 AND 128),
  device_id       TEXT NOT NULL CHECK (length(device_id) BETWEEN 8 AND 64),
  decision        TEXT NOT NULL CHECK (decision IN ('approve', 'deny')),
  signature       TEXT CHECK (signature IS NULL OR length(signature) = 86),
  answered_at     TEXT NOT NULL CHECK (length(answered_at) <= 64),
  PRIMARY KEY (invocation_id, continuation_id)
) STRICT`;

/* The set owners the team trusts, and the sets published to it. */
export const teamTrustedOwnersColumns = ["owner_key", "label", "added_at"] as const;
const teamTrustedOwners = `CREATE TABLE team_trusted_owners (
  owner_key TEXT PRIMARY KEY CHECK (length(owner_key) = 43),
  label     TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 80),
  added_at  TEXT NOT NULL CHECK (length(added_at) <= 64)
) STRICT`;
export const teamSetsColumns = ["set_id", "owner_key", "revision", "bundle_json", "published_at", "revoked_at"] as const;
const teamSets = `CREATE TABLE team_sets (
  set_id       TEXT PRIMARY KEY CHECK (length(set_id) BETWEEN 1 AND 64),
  owner_key    TEXT NOT NULL CHECK (length(owner_key) = 43),
  revision     INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  bundle_json  TEXT NOT NULL CHECK (length(bundle_json) BETWEEN 2 AND 1048576),
  published_at TEXT NOT NULL CHECK (length(published_at) <= 64),
  revoked_at   TEXT CHECK (revoked_at IS NULL OR length(revoked_at) <= 64)
) STRICT`;
/* The revision each member last took, so a newer one shows as an update waiting. */
export const teamSetSeenColumns = ["set_id", "device_id", "revision"] as const;
const teamSetSeen = `CREATE TABLE team_set_seen (
  set_id    TEXT NOT NULL CHECK (length(set_id) BETWEEN 1 AND 64),
  device_id TEXT NOT NULL CHECK (length(device_id) BETWEEN 8 AND 64),
  revision  INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (set_id, device_id)
) STRICT`;

export const migrationV121: MigrationStep = { version: 121, statements: [teamMembers, teamConnectionOwners, teamClientKeys, teamToolkits, teamApprovalRules, teamApprovalAnswers, teamTrustedOwners, teamSets, teamSetSeen] };
