import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { findAttachedById } from "./attachment-store.js";

export type TeamRole = "owner" | "admin" | "member";

/** The member a caller speaks for: the paired device itself, or the device that made the client key. */
export const memberOfAgent = (db: DatabaseSync, agentId: string): string | undefined => {
  if (/^device-[0-9a-f-]{36}$/.test(agentId)) return agentId;
  const key = /^key-([0-9a-f]{16})$/.exec(agentId)?.[1];
  return key === undefined ? undefined : (db.prepare("SELECT device_id FROM team_client_keys WHERE key_id = ?").get(key) as { device_id: string } | undefined)?.device_id;
};

/** A paired device still in the team, and its role. A paired device with no team row is a member. */
export const teamRole = (db: DatabaseSync, deviceId: string): TeamRole | undefined => {
  const row = db.prepare("SELECT d.device_id, m.role FROM paired_devices d LEFT JOIN team_members m ON m.device_id = d.device_id WHERE d.device_id = ? AND d.removed_at IS NULL").get(deviceId) as { device_id: string; role: TeamRole | null } | undefined;
  return row === undefined ? undefined : row.role ?? "member";
};

/** The member whose own sign in this connection is, if it is one. A row is written under the plan before the connection settles, then moved to its id. */
export const connectionMember = (db: DatabaseSync, connectionId: string): string | undefined =>
  (db.prepare("SELECT device_id FROM team_connection_owners WHERE connection_id = ? OR connection_id = (SELECT plan_id FROM tool_connections WHERE connection_id = ?)").get(connectionId, connectionId) as { device_id: string } | undefined)?.device_id;

/**
 * A member's own connection is theirs alone. Any other caller, including the owner's own harnesses on
 * this computer, is refused, and the connection's tools are hidden from it.
 */
export const personalRefusal = (db: DatabaseSync, connectionId: string, attachmentId: string | undefined): string | undefined => {
  const member = connectionMember(db, connectionId);
  if (member === undefined) return undefined;
  const agentId = attachmentId === undefined ? undefined : findAttachedById(db, attachmentId)?.agentId;
  return agentId !== undefined && memberOfAgent(db, agentId) === member ? undefined : "personal_connection: this connection is another team member's own sign in, so this call did not run. Do not retry.";
};

/** The live key this secret is, when it belongs to the device whose link carried it. */
export const clientKeyOn = (db: DatabaseSync, deviceId: string, secret: string): { readonly agentId: string; readonly projectId: string | undefined } | undefined => {
  const row = db.prepare("SELECT key_id, project_id FROM team_client_keys WHERE secret_sha256 = ? AND device_id = ? AND revoked_at IS NULL").get(createHash("sha256").update(secret).digest("hex"), deviceId) as { key_id: string; project_id: string | null } | undefined;
  return row === undefined ? undefined : { agentId: `key-${row.key_id}`, projectId: row.project_id ?? undefined };
};
