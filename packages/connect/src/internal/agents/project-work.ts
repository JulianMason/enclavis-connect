import { expireMail, offlineMail, releaseMailbox } from "./offline-mail.js";
import { posix } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { GrantRegister } from "./grants.js";
import { projectGrant } from "./session-settings.js";
import { redactSecrets } from "./memory-redact.js";
import { cancelProjectWaits, projectChanged } from "./project-wait.js";

const text = (value: unknown, limit: number) => typeof value === "string" && value.length <= limit && !value.includes("\0") ? redactSecrets(value.trim()) : "";
const refuse = (label: string) => ({ label, error: label });

// A new daemon has no surviving launches. Shared mail survives a restart.
export function projectRunCleanup(db: DatabaseSync) {
  expireMail(db);
  db.exec("DELETE FROM project_claims; DELETE FROM project_handoffs WHERE recipient_run IS NOT NULL");
  return (run: string) => {
    releaseMailbox(db, run);
    cancelProjectWaits(db, "run", run);
    db.prepare("DELETE FROM project_claims WHERE run_id = ?").run(run);
    db.prepare("DELETE FROM project_handoffs WHERE recipient_run = ?").run(run);
  };
}

/** The dispatcher supplies the authenticated identities. Recheck the registration on every call. */
export function projectWork(db: DatabaseSync, projectId: string, key: string, attachment: string, agentId: string, action: string, input: Record<string, unknown>, runId: string | undefined, projectRuns?: GrantRegister["projectRuns"]): { data?: object; error?: string; label: string } {
  if (!key || projectGrant(db, projectId) !== key) return refuse("Project work is unavailable.");
  if (action.startsWith("offline_")) {
    if (!runId || projectRuns?.(projectId).get(runId) !== agentId) return refuse("Private mailbox unavailable.");
    return offlineMail(db, projectId, key, attachment, agentId, runId, action, input);
  }
  const mail = action === "handoff_private" ? ["to", "to_run", "message"]
    : action === "handoff_group" ? ["recipients", "message"]
    : action === "handoff_shared" ? ["to", "message"] : undefined;
  if (mail?.some(field => !Object.hasOwn(input, field))) return refuse(`Nothing was sent. ${action} requires ${mail.join(", ")}.`);
  const fields = mail ?? (action === "claim_work" ? ["task", "files"] : action === "project_status" ? ["wait_ms", "wait_for_task"] : action === "project_inbox" ? ["wait_ms"] : []);
  if (Object.keys(input).some((field) => !fields.includes(field))) return refuse("Unexpected project work field.");
  const now = new Date();
  const at = now.toISOString();
  const runs = projectRuns?.(projectId) ?? new Map<string, string>();
  if (runId !== undefined && runs.get(runId) !== agentId) return refuse("Project launch unavailable.");
  if (mail) {
    const message = text(input.message, 2000);
    if (!message) return refuse("Give a message of up to 2000 characters.");
    const batch = action === "handoff_group";
    const targets = batch ? input.recipients : [input];
    if (!Array.isArray(targets) || !targets.length || targets.length > 20) return refuse("Give 1 to 20 explicit project launches only.");
    const lookup = db.prepare("SELECT attachment_id FROM attachments WHERE agent_id = ? AND lifecycle_state = 'attached'");
    const deliveries: { to: string; to_run: string | null; recipient: string }[] = [];
    for (const target of targets) {
      if (batch && (!target || typeof target !== "object" || Array.isArray(target) || !Object.hasOwn(target, "to") || !Object.hasOwn(target, "to_run") ||
          Object.keys(target).some(field => field !== "to" && field !== "to_run"))) return refuse("Project launch unavailable.");
      const to = text(target.to, 64);
      if (!to || to !== target.to) return refuse("Give an agent ID.");
      const recipient = lookup.get(to)?.attachment_id;
      const privateMail = action !== "handoff_shared";
      const run = privateMail ? target.to_run : null;
      if (privateMail && (!runId || typeof run !== "string" || runs.get(run) !== to || typeof recipient !== "string" ||
          deliveries.some(item => item.to_run === run))) return refuse("Project launch unavailable.");
      if (typeof recipient !== "string") return refuse("That agent is not attached.");
      deliveries.push({ to, to_run: run, recipient });
    }
    const insert = db.prepare("INSERT INTO project_handoffs(project_id, grant_key, recipient, recipient_run, sender, message, at) VALUES (?, ?, ?, ?, ?, ?, ?)");
    const trim = db.prepare(`DELETE FROM project_handoffs WHERE seq IN (SELECT seq FROM project_handoffs
      WHERE project_id = ? AND grant_key = ? AND recipient = ? AND recipient_run IS ? ORDER BY seq DESC LIMIT -1 OFFSET 20)`);
    db.exec("SAVEPOINT project_handoff");
    try {
      for (const { recipient, to_run } of deliveries) {
        if (!insert.run(projectId, key, recipient, to_run, agentId, message, at).changes) throw new Error("Project handoff was not stored.");
        trim.run(projectId, key, recipient, to_run);
      }
      db.exec("RELEASE project_handoff");
    } catch (error) {
      db.exec("ROLLBACK TO project_handoff; RELEASE project_handoff");
      throw error;
    }
    if (deliveries.some(item => item.to_run !== null)) projectChanged(db, projectId);
    const data = batch ? { sent: true, recipients: deliveries.map(({ to, to_run }) => ({ to, to_run, sent: true })) } : { to: input.to, sent: true };
    return { label: "Sent a project handoff.", data };
  }
  if (action === "project_inbox") {
    const handoffs = db.prepare(`SELECT sender AS "from", message, at FROM project_handoffs
      WHERE project_id = ? AND grant_key = ? AND recipient = ? AND ((? = 1 AND recipient_run IS NULL) OR recipient_run = ?) ORDER BY seq DESC LIMIT 20`).all(projectId, key, attachment, input.wait_ms === undefined ? 1 : 0, runId ?? null);
    return { label: "Read project handoffs.", data: { untrusted: true, handoffs } };
  }
  const active = `WITH active AS (SELECT c.*, a.agent_id AS agent FROM project_claims c JOIN attachments a ON a.attachment_id = c.attachment
    JOIN json_each(?) r ON r.key = c.run_id AND r.value = a.agent_id
    WHERE c.project_id = ? AND c.grant_key = ? AND c.expires_at > ? AND a.lifecycle_state = 'attached')`;
  const eligible = JSON.stringify(Object.fromEntries(runs));
  if (action === "project_status") {
    const task = typeof input.wait_for_task === "string" ? input.wait_for_task : null;
    const rows = db.prepare(`${active} SELECT agent, run_id AS runId, task, files, expires_at AS expiresAt FROM active
      WHERE ? IS NULL OR (task = ? AND run_id <> ?) ORDER BY expires_at DESC LIMIT 21`).all(eligible, projectId, key, at, task, task, runId ?? null);
    const claims = rows.slice(0, 20).map((row) => ({ ...row, files: JSON.parse(String(row.files)) }));
    return { label: "Checked project work.", data: { untrusted: true, claims, truncated: rows.length > 20 } };
  }
  if (!runId) return refuse("Claiming or finishing work requires a project launch.");
  if (action === "finish_work") {
    const result = db.prepare("DELETE FROM project_claims WHERE project_id = ? AND grant_key = ? AND attachment = ? AND run_id = ? AND expires_at > ?").run(projectId, key, attachment, runId, at);
    return result.changes ? { label: "Finished project work.", data: { finished: true } } : refuse("No active claim to finish.");
  }
  if (action !== "claim_work") return refuse("Unknown project work action.");
  const task = text(input.task, 500);
  const paths = input.files === undefined ? [] : input.files;
  if (!task || !Array.isArray(paths) || paths.length > 16) return refuse("Give a task of up to 500 characters and at most 16 files.");
  const files = new Set<string>();
  for (const path of paths) {
    const file = posix.normalize(text(path, 256).replaceAll("\\", "/")).replace(/\/$/, "");
    if (!file || file === "." || file === ".." || file.startsWith("../") || /^(?:\/|[a-z]:)/i.test(file)) return refuse("Use project-relative file names of up to 256 characters.");
    files.add(file);
  }
  const expiresAt = new Date(now.getTime() + 60 * 60 * 1000).toISOString();
  db.prepare("DELETE FROM project_claims WHERE project_id = ? AND expires_at <= ?").run(projectId, at);
  const encoded = JSON.stringify([...files]);
  db.prepare("INSERT OR REPLACE INTO project_claims(project_id, grant_key, attachment, run_id, task, files, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(projectId, key, attachment, runId, task, encoded, expiresAt);
  const overlaps = db.prepare(`${active} SELECT agent, f.value AS file FROM active, json_each(active.files) f
    WHERE run_id <> ? AND f.value IN (SELECT value FROM json_each(?)) LIMIT 20`).all(eligible, projectId, key, at, runId, encoded);
  projectChanged(db, projectId);
  return { label: "Claimed project work.", data: { expiresAt, advisory: true, overlaps, untrusted: true } };
}
