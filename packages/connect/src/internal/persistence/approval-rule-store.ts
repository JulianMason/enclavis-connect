import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

/** One "Always allow": this harness may call this tool on this connection with no card. */
export interface ApprovalRuleRow { readonly ruleId: string; readonly agentId: string; readonly connectionId: string; readonly operationKey: string; readonly createdAt: string }

/* A rule whose Forget waits for its Undo already counts as forgotten. */
const live = "NOT EXISTS (SELECT 1 FROM held_removals h WHERE h.kind = 'approval_rule' AND h.item_id = r.rule_id)";

/* "For this session" lives in memory for one attachment, so it ends when Connect restarts or the harness attaches again. */
const sessionRules = new Map<string, { connectionId: string; operationKey: string }>();
const sessionKey = (attachmentId: string, connectionId: string, operationKey: string): string => JSON.stringify([attachmentId, connectionId, operationKey]);

/** Stage a rule while the call waits. Publish in-memory rules only after the answer commits. */
export const rememberApproval = (db: DatabaseSync, invocationId: string, at: string, session = false): (() => void) | undefined => {
  if (session) {
    const call = db.prepare("SELECT attachment_id AS attachmentId, json_extract(resource_address, '$.connectionId') AS connectionId, json_extract(resource_address, '$.operationKey') AS operationKey FROM invocations WHERE invocation_id = ? AND lifecycle_state = 'approval_pending' AND json_extract(resource_address, '$.schema') = 'ResourceAddressV1'").get(invocationId) as { attachmentId: string; connectionId: string; operationKey: string } | undefined;
    if (!call) throw new Error("approval_changed");
    return () => { sessionRules.set(sessionKey(call.attachmentId, call.connectionId, call.operationKey), call); };
  }
  const inserted = db.prepare(`INSERT INTO approval_rules (rule_id, agent_id, connection_id, operation_key, created_at)
    SELECT ?, a.agent_id, json_extract(i.resource_address, '$.connectionId'), json_extract(i.resource_address, '$.operationKey'), ?
    FROM invocations i JOIN attachments a ON a.attachment_id = i.attachment_id
    WHERE i.invocation_id = ? AND i.lifecycle_state = 'approval_pending' AND json_extract(i.resource_address, '$.schema') = 'ResourceAddressV1'
    ON CONFLICT (agent_id, connection_id, operation_key) DO UPDATE SET created_at = excluded.created_at
    WHERE NOT EXISTS (SELECT 1 FROM held_removals h WHERE h.kind = 'approval_rule' AND h.item_id = approval_rules.rule_id)`).run(randomUUID(), at, invocationId);
  if (inserted.changes !== 1) throw new Error("approval_changed");
  const given = db.prepare("SELECT a.agent_id AS agentId, json_extract(i.resource_address, '$.connectionId') AS connectionId, json_extract(i.resource_address, '$.operationKey') AS operationKey FROM invocations i JOIN attachments a ON a.attachment_id = i.attachment_id WHERE i.invocation_id = ?").get(invocationId) as { agentId: string; connectionId: string; operationKey: string } | undefined;
  if (given !== undefined) db.prepare("DELETE FROM approval_rules_ended WHERE agent_id = ? AND connection_id = ? AND operation_key = ?").run(given.agentId, given.connectionId, given.operationKey);
  return undefined;
};

/** The tools of one connection this harness may always call with no card, as the owner set them on a tool row. Any other Always allow there ends. One that already ended starts again from now. */
export const setAlwaysAllowed = (db: DatabaseSync, agentId: string, connectionId: string, names: readonly string[], at: string, lifetimeMs?: number): void => {
  const kept = JSON.stringify([...new Set(names)]);
  if (lifetimeMs !== undefined) db.prepare("DELETE FROM approval_rules WHERE agent_id = ? AND connection_id = ? AND created_at < ?").run(agentId, connectionId, new Date(Date.parse(at) - lifetimeMs).toISOString());
  db.prepare("DELETE FROM held_removals WHERE kind = 'approval_rule' AND item_id IN (SELECT rule_id FROM approval_rules WHERE agent_id = ? AND connection_id = ?)").run(agentId, connectionId);
  db.prepare("DELETE FROM approval_rules WHERE agent_id = ? AND connection_id = ? AND operation_key NOT IN (SELECT value FROM json_each(?))").run(agentId, connectionId, kept);
  db.prepare("DELETE FROM approval_rules_ended WHERE agent_id = ? AND connection_id = ? AND operation_key IN (SELECT value FROM json_each(?))").run(agentId, connectionId, kept);
  for (const name of new Set(names)) db.prepare("INSERT INTO approval_rules (rule_id, agent_id, connection_id, operation_key, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (agent_id, connection_id, operation_key) DO NOTHING").run(randomUUID(), agentId, connectionId, name, at);
};

/** Whether these names Always allow a tool this harness has no live Always allow for now on this connection. */
export const alwaysAllowAdds = (db: DatabaseSync, agentId: string, connectionId: string, names: readonly string[], at: string, lifetimeMs?: number): boolean => {
  const since = lifetimeMs === undefined ? "" : new Date(Date.parse(at) - lifetimeMs).toISOString();
  const given = new Set((db.prepare(`SELECT operation_key FROM approval_rules r WHERE agent_id = ? AND connection_id = ? AND created_at >= ? AND ${live}`).all(agentId, connectionId, since) as Array<{ operation_key: string }>).map((row) => row.operation_key));
  return names.some((name) => !given.has(name));
};

