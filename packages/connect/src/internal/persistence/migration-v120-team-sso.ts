/* Schema v120: single sign on for the team. The owner's settings, who signed in as which member, and invitations by email. */
import type { MigrationStep } from "./migrations.js";

/* One row. The client secret lives in the keychain; only where to find it is kept here. */
export const teamSsoColumns = ["sso_id", "issuer", "client_id", "secret_locator", "allowed_domains_json", "default_role", "open_join", "enabled", "set_at"] as const;
const teamSso = `CREATE TABLE team_sso (
  sso_id               INTEGER PRIMARY KEY CHECK (sso_id = 1),
  issuer               TEXT NOT NULL CHECK (length(issuer) BETWEEN 9 AND 2048 AND issuer LIKE 'https://%'),
  client_id            TEXT NOT NULL CHECK (length(client_id) BETWEEN 1 AND 512),
  secret_locator       TEXT NOT NULL CHECK (length(secret_locator) BETWEEN 1 AND 256),
  allowed_domains_json TEXT NOT NULL CHECK (length(allowed_domains_json) <= 16384),
  default_role         TEXT NOT NULL CHECK (default_role IN ('admin', 'member')),
  open_join            INTEGER NOT NULL CHECK (open_join IN (0, 1)),
  enabled              INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  set_at               TEXT NOT NULL CHECK (length(set_at) <= 64)
) STRICT`;

/* One person is one member: the identity provider and its subject name the person, never the email alone. */
export const teamSsoIdentitiesColumns = ["issuer", "subject", "device_id", "email", "linked_at"] as const;
const teamSsoIdentities = `CREATE TABLE team_sso_identities (
  issuer    TEXT NOT NULL CHECK (length(issuer) BETWEEN 9 AND 2048),
  subject   TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
  device_id TEXT NOT NULL UNIQUE CHECK (length(device_id) BETWEEN 8 AND 64),
  email     TEXT NOT NULL CHECK (length(email) BETWEEN 3 AND 320),
  linked_at TEXT NOT NULL CHECK (length(linked_at) <= 64),
  PRIMARY KEY (issuer, subject)
) STRICT`;

/* An invitation names an email. It is used once, by the first sign in with that verified email. */
export const teamSsoInvitesColumns = ["email", "role", "invited_at"] as const;
const teamSsoInvites = `CREATE TABLE team_sso_invites (
  email      TEXT PRIMARY KEY CHECK (length(email) BETWEEN 3 AND 320),
  role       TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  invited_at TEXT NOT NULL CHECK (length(invited_at) <= 64)
) STRICT`;

export const migrationV120: MigrationStep = { version: 120, statements: [teamSso, teamSsoIdentities, teamSsoInvites] };
