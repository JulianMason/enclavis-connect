import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { signedInAppAgentId } from "../agents/external-mcp-client.js";

/*
 * MCP apps that registered to sign in to Connect by themselves. A row is only
 * what the app said about itself; it can use nothing until the person allows it in the window.
 */
export interface OAuthClient {
  readonly clientId: string;
  readonly name: string;
  readonly redirectUris: readonly string[];
  readonly createdAt: string;
}

const loopbackHosts = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** A sign in returns only to this Mac: a loopback address, or an app's own reverse domain scheme such as com.example.app:/done. */
const returnsToThisMac = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length > 512 || value.includes("#")) return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.username !== "" || url.password !== "") return false;
  if (url.protocol === "http:" || url.protocol === "https:") return loopbackHosts.has(url.hostname);
  return /^[a-z][a-z0-9+-]*(?:\.[a-z0-9+-]+)+:$/.test(url.protocol);
};

const maximumWaitingClients = 100;
const waitingMs = 3_600_000;

/** Registers an app (RFC 7591). Apps that never signed in go after an hour, so a busy caller cannot fill the table. */
export const registerOAuthClient = (database: DatabaseSync, metadata: unknown): { readonly client: OAuthClient } | { readonly error: string; readonly description: string } => {
  const asked = typeof metadata === "object" && metadata !== null && !Array.isArray(metadata) ? metadata as Record<string, unknown> : {};
  const uris = asked.redirect_uris;
  if (!Array.isArray(uris) || uris.length < 1 || uris.length > 10 || !uris.every(returnsToThisMac)) return { error: "invalid_redirect_uri", description: "Connect returns a sign in only to this Mac: a 127.0.0.1, localhost or [::1] address, or the app's own reverse domain scheme." };
  const name = (typeof asked.client_name === "string" ? asked.client_name.replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, 80) : "") || "MCP app";
  const now = Date.now();
  const waiting = `refresh_sha256 IS NULL AND NOT EXISTS (SELECT 1 FROM attachments WHERE attachments.agent_id = '${signedInAppAgentId("")}' || oauth_clients.client_id AND lifecycle_state IN ('staging', 'attached'))`;
  database.prepare(`DELETE FROM oauth_clients WHERE created_at < ? AND ${waiting}`).run(new Date(now - waitingMs).toISOString());
  if ((database.prepare(`SELECT COUNT(*) AS count FROM oauth_clients WHERE ${waiting}`).get() as { count: number }).count >= maximumWaitingClients) return { error: "invalid_client_metadata", description: "Too many apps are waiting to sign in. Try again in an hour." };
  const client: OAuthClient = { clientId: randomUUID(), name, redirectUris: uris, createdAt: new Date(now).toISOString() };
  database.prepare("INSERT INTO oauth_clients (client_id, name, redirect_uris_json, created_at, refresh_sha256, access_token_id) VALUES (?, ?, ?, ?, NULL, NULL)").run(client.clientId, client.name, JSON.stringify(client.redirectUris), client.createdAt);
  return { client };
};
