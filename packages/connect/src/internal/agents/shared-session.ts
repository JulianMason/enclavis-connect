import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { grantRevision, sessionKeyFor } from "./session-settings.js";
import { projectKeyOf, sessionScope } from "./memory-project.js";
import type { DatabaseSync } from "node:sqlite";
import type { MemoryChangeV1 } from "../../contracts/memory-types.js";
import { sha256 } from "../persistence/memory-store.js";
import { visibleSession } from "./session-history.js";
import { readSharedHistory } from "./shared-history.js";

type Request = Extract<MemoryChangeV1, { op: "shared_link" | "shared_read" | "shared_unlink" }>;
type Source = { agent: string; session: string };

// Native answers don't identify transient linked input. Keep the historical
// exclusion after unlink, without changing live mode, snapshots or prior turns.
function excludeLinkedHistory(db: DatabaseSync, session: string, project: string | null, agent = "opencode") {
  const hash = sha256(session);
  const changed = db.prepare(`INSERT INTO memory_sessions (session_hash, agent_id, project, seen_at, first_seen_at)
    VALUES (?, ?, ?, ?, NULL) ON CONFLICT(session_hash) DO UPDATE SET first_seen_at = NULL
    WHERE agent_id = excluded.agent_id AND first_seen_at IS NOT NULL`).run(hash, agent, project, new Date().toISOString());
  if (!changed.changes && !db.prepare("SELECT 1 FROM memory_sessions WHERE session_hash = ? AND agent_id = ? AND first_seen_at IS NULL").get(hash, agent)) return false;
  if (changed.changes) db.prepare("UPDATE memory_backfill_sources SET skip = 'live' WHERE session_hash = ? AND skip IS NULL").run(hash);
  return true;
}

// Protect pre-upgrade links before consent removal can cascade away membership.
export function protectExistingLinks(db: DatabaseSync) {
  for (const row of db.prepare("SELECT DISTINCT session, project FROM shared_sources WHERE agent = 'opencode'").all()) {
    const scope = sessionScope(String(row.project));
    // Never access a historical folder at startup. A conflicting agent identity
    // already excludes this session in notLive and must not be overwritten.
    excludeLinkedHistory(db, String(row.session), scope?.startsWith("registered:") ? scope : null);
  }
}

