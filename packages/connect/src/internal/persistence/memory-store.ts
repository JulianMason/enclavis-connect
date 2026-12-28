import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { TRUST, trustOn } from "../trust/trust-settings.js";

/** The caller Brain's own model calls run as. Usage names it Brain. */
export const memoryAgentId = "connect-memory";
/** The pass the repair doctor asks the owner's model under. Brain never learns from it. */
export const doctorAgentId = "connect-doctor";
/** The caller a connected service's items are queued under, so its mode and Usage show as one. */
export const servicesAgentId = "connected-services";

/** Undefined while private, otherwise the last time learning resumed (empty if never interrupted).
 * Replay only this harness and home, in commit order: clearing an override can also make a harness private. */
export const memoryLearningSince = (db: DatabaseSync, agentId: string): string | undefined => {
  if (!trustOn(db, "memory_learn", { agentId })) return undefined;
  const changes = db.prepare("SELECT scope, origin, value_json, at FROM trust_changes WHERE key = 'memory_learn' AND scope IN ('home', ?) ORDER BY seq");
  let home: boolean | undefined, harness: boolean | undefined, owner: boolean | undefined;
  let enabled: boolean = TRUST.memory_learn.value;
  let since = "";
  for (const row of changes.iterate(`harness:${agentId}`)) {
    const value = row.value_json === '"inherit"' ? undefined : row.value_json === "true";
    if (row.scope === "home") home = value;
    else if (row.origin === "harness") harness = value;
    else owner = value;
    const next = owner ?? harness ?? home ?? TRUST.memory_learn.value;
    if (!enabled && next) since = String(row.at);
    enabled = next;
  }
  return since;
};

export type MemorySessionMode = "learn_only" | "private";
export interface MemorySessionRow {
  readonly sessionHash: string;
  readonly agentId: string;
  readonly project: string | null;
  readonly mode: MemorySessionMode | null;
  readonly snapshotText: string | null;
  readonly snapshotAt: string | null;
  readonly seenAt: string;
  readonly prefixFingerprint: string | null;
  readonly lastHumanDigest: string | null;
  readonly noInject: boolean;
}

export const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
/** This Connect as brain sync names it: the same short id its item ids carry. */
export const syncDevice = (database: DatabaseSync): string =>
  // SAFETY: the one row of connect_installation.
  sha256((database.prepare("SELECT installation_identity FROM connect_installation WHERE singleton = 1").get() as { installation_identity: string }).installation_identity).slice(0, 16);
/** A connected service item an agent opened, kept in the change log as brain.changes' source op: ids only, never text. */
export const noteSourceOpened = (db: DatabaseSync, source: { readonly connectionId: string; readonly service: string; readonly itemId: string } | undefined): void => {
  if (source !== undefined) db.prepare("INSERT INTO memory_changes (source_json) VALUES (?)").run(JSON.stringify({ ...source, at: new Date().toISOString(), how: "opened" }));
};
/** Cents Brain's own calls billed as money cost since this ISO time, as priced or reported. A plan's calls are not money spent. */
export const memorySpentSince = (db: DatabaseSync, since: string): number => {
  // SAFETY: one aggregate row.
  const row = db.prepare("SELECT coalesce(sum(coalesce(invocation_attempts.cost_usd, invocation_attempts.estimated_cost_usd, 0)), 0) AS usd FROM invocation_attempts JOIN invocations USING (invocation_id) WHERE invocations.attachment_id = ? AND invocations.created_at >= ? AND invocation_attempts.billing IS NOT 'plan'").get(`grant:${memoryAgentId}`, since) as { usd: number };
  return Number(row.usd) * 100;
};
/** Text length over four, the usual rough token count. */
export const roughTokens = (text: string): number => Math.ceil(text.length / 4);

type SessionColumns = { session_hash: string; agent_id: string; project: string | null; mode: MemorySessionMode | null; snapshot_text: string | null; snapshot_at: string | null; seen_at: string; prefix_fingerprint: string | null; last_human_digest: string | null; no_inject: number };
export const readMemorySession = (db: DatabaseSync, sessionHash: string): MemorySessionRow | undefined => {
  // SAFETY: one primary key row of memory_sessions with the named columns.
  const row = db.prepare("SELECT session_hash, agent_id, project, mode, snapshot_text, snapshot_at, seen_at, prefix_fingerprint, last_human_digest, no_inject FROM memory_sessions WHERE session_hash = ?").get(sessionHash) as SessionColumns | undefined;
  return row === undefined ? undefined : { sessionHash: row.session_hash, agentId: row.agent_id, project: row.project, mode: row.mode, snapshotText: row.snapshot_text, snapshotAt: row.snapshot_at, seenAt: row.seen_at, prefixFingerprint: row.prefix_fingerprint, lastHumanDigest: row.last_human_digest, noInject: row.no_inject === 1 };
};