/** Notes where this waiting call was answered outside the Connect window: a macOS notification, the harness's own prompt, its model, or the owner's press in Enclavis. A call that no longer waits keeps what it had. */
export const noteAnsweredVia = (db: DatabaseSync, invocationId: string, at: string, via: "notification" | "harness" | "model" | "press" = "notification"): boolean => {
  return db.prepare("INSERT INTO approval_answers (invocation_id, via, answered_at) SELECT invocation_id, ?, ? FROM invocations WHERE invocation_id = ? AND lifecycle_state = 'approval_pending' ON CONFLICT (invocation_id) DO NOTHING").run(via, at, invocationId).changes === 1;
};

/** Notes that the person said no to this call in the harness's own prompt, with no card in Connect, so Activity says they denied it there. */
export const noteDeniedInHarness = (db: DatabaseSync, invocationId: string, at: string): void => {
  db.prepare("INSERT INTO approval_answers (invocation_id, via, answered_at) VALUES (?, 'harness', ?) ON CONFLICT (invocation_id) DO NOTHING").run(invocationId, at);
};

/** Notes that the owner's trust setting let this call through with no card, so Activity says so. */
export const noteAllowedBySetting = (db: DatabaseSync, invocationId: string, at: string): void => {
  db.prepare("INSERT INTO approval_answers (invocation_id, via, answered_at) VALUES (?, 'setting', ?) ON CONFLICT (invocation_id) DO NOTHING").run(invocationId, at);
};

/** Whether the owner always allows this call from the harness behind this attachment. An Always allow older than `lifetimeMs` has ended, and is removed here. */
export const approvalRemembered = (db: DatabaseSync, attachmentId: string, connectionId: string, operationKey: string, lifetimeMs?: number): boolean => {
  if (sessionRules.has(sessionKey(attachmentId, connectionId, operationKey))) return true;
  const since = lifetimeMs === undefined ? "" : new Date(Date.now() - lifetimeMs).toISOString();
  db.prepare("DELETE FROM approval_rules WHERE agent_id = (SELECT agent_id FROM attachments WHERE attachment_id = ?) AND connection_id = ? AND operation_key = ? AND created_at < ?").run(attachmentId, connectionId, operationKey, since);
  return db.prepare(`SELECT 1 AS hit FROM approval_rules r JOIN attachments a ON a.agent_id = r.agent_id WHERE a.attachment_id = ? AND r.connection_id = ? AND r.operation_key = ? AND ${live}`).get(attachmentId, connectionId, operationKey) !== undefined;
};

export const listApprovalRules = (db: DatabaseSync): readonly ApprovalRuleRow[] =>
  (db.prepare(`SELECT rule_id, agent_id, connection_id, operation_key, created_at FROM approval_rules r WHERE ${live} ORDER BY created_at, rule_id`).all() as Array<{ rule_id: string; agent_id: string; connection_id: string; operation_key: string; created_at: string }>)
    .map((row) => ({ ruleId: row.rule_id, agentId: row.agent_id, connectionId: row.connection_id, operationKey: row.operation_key, createdAt: row.created_at }));

export const approvalRuleExists = (db: DatabaseSync, ruleId: string): boolean =>
  db.prepare("SELECT 1 AS hit FROM approval_rules WHERE rule_id = ?").get(ruleId) !== undefined;

export const forgetApprovalRule = (db: DatabaseSync, ruleId: string): void => { db.prepare("DELETE FROM approval_rules WHERE rule_id = ?").run(ruleId); };

/** Ends every "Always allow" for one tool, including any whose Forget waits for Undo. Answers the harnesses that had one in force. */
export const endApprovalRules = (db: DatabaseSync, connectionId: string, operationKey: string): readonly string[] => {
  // A changed tool also invalidates permissions that were granted only for this session.
  for (const [key, call] of sessionRules) if (call.connectionId === connectionId && call.operationKey === operationKey) sessionRules.delete(key);
  const ended = (db.prepare(`SELECT agent_id FROM approval_rules r WHERE connection_id = ? AND operation_key = ? AND ${live} ORDER BY created_at, rule_id`).all(connectionId, operationKey) as Array<{ agent_id: string }>).map((row) => row.agent_id);
  db.prepare("DELETE FROM held_removals WHERE kind = 'approval_rule' AND item_id IN (SELECT rule_id FROM approval_rules WHERE connection_id = ? AND operation_key = ?)").run(connectionId, operationKey);
  db.prepare("DELETE FROM approval_rules WHERE connection_id = ? AND operation_key = ?").run(connectionId, operationKey);
  return ended;
};

/** Ends every Always allow for these tools because their source changed what they take, whether they write or what they say they do. Each harness that had one is asked again, with the reason, after a restart too. */
export const endRulesOnToolChange = (db: DatabaseSync, connectionId: string, operationKeys: readonly string[], at: string): void => {
  for (const key of operationKeys) for (const agentId of endApprovalRules(db, connectionId, key)) db.prepare("INSERT INTO approval_rules_ended (agent_id, connection_id, operation_key, ended_at) VALUES (?, ?, ?, ?) ON CONFLICT (agent_id, connection_id, operation_key) DO UPDATE SET ended_at = excluded.ended_at").run(agentId, connectionId, key, at);
};

/** Whether this harness's Always allow for this tool ended because the tool changed, and it has not been given again. */
export const allowEndedByChange = (db: DatabaseSync, agentId: string, connectionId: string, operationKey: string): boolean =>
  db.prepare("SELECT 1 AS hit FROM approval_rules_ended WHERE agent_id = ? AND connection_id = ? AND operation_key = ?").get(agentId, connectionId, operationKey) !== undefined;