// Keep ordering and fingerprints locally. Recheck the native text and access on every read.
export type SharedStage = "admission" | "snapshot" | "prefix" | "exclusion" | "grant" | "data_version" | "codex_turn" | "codex_record" | "codex_part";
export async function sharedSession(db: DatabaseSync, request: Request, resume?: (current: () => boolean, protect: () => boolean) => void,
  stage?: (stage: SharedStage) => void) {
  stage?.("admission");
  const { project, folder } = request;
  const grant = grantRevision(db, project);
  const version = () => db.prepare("PRAGMA data_version").get()?.data_version;
  const before = version();
  const conversationId = request.conversationId ?? randomBytes(16).toString("hex");
  const unavailable = new Error("Shared session unavailable");
  if (realpathSync.native(folder) !== folder) throw unavailable;
  const legacy = request.op === "shared_unlink" ? projectKeyOf(folder) : null;
  if (sessionKeyFor(db, folder) !== project && project !== legacy) throw unavailable;
  const sources = () => {
    const rows = db.prepare("SELECT agent, session, project, folder FROM shared_sources WHERE conversation = ? ORDER BY rowid").all(conversationId);
    if (rows.some(row => row.folder !== folder || (row.project !== project && row.project !== legacy))) throw unavailable;
    return rows as Source[];
  };
  const initial = sources();
  if (request.conversationId ? !initial.length : request.op !== "shared_link" || initial.length) throw unavailable;
  if (request.op === "shared_unlink") {
    // Legacy links can still be removed from the exact native folder, never read.
    if (!db.prepare("DELETE FROM shared_sources WHERE conversation = ? AND folder = ? AND project IN (?, ?)").run(conversationId, folder, project, legacy).changes) throw unavailable;
    return { conversationId };
  }
  if (request.op === "shared_read") {
    const { member, after } = request;
    if (!Number.isSafeInteger(after) || after < 0 || (member && !initial.some(s => s.agent === member.agent && s.session === member.session))) throw unavailable;
    // A concurrent poll may append events while we take native snapshots.
    // The caller's cursor must already exist when this read starts.
    if (after && !db.prepare("SELECT 1 FROM shared_events WHERE conversation = ? AND sequence = ?").get(conversationId, after)) throw unavailable;
  }
  const linked = [...initial];
  if (request.op === "shared_link") {
    if (initial.some(s => s.agent === request.agent)) throw unavailable;
    linked.push({ agent: request.agent, session: request.session });
  }
  stage?.("snapshot");
  const histories = await Promise.all(linked.map(({ agent, session }) => readSharedHistory(db, project, agent, session, folder, stage)));
  db.exec("BEGIN IMMEDIATE");
  try {
    stage?.("admission");
    if (JSON.stringify(initial) !== JSON.stringify(sources()) || linked.some(s => !visibleSession(db, sha256(s.session)))) throw unavailable;
    if (grant !== grantRevision(db, project)) { stage?.("grant"); throw unavailable; }
    if (before !== version()) { stage?.("data_version"); throw unavailable; }
    if (request.op === "shared_link") db.prepare("INSERT INTO shared_sources VALUES (?, ?, ?, ?, ?)").run(conversationId, project, folder, request.agent, request.session);
    stage?.("prefix");
    const prior = db.prepare("SELECT sequence, agent, digest FROM shared_events WHERE conversation = ? ORDER BY sequence").all(conversationId);
    let revision = prior.length;
    // A cursor can only refer to the durable prefix. A guessed future cursor
    // must not silently skip a turn first discovered by this very read.
    if (request.op === "shared_read" && request.after > revision) throw unavailable;
    if (prior.some((row, i) => row.sequence !== i + 1 || !initial.some(s => s.agent === row.agent))) throw unavailable;
    const entries = [];
    for (const [index, { agent }] of linked.entries()) {
      const previous = prior.filter(row => row.agent === agent);
      const messages = histories[index]!.messages;
      if (messages.length < previous.length || previous.length % 2 || (index < initial.length && !previous.length)) throw unavailable;
      for (const [offset, message] of messages.entries()) {
        const digest = sha256(JSON.stringify([message.role, message.text, message.at]));
        const held = previous[offset];
        if (held && held.digest !== digest) throw unavailable;
        if (offset && message.at < messages[offset - 1]!.at) throw unavailable;
        if (!held || (request.op === "shared_read" && Number(held.sequence) > request.after)) entries.push({ message, held, agent, digest });
      }
    }
    const events = [];
    const insert = db.prepare("INSERT INTO shared_events VALUES (?, ?, ?, ?)");
    for (const { message, held, agent, digest } of entries.sort((a, b) => a.message.at - b.message.at)) {
      const sequence = held ? Number(held.sequence) : ++revision;
      if (!held) insert.run(conversationId, sequence, agent, digest);
      if (request.op === "shared_read") events.push({ sequence, eventId: `${conversationId}:${sequence}`, agent, role: message.role, text: message.text });
    }
    events.sort((a, b) => a.sequence - b.sequence);
    stage?.("snapshot");
    if (histories.some(history => !history.current())) throw unavailable;
    stage?.("admission");
    if (realpathSync.native(folder) !== folder || sessionKeyFor(db, folder) !== project) throw unavailable;
    const protect = () => {
      if (request.op !== "shared_read" || !request.member) return false;
      const scope = sessionScope(project);
      return excludeLinkedHistory(db, request.member.session, scope === folder ? projectKeyOf(folder) : scope ?? null, request.member.agent);
    };
    stage?.("exclusion");
    if (request.op === "shared_read" && request.member?.agent === "opencode" && !protect()) throw unavailable;
    stage?.("admission");
    resume?.(() => grant === grantRevision(db, project) && before === version()
      && JSON.stringify(initial) === JSON.stringify(sources()) && histories.every(history => history.current()), protect);
    db.exec("COMMIT");
    return { schema: "SharedSessionV1", conversationId, revision, events };
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}
