import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { projectById } from "../persistence/project-store.js";
import { deviceReadsOnly } from "../persistence/paired-device-store.js";
import { projectGrant } from "./session-settings.js";
import { redactSecrets } from "./memory-redact.js";

// A launch can hold one mailbox. Neither the address nor the launch ID is a resume credential.
const leases = new WeakMap<DatabaseSync, Map<string, string>>();
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const lifetime = 7 * 86400_000;
export const releaseMailbox = (db: DatabaseSync, run: string) => leases.get(db)?.delete(run);

export function expireMail(db: DatabaseSync) {
  db.prepare(`DELETE FROM private_boxes WHERE expires <= ? OR installation <> (SELECT installation_identity FROM connect_installation WHERE singleton=1)
    OR NOT EXISTS (SELECT 1 FROM attachments a WHERE a.attachment_id=private_boxes.attachment AND a.generation=private_boxes.generation
      AND a.agent_id=private_boxes.agent AND a.lifecycle_state='attached' AND a.toolkit_id IS private_boxes.toolkit)
    OR NOT EXISTS (SELECT 1 FROM projects p WHERE p.project_id=private_boxes.project_id AND p.folder=private_boxes.folder)`).run(Date.now());
}

// Called only by the local owner socket, after attachment and held-launch checks.
export function bindMailbox(db: DatabaseSync, projectId: string, agent: string, run: string, header: string): boolean {
  const match = /^(new|resume)\.([a-f0-9]{64})$/.exec(header);
  const folder = projectById(db, projectId)?.folder;
  const key = projectGrant(db, projectId);
  if (!match || !folder || !key || deviceReadsOnly(db, agent)) return false;
  const grant = db.prepare("SELECT attachment_id, generation, toolkit_id FROM attachments WHERE agent_id=? AND lifecycle_state='attached'").all(agent);
  if (grant.length !== 1) return false;
  const row = grant[0]!;
  const installation = db.prepare("SELECT installation_identity FROM connect_installation WHERE singleton=1").get()?.installation_identity;
  if (typeof installation !== "string") return false;
  const proof = hash(`mail-v1:${installation}:${match[2]}`);
  expireMail(db);
  if (match[1] === "new") {
    if (Number(db.prepare("SELECT count(*) AS n FROM private_boxes").get()?.n) >= 128) return false;
    db.prepare(`INSERT INTO private_boxes(address,proof,installation,project_id,folder,grant_key,agent,attachment,generation,toolkit,expires)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(randomBytes(16).toString("hex"), proof, installation, projectId, folder, key, agent, row.attachment_id!, row.generation!, row.toolkit_id ?? null, Date.now()+lifetime);
  }
  const address = db.prepare(`SELECT address FROM private_boxes WHERE proof=? AND installation=? AND project_id=? AND folder=? AND grant_key=?
    AND agent=? AND attachment=? AND generation=? AND toolkit IS ?`).get(proof, installation, projectId, folder, key, agent, row.attachment_id!, row.generation!, row.toolkit_id ?? null)?.address;
  const active = leases.get(db) ?? new Map<string, string>();
  if (typeof address !== "string" || [...active.values()].includes(address)) return false;
  active.set(run, address);
  leases.set(db, active);
  return true;
}

export function offlineMail(db: DatabaseSync, projectId: string, key: string, attachment: string, agent: string, run: string, action: string, input: Record<string, unknown>) {
  const denied = { label: "Private mailbox unavailable.", error: "Private mailbox unavailable." };
  const address = leases.get(db)?.get(run);
  if (!address || deviceReadsOnly(db, agent) || projectGrant(db, projectId) !== key) return denied;
  expireMail(db);
  const own = db.prepare(`SELECT expires FROM private_boxes WHERE address=? AND project_id=? AND grant_key=? AND attachment=? AND agent=?`).get(address, projectId, key, attachment, agent);
  if (!own) return denied;
  if (action === "offline_inbox" && !Object.keys(input).length) {
    const messages = db.prepare(`SELECT m.sender, b.agent, m.message, m.sent FROM private_messages m JOIN private_boxes b ON b.address=m.sender
      WHERE m.recipient=? AND b.project_id=? AND b.grant_key=? ORDER BY m.sent, m.rowid`).all(address, projectId, key);
    if (messages.some(m => deviceReadsOnly(db, String(m.agent)))) return denied;
    return { label: "Read private mailbox.", data: { untrusted: true, address, expires: own.expires, messages } };
  }
  if (action === "offline_revoke" && !Object.keys(input).length) {
    db.prepare("DELETE FROM private_boxes WHERE address=?").run(address);
    return { label: "Revoked private mailbox.", data: { revoked: true } };
  }
  const { to, message, request_id: id } = input;
  if (action !== "offline_send" || Object.keys(input).length !== 3 || typeof to !== "string" || !/^[a-f0-9]{32}$/.test(to) || to === address ||
      typeof id !== "string" || !/^[A-Za-z0-9_-]{8,80}$/.test(id) || typeof message !== "string" || !message.trim() || message.length > 2000 || message.includes("\0")) return denied;
  const target = db.prepare("SELECT agent FROM private_boxes WHERE address=? AND project_id=? AND grant_key=?").get(to, projectId, key);
  if (!target || deviceReadsOnly(db, String(target.agent))) return denied;
  const prior = db.prepare("SELECT recipient,digest FROM private_messages WHERE sender=? AND request_id=?").get(address,id);
  if (prior && (prior.recipient !== to || prior.digest !== hash(message))) return denied;
  if (!prior) {
    if (Number(db.prepare("SELECT count(*) AS n FROM private_messages WHERE recipient=?").get(to)?.n) >= 20) return denied;
    db.prepare("INSERT INTO private_messages VALUES (?,?,?,?,?,?)").run(address, id, to, hash(message), redactSecrets(message), Date.now());
  }
  return { label: "Stored private message.", data: { stored: true, duplicate: !!prior } };
}
