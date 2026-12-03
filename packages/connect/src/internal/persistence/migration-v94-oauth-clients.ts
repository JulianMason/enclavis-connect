/* Schema v94: MCP apps that registered to sign in to Connect by themselves. */
import type { MigrationStep } from "./migrations.js";

/*
 * One registered app: the name it gave, where its sign in may return, and the
 * hash of its one current refresh token with the access token that refresh last made.
 * What it may use lives in its attachment and harness token rows, not here.
 */
export const oauthClientsTable = `CREATE TABLE oauth_clients (
  client_id          TEXT PRIMARY KEY CHECK (length(client_id) = 36),
  name               TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  redirect_uris_json TEXT NOT NULL CHECK (length(redirect_uris_json) BETWEEN 2 AND 8192),
  created_at         TEXT NOT NULL CHECK (length(created_at) <= 64),
  refresh_sha256     TEXT UNIQUE CHECK (refresh_sha256 IS NULL OR length(refresh_sha256) = 64),
  access_token_id    TEXT CHECK (access_token_id IS NULL OR length(access_token_id) BETWEEN 1 AND 64)
) STRICT`;

export const oauthClientsColumns = ["client_id", "name", "redirect_uris_json", "created_at", "refresh_sha256", "access_token_id"] as const;

export const migrationV94: MigrationStep = { version: 94, statements: [oauthClientsTable] };