/**
 * Makes the session row when it is new and marks it seen now. A backfill reads the session only up to when Connect first saw it.
 * The project is the call's own, already resolved: null after a move to the home folder means no project now, not unknown.
 */
export const touchMemorySession = (db: DatabaseSync, sessionHash: string, agentId: string, project: string | null, at: string): void => {
  db.prepare(`INSERT INTO memory_sessions (session_hash, agent_id, project, seen_at, first_seen_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (session_hash) DO UPDATE SET seen_at = excluded.seen_at, project = excluded.project,
      snapshot_text = CASE WHEN memory_sessions.project IS excluded.project THEN memory_sessions.snapshot_text END,
      last_human_digest = CASE WHEN memory_sessions.project IS excluded.project THEN memory_sessions.last_human_digest END`).run(sessionHash, agentId, project, at, at);
};

/**
 * One human message and the answer to it. Tool rounds that follow the same message add their
 * answer text to that turn, so the turn ends with the final answer, not the first.
 */
/** A Brain scope: "own" for the member's own brain, else a workspace id as the cloud names it. */
export const brainScope = (value: unknown): string | undefined => typeof value === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(value) ? value : undefined;

export const keepMemoryTurn = (db: DatabaseSync, turn: { readonly sessionHash: string; readonly agentId: string; readonly project: string | null; readonly at: string; readonly humanDigest: string; readonly userText: string; readonly assistantText: string; readonly scope?: string }): void => {
  const scope = turn.scope ?? "own";
  db.exec("BEGIN IMMEDIATE");
  try {
    const before = readMemorySession(db, turn.sessionHash);
    // An older request may settle after a move. Its answer belongs to the old
    // queue, but must not move the current session or overwrite its digest.
    if (before?.mode === "private" || before && before.agentId !== turn.agentId) { db.exec("COMMIT"); return; }
    if (!before) touchMemorySession(db, turn.sessionHash, turn.agentId, turn.project, turn.at);
    // Injection may already have moved the session. Only the queued turn itself can
    // establish that this is another tool round, including after a selective forget.
    const last = before?.project === turn.project && before.lastHumanDigest === turn.humanDigest
      ? db.prepare("SELECT id, agent_id, project, user_text, scope FROM memory_turns WHERE session_hash = ? ORDER BY id DESC LIMIT 1").get(turn.sessionHash) : undefined;
    if (last && last.agent_id === turn.agentId && last.project === turn.project && last.scope === scope && last.user_text === turn.userText) {
      if (turn.assistantText.length > 0) db.prepare("UPDATE memory_turns SET assistant_text = assistant_text || char(10) || ?, tokens = tokens + ? WHERE id = ?").run(turn.assistantText, roughTokens(turn.assistantText), last.id);
    } else {
      db.prepare("UPDATE memory_sessions SET last_human_digest = ? WHERE session_hash = ? AND project IS ?").run(turn.humanDigest, turn.sessionHash, turn.project);
      db.prepare("INSERT INTO memory_turns (session_hash, agent_id, project, at, user_text, assistant_text, tokens, scope) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(turn.sessionHash, turn.agentId, turn.project, turn.at, turn.userText, turn.assistantText, roughTokens(turn.userText) + roughTokens(turn.assistantText), scope);
    }
    db.exec("COMMIT");
  } catch (error) { try { db.exec("ROLLBACK"); } catch { /* the failed statement already ended it */ } throw error; }
};

/** A session marker only ever makes the session stricter. */
export const setMemorySessionMode = (db: DatabaseSync, sessionHash: string, mode: MemorySessionMode): void => {
  db.prepare("UPDATE memory_sessions SET mode = ? WHERE session_hash = ? AND (mode IS NULL OR (mode = 'learn_only' AND ? = 'private'))").run(mode, sessionHash, mode);
  if (mode === "private") {
    db.prepare("DELETE FROM memory_turns WHERE session_hash = ?").run(sessionHash);
    db.prepare("UPDATE memory_sessions SET snapshot_text = NULL, last_human_digest = NULL WHERE session_hash = ?").run(sessionHash);
  }
};
