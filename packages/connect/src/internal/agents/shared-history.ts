import { lstatSync, realpathSync, statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { openForeignReadOnly } from "../persistence/foreign-database.js";
import { sha256 } from "../persistence/memory-store.js";
import { pastHomes, privateOpenCodeMail } from "./memory-backfill-read.js";
import { harnessNotes, promptMarker, sessionMarker } from "./memory-mode.js";
import { grantedSession, sessionKeyFor } from "./session-settings.js";
import { redactSecrets } from "./memory-redact.js";
import { visibleSession } from "./session-history.js";
import { sharedClaude } from "./shared-claude.js";
import { sharedCodex } from "./shared-codex.js";

type Message = { role: "user" | "assistant"; text: string; at: number };
const unavailable = () => new Error("This session is unavailable in your project.");

// Resolve the authoritative root before touching any messages. A migrated child or
// moved session must never fall back to the legacy copy of the same id.
function snapshot(path: string, id: string, folder: string) {
  const file = lstatSync(path);
  if (!file.isFile() || file.nlink !== 1 || realpathSync(path) !== path) throw unavailable();
  const native = openForeignReadOnly(path);
  try {
    native.exec("BEGIN");
    const v2 = native.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_v2'").get()
      && native.prepare("SELECT 1 FROM session_v2 WHERE id = ?").get(id);
    const table = v2 ? "session_v2" : "session";
    const columns = new Set(native.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
    const excluded = ["time_archived", "workspace_id", "fork_session_id", "fork", "revert", "revert_message_id"]
      .filter(column => columns.has(column)).map(column => ` AND ${column} IS NULL`).join("");
    const root = native.prepare(`SELECT id, directory, time_updated FROM ${table}
      WHERE id = ? AND parent_id IS NULL${excluded}`).get(id);
    if (root?.id !== id || root.directory !== folder) throw unavailable();
    if (v2 && native.prepare("SELECT 1 FROM session_message WHERE session_id = ? AND type = 'location-switched'").get(id)) throw unavailable();

    // Keep every message (including the mutable tail) in the fingerprint. Only
    if (privateOpenCodeMail(native, v2 ? "session_v2" : "session", id)) throw unavailable();
    // project plain text out of parts; tools and reasoning never leave SQLite.
    const split = v2 && native.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_part'").get();
    // Part rows can be enabled between turns. Select the storage layout per
    // message, never merge two copies of the same answer.
    const partJoin = split ? `LEFT JOIN session_part s ON m.type='assistant' AND s.message_id=m.id AND s.session_id=m.session_id
      LEFT JOIN json_each(CASE WHEN s.message_id IS NOT NULL THEN json_array(json(s.data))
        WHEN m.type='assistant' THEN json_extract(m.data,'$.content') END) p ON m.type='assistant'` : `LEFT JOIN json_each(m.data,'$.content') p ON m.type='assistant'`;
    const rows = native.prepare(v2 ? `
      SELECT m.id, m.seq, m.time_created, m.type AS role, json_type(m.data) AS shape,
        json_extract(m.data,'$.time.completed') AS completed, json_extract(m.data,'$.finish') AS finish,
        json_type(m.data,'$.error') AS error, json_type(m.data,'$.content') AS content,
        json_extract(m.data,'$.outcome') AS outcome,
        ${split ? "s.message_id IS NOT NULL" : "0"} AS separate,
        ${split ? "CASE WHEN s.message_id IS NOT NULL THEN s.ordinal ELSE p.key END" : "p.key"} AS part,
        CASE WHEN m.type='user' THEN 'text' WHEN p.type='object' THEN json_extract(p.value,'$.type') END AS kind,
        json_extract(CASE WHEN m.type='user' THEN m.data ELSE p.value END,'$.synthetic') AS synthetic,
        json_extract(CASE WHEN m.type='user' THEN m.data ELSE p.value END,'$.ignored') AS ignored,
        CASE WHEN m.type='user' AND json_type(m.data,'$.text')='text' THEN json_extract(m.data,'$.text')
             WHEN p.type='object' AND json_extract(p.value,'$.type')='text' AND json_type(p.value,'$.text')='text'
             THEN json_extract(p.value,'$.text') END AS text
      FROM session_message m ${partJoin}
      WHERE m.session_id = ? ORDER BY m.seq, part` : `
      SELECT m.id, m.time_created, json_extract(m.data,'$.role') AS role, json_type(m.data) AS shape,
        json_extract(m.data,'$.time.completed') AS completed, json_extract(m.data,'$.finish') AS finish,
        json_type(m.data,'$.error') AS error, json_extract(m.data,'$.path.cwd') AS cwd,
        p.id AS part, json_extract(p.data,'$.type') AS kind,
        json_extract(p.data,'$.synthetic') AS synthetic, json_extract(p.data,'$.ignored') AS ignored,
        CASE WHEN json_extract(p.data,'$.type')='text' AND json_type(p.data,'$.text')='text' THEN json_extract(p.data,'$.text') END AS text
      FROM message m LEFT JOIN part p ON p.message_id=m.id AND p.session_id=m.session_id
      WHERE m.session_id = ? ORDER BY m.time_created, m.id, p.id`).all(id);

    const messages: Message[] = [];
    // Current OpenCode marks the end of an execution separately from the
    // streamed assistant step. Never publish a failed or interrupted turn.
    const markers = v2 && (columns.has("time_idle") || columns.has("outcome") || rows.some(row => row.role === "idle"));
    let committed = 0;
    let pending: Message | undefined;
    let unfinished = false;
    for (let i = 0; i < rows.length;) {
      const first = rows[i]!;
      const { role, completed, finish, cwd } = first;
      if (typeof first.id !== "string" || !first.id || first.shape !== "object" || !Number.isSafeInteger(first.time_created)
        || (cwd != null && cwd !== folder) || (v2 && !Number.isSafeInteger(first.seq))) throw unavailable();
      const parts: string[] = [];
      while (i < rows.length && rows[i]!.id === first.id) {
        const row = rows[i++]!;
        if (role !== "user" && role !== "assistant") continue;
        if (row.separate && !Number.isSafeInteger(row.part)) throw unavailable();
        if (typeof row.kind !== "string" || !row.kind) {
          if (role === "assistant" && row.part == null && (completed == null || first.error != null)) continue;
          throw unavailable();
        }
        if (row.kind !== "text") {
          if (v2 && row.kind !== "tool" && row.kind !== "reasoning") throw unavailable();
          continue;
        }
        if (typeof row.text !== "string" || /\[truncated\]|<truncated(?:_content)?\s*\/?>/i.test(row.text)) throw unavailable();
        if (role === "user" && (sessionMarker.test(row.text) || promptMarker.test(row.text.trim())
          || promptMarker.test(row.text.replace(harnessNotes, "").trim()))) throw unavailable();
        if (!row.synthetic && !row.ignored) parts.push(row.text);
      }
      const text = parts.join("\n").trim();
      if (role === "user") {
        const prompt = text.replace(harnessNotes, "").trim();
        if (pending || !prompt || sessionMarker.test(prompt) || promptMarker.test(prompt)) throw unavailable();
        pending = { role: "user", text: redactSecrets(prompt), at: Number(first.time_created) };
      } else if (role === "assistant") {
        // A failed step or a stream with no parts may precede a successful
        // retry. Only a complete stop can supply the answer to this prompt.
        if (completed == null || finish == null || first.error != null) {
          unfinished = true;
          continue;
        }
        if (!Number.isSafeInteger(completed) || Number(completed) <= 0) throw unavailable();
        if (v2 && first.content !== "array" && !(first.separate && first.content == null)) throw unavailable();
        if (finish !== "stop" || !text || (unfinished && !markers)) continue;
        if (!pending) throw unavailable();
        messages.push(pending, { role: "assistant", text: redactSecrets(text), at: Number(completed) });
        unfinished = false;
        pending = undefined;
      } else if (markers && role === "idle") {
        if (first.outcome === "succeeded" && first.error == null && !unfinished) committed = messages.length;
        else if (first.outcome !== "interrupted" && first.outcome !== "failed") throw unavailable();
        messages.length = committed;
        pending = undefined;
        unfinished = false;
      } else if (!v2 || !["agent-switched", "model-switched", "synthetic", "system", "skill", "shell", "compaction"].includes(String(role))) throw unavailable();
    }
    if (markers) messages.length = committed;
    if (!messages.length) throw unavailable();
    return { messages, digest: sha256(JSON.stringify([file.dev, file.ino, root, rows])) };
  } finally { native.close(); }
}

export async function readSharedHistory(db: DatabaseSync, projectKey: string, agent: string, session: string, folder: string,
  fail?: (reason: "codex_turn" | "codex_record" | "codex_part") => void) {
  if (!projectKey || !session || !folder) throw unavailable();
  const check = () => {
    if (realpathSync(folder) !== folder || !statSync(folder).isDirectory() || sessionKeyFor(db, folder) !== projectKey
      || !grantedSession(db, projectKey)
      || !visibleSession(db, sha256(session))) throw unavailable();
  };
  try {
    check();
    const history = agent === "claude-code" ? sharedClaude(folder, session)
      : agent === "codex" ? sharedCodex(folder, session, fail)
      : agent === "opencode" ? snapshot(pastHomes().opencode, session, folder) : undefined;
    if (!history) throw unavailable();
    const { messages } = history;
    return { messages, current: (): boolean => {
      try {
        check();
        return "current" in history ? history.current() : snapshot(pastHomes().opencode, session, folder).digest === history.digest;
      } catch { return false; }
    } };
  } catch { throw unavailable(); }
}
