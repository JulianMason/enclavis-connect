import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

/** The caller Brain's own model calls run as. Usage names it Brain. */
export const memoryAgentId = "connect-memory";
/** The pass the repair doctor asks the owner's model under. Brain never learns from it. */
export const doctorAgentId = "connect-doctor";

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
/** Cents Brain's own calls cost since this ISO time, as priced or reported. */
export const memorySpentSince = (db: DatabaseSync, since: string): number => {
  // SAFETY: one aggregate row.
  const row = db.prepare("SELECT coalesce(sum(coalesce(invocation_attempts.cost_usd, invocation_attempts.estimated_cost_usd, 0)), 0) AS usd FROM invocation_attempts JOIN invocations USING (invocation_id) WHERE invocations.attachment_id = ? AND invocations.created_at >= ?").get(`grant:${memoryAgentId}`, since) as { usd: number };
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
  db.prepare("INSERT INTO memory_sessions (session_hash, agent_id, project, seen_at, first_seen_at) VALUES (?1, ?2, ?3, ?4, ?4) ON CONFLICT (session_hash) DO UPDATE SET seen_at = excluded.seen_at, project = excluded.project").run(sessionHash, agentId, project, at);
};

/**
 * One human message and the answer to it. Tool rounds that follow the same message add their
 * answer text to that turn, so the turn ends with the final answer, not the first.
 */
export const keepMemoryTurn = (db: DatabaseSync, turn: { readonly sessionHash: string; readonly agentId: string; readonly project: string | null; readonly at: string; readonly humanDigest: string; readonly userText: string; readonly assistantText: string }): void => {
  db.exec("BEGIN IMMEDIATE");
  try {
    const before = readMemorySession(db, turn.sessionHash);
    touchMemorySession(db, turn.sessionHash, turn.agentId, turn.project, turn.at);
    if (before?.lastHumanDigest === turn.humanDigest) {
      if (turn.assistantText.length > 0) db.prepare("UPDATE memory_turns SET assistant_text = assistant_text || char(10) || ?, tokens = tokens + ? WHERE id = (SELECT max(id) FROM memory_turns WHERE session_hash = ?)").run(turn.assistantText, roughTokens(turn.assistantText), turn.sessionHash);
    } else {
      db.prepare("UPDATE memory_sessions SET last_human_digest = ? WHERE session_hash = ?").run(turn.humanDigest, turn.sessionHash);
      db.prepare("INSERT INTO memory_turns (session_hash, agent_id, project, at, user_text, assistant_text, tokens) VALUES (?, ?, ?, ?, ?, ?, ?)").run(turn.sessionHash, turn.agentId, turn.project, turn.at, turn.userText, turn.assistantText, roughTokens(turn.userText) + roughTokens(turn.assistantText));
    }
    db.exec("COMMIT");
  } catch (error) { try { db.exec("ROLLBACK"); } catch { /* the failed statement already ended it */ } throw error; }
};

/** A session marker only ever makes the session stricter. */
export const setMemorySessionMode = (db: DatabaseSync, sessionHash: string, mode: MemorySessionMode): void => {
  db.prepare("UPDATE memory_sessions SET mode = ? WHERE session_hash = ? AND (mode IS NULL OR (mode = 'learn_only' AND ? = 'private'))").run(mode, sessionHash, mode);
};
