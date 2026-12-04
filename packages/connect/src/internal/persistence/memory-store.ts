import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

/** The caller Brain's own model calls run as. Usage names it Brain. */
export const memoryAgentId = "connect-memory";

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
/** Text length over four, the usual rough token count. */
export const roughTokens = (text: string): number => Math.ceil(text.length / 4);

type SessionColumns = { session_hash: string; agent_id: string; project: string | null; mode: MemorySessionMode | null; snapshot_text: string | null; snapshot_at: string | null; seen_at: string; prefix_fingerprint: string | null; last_human_digest: string | null; no_inject: number };
export const readMemorySession = (db: DatabaseSync, sessionHash: string): MemorySessionRow | undefined => {
  // SAFETY: one primary key row of memory_sessions with the named columns.
  const row = db.prepare("SELECT session_hash, agent_id, project, mode, snapshot_text, snapshot_at, seen_at, prefix_fingerprint, last_human_digest, no_inject FROM memory_sessions WHERE session_hash = ?").get(sessionHash) as SessionColumns | undefined;
  return row === undefined ? undefined : { sessionHash: row.session_hash, agentId: row.agent_id, project: row.project, mode: row.mode, snapshotText: row.snapshot_text, snapshotAt: row.snapshot_at, seenAt: row.seen_at, prefixFingerprint: row.prefix_fingerprint, lastHumanDigest: row.last_human_digest, noInject: row.no_inject === 1 };
};

/** Makes the session row when it is new and marks it seen now. */
export const touchMemorySession = (db: DatabaseSync, sessionHash: string, agentId: string, project: string | null, at: string): void => {
  db.prepare("INSERT INTO memory_sessions (session_hash, agent_id, project, seen_at) VALUES (?, ?, ?, ?) ON CONFLICT (session_hash) DO UPDATE SET seen_at = excluded.seen_at, project = coalesce(excluded.project, memory_sessions.project)").run(sessionHash, agentId, project, at);
};

/** A session marker only ever makes the session stricter. */
export const setMemorySessionMode = (db: DatabaseSync, sessionHash: string, mode: MemorySessionMode): void => {
  db.prepare("UPDATE memory_sessions SET mode = ? WHERE session_hash = ? AND (mode IS NULL OR (mode = 'learn_only' AND ? = 'private'))").run(mode, sessionHash, mode);
};
