import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as pause } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { projection } from "./opencode-projection.mjs";
import { fail } from "./scratch.mjs";

// Read-only proof from scratch Connect and native OpenCode stores.
// Evidence keeps counts and digests, never message bodies or grants.

// JSON.parse diagnostics can quote a grant or raw harness output in the journey report.
export function parse(text, label) {
  try { return JSON.parse(text); } catch { fail(`${label}: invalid JSON`); }
}

export const digest = text => createHash("sha256").update(text).digest("hex");

export function openEvidence(ctx, path) {
  ctx.checkIsolation();
  if (!path.startsWith(`${ctx.dir}/`) || realpathSync(path) !== path) fail("Unexpected scratch database path.");
  return new DatabaseSync(path, { readOnly: true, timeout: 250 });
}

// The scratch daemon must see both sides of the handoff. Config, grants and sessions stay distinct.
export const dataHome = (ctx, role) => role === "Sender" || role === "Review" ? join(ctx.home, ".local/share") : join(ctx.dir, role, "data");

export function nativeV2(ctx, role, session) {
  const db = openEvidence(ctx, join(dataHome(ctx, role), "opencode/opencode.db"));
  return projection(db, join(ctx.work, role === "Outside" ? "other" : "ledger"), role, session);
}

export function checkMemory(ctx, role, session) {
  const connect = openEvidence(ctx, join(ctx.data, "connect.sqlite"));
  try {
    assert.ok(!connect.prepare(`SELECT 1 FROM memory_sessions WHERE session_hash = ? AND (mode = 'private' OR agent_id = 'connect-memory')`)
      .get(digest(session)), `${role}: memory policy masks history`);
  } finally { connect.close(); }
}

export function memoryWitness(ctx, session, prompt) {
  const db = openEvidence(ctx, join(ctx.data, "connect.sqlite"));
  try {
    return db.prepare(`SELECT mode, snapshot_text IS NOT NULL AS snapshot, last_human_digest IS NOT NULL AS captured,
      (SELECT count(*) FROM memory_turns t WHERE t.session_hash = s.session_hash) AS queued,
      (SELECT count(*) FROM memory_turns t WHERE t.session_hash = s.session_hash AND instr(t.user_text, ?) > 0) AS matching,
      (SELECT count(*) FROM memory_turns t WHERE t.session_hash = s.session_hash AND instr(t.user_text, ?) > 0 AND trim(t.assistant_text) = 'DONE') AS final
      FROM memory_sessions s WHERE session_hash = ? AND agent_id = 'opencode'
      AND s.project = (SELECT 'registered:' || project_id || ':' || folder FROM projects WHERE name = 'ledger' AND folder = ?)`)
      .get(prompt, prompt, digest(session), realpathSync(join(ctx.work, "ledger")));
  } finally { db.close(); }
}

// Readers bound to the journey's model and OpenCode generation.
export const handoffEvidence = ({ modelKey, v2 }) => {
  // A CLI can stall before asking Connect, after a commit, or during shutdown.
  // Compare its events with actual scratch receipts, never a transcript or a bearer.
  function receipts(ctx) {
    const db = openEvidence(ctx, join(ctx.data, "connect.sqlite"));
    try {
      db.exec("BEGIN");
      return {
        attempts: db.prepare(`SELECT count(*) AS total, count(*) FILTER (WHERE upstream_model_id <> ?) AS other,
          (SELECT count(*) FROM invocation_attempts_unreadable) AS unreadable,
          count(*) FILTER (WHERE failure_reason = 'connection_busy') AS busy,
          count(*) FILTER (WHERE terminal_class = 'provider_refusal') AS refused,
          max(first_reply_ms) AS maxFirstReplyMs, max(reply_ms) AS maxReplyMs,
          count(*) FILTER (WHERE status = 'admitted') AS pending, count(*) FILTER (WHERE terminal_class = 'success') AS successful,
          count(*) FILTER (WHERE status = 'settled' AND terminal_class <> 'success') AS unsuccessful,
          count(*) FILTER (WHERE terminal_class = 'partial_stream') AS partial,
          count(*) FILTER (WHERE terminal_class = 'effect_unknown') AS unknown FROM invocation_attempts`).get(modelKey),
        claims: db.prepare(`SELECT CASE WHEN task IN ('Sender','Design','Review','Observer','Outside') THEN task ELSE 'unknown' END AS role
          FROM project_claims ORDER BY role`).all().map(row => row.role),
        actions: db.prepare(`SELECT action, refused, count(*) AS n FROM session_reads WHERE action IN
          ('claim_work','project_status','project_inbox','handoff_group','handoff_private','handoff_shared','list_sessions','read_session')
          GROUP BY action, refused ORDER BY action, refused`).all(),
        mail: db.prepare("SELECT count(*) AS total, count(recipient_run) AS targeted FROM project_handoffs").get(),
      };
    } finally { db.close(); }
  }

  // Count native parts even when the CLI has emitted no tool_use event.
  // Keep only counts, never message bodies, inputs or outputs.
  function nativeProgress(ctx, role, session) {
    if (v2) return nativeV2(ctx, role, session).progress;
    const db = openEvidence(ctx, join(dataHome(ctx, role), "opencode/opencode.db"));
    try {
      return db.prepare(`SELECT count(DISTINCT m.id) AS answers,
        count(DISTINCT m.id) FILTER (WHERE json_extract(m.data, '$.modelID') IS NOT ?
          OR json_extract(m.data, '$.providerID') IS NOT 'enclavis-connect') AS other,
        count(*) FILTER (WHERE json_extract(p.data, '$.tool') = 'connect_claim_work') AS claims,
        count(*) FILTER (WHERE json_extract(p.data, '$.tool') = 'connect_claim_work' AND json_extract(p.data, '$.state.status') = 'completed') AS claimed,
        count(*) FILTER (WHERE json_extract(p.data, '$.tool') = 'connect_handoff_group' AND json_extract(p.data, '$.state.status') = 'completed') AS sent
        FROM session s JOIN message m ON m.session_id = s.id
        LEFT JOIN part p ON p.message_id = m.id AND p.session_id = m.session_id AND json_extract(p.data, '$.type') = 'tool'
        WHERE s.parent_id IS NULL AND s.directory = ? AND (s.id = ? OR (? IS NULL AND s.title = ?))
          AND json_extract(m.data, '$.role') = 'assistant'`)
        .get(modelKey, join(ctx.work, role === "Outside" ? "other" : "ledger"), session ?? null, session ?? null, `${role}: claim`);
    } finally { db.close(); }
  }

  // Each settled two-turn control has just one privacy signal: the second tool event.
  function eventReceipt(ctx, role, turn, request, messages) {
    const { session, results: [receipt] } = turn;
    const sending = role === "Sender";
    const expected = sending ? ["connect_project_status", "connect_handoff_group"] : ["connect_claim_work", "connect_project_inbox"];
    const memory = memoryWitness(ctx, session, request);
    assert.ok(memory?.mode === "private" && !memory.snapshot && !memory.captured && !memory.queued,
      `${role}: private tool did not clear memory`);
    const db = openEvidence(ctx, join(dataHome(ctx, role), "opencode/opencode.db"));
    try {
      db.exec("BEGIN");
      const projection = v2 ? nativeV2(ctx, role, session) : undefined;
      if (v2) assert.ok(projection.progress.settled && !projection.markedAnswer, "Unsettled or marked v2 control");
      const prompts = projection?.prompts ?? db.prepare(`SELECT m.id, group_concat(json_extract(p.data,'$.text'), char(10) ORDER BY p.id) AS prompt,
        EXISTS (SELECT 1 FROM message a WHERE a.session_id = m.session_id AND json_extract(a.data,'$.parentID') = m.id
          AND json_extract(a.data,'$.role') = 'assistant' AND json_extract(a.data,'$.finish') = 'stop'
          AND json_extract(a.data,'$.time.completed') > 0 AND json_extract(a.data,'$.error') IS NULL) AS settled
        FROM message m LEFT JOIN part p ON p.session_id = m.session_id AND p.message_id = m.id AND json_extract(p.data,'$.type') = 'text'
          AND coalesce(json_extract(p.data,'$.synthetic'), 0) = 0 AND coalesce(json_extract(p.data,'$.ignored'), 0) = 0
        WHERE m.session_id = ? AND json_extract(m.data,'$.role') = 'user' GROUP BY m.id ORDER BY m.time_created, m.id`).all(session);
      assert.ok(prompts.length === 2 && prompts[1].prompt?.trim() === request && prompts.every((row, i) => row.settled && row.prompt &&
        messages.every(message => row.prompt.includes(message) === (sending && i === 1 && message === receipt.input.message)) &&
        !/project_inbox|handoff_private|handoff_group|\[(?:private|no memory)(?: session)?\]/i.test(row.prompt)), `${role}: unexpected prompt or unsettled turn masks isolation`);
      const tools = projection?.tools ?? db.prepare(`SELECT json_extract(m.data,'$.parentID') AS parent, json_extract(p.data,'$.tool') AS tool,
        json_extract(p.data,'$.state.status') AS status, json_extract(p.data,'$.state.input') AS input, json_extract(p.data,'$.state.output') AS output
        FROM message m JOIN part p ON p.session_id = m.session_id AND p.message_id = m.id
        WHERE m.session_id = ? AND json_extract(m.data,'$.role') = 'assistant' AND json_extract(p.data,'$.type') = 'tool'
          AND coalesce(json_extract(p.data,'$.synthetic'), 0) = 0 AND coalesce(json_extract(p.data,'$.ignored'), 0) = 0
        ORDER BY m.time_created, m.id, p.id`).all(session);
      assert.ok(tools.length === 2 && tools.every((row, i) => row.tool === expected[i] && row.parent === prompts[i].id &&
        row.status === "completed" && (!v2 || row.separate)), `${role}: unexpected native tool sequence`);
      assert.ok(isDeepStrictEqual(parse(tools[1].input, "Native arguments"), receipt.input) &&
        isDeepStrictEqual(parse(tools[1].output, "Native result"), receipt.output), `${role}: native and CLI receipts differ`);
      return { settledPrompts: prompts.length, markedPrompts: 0, memoryHidden: true, memory, tools: expected,
        messages: sending ? [digest(receipt.input.message)] : messages.map(digest) };
    } finally { db.close(); }
  }

  // A completed draft with no send or inbox event must already be hidden. Check the actual
  // prompt, not just the CLI's exit status, without copying its text into evidence.
  function pendingDraft(ctx, session, code) {
    if (v2) {
      const { prompts, tools, progress } = nativeV2(ctx, "Sender", session);
      const drafts = prompts.filter(row => row.prompt.includes(code) && row.prompt.includes("connect_handoff_group"));
      assert.ok(progress.settled && drafts.length === 1 && drafts[0] === prompts.at(-1) &&
        tools.every(row => ["connect_claim_work", "connect_project_status", "connect_wait_project_status"].includes(row.tool)), "Missing settled v2 draft or unexpected tool");
      return { drafts: 1, otherTools: 0, ...progress };
    }
    const db = openEvidence(ctx, join(dataHome(ctx, "Sender"), "opencode/opencode.db"));
    try {
      const proof = db.prepare(`SELECT
        count(*) FILTER (WHERE json_extract(m.data,'$.role') = 'user' AND json_extract(p.data,'$.type') = 'text'
          AND coalesce(json_extract(p.data,'$.synthetic'), 0) = 0 AND coalesce(json_extract(p.data,'$.ignored'), 0) = 0
          AND instr(json_extract(p.data,'$.text'), ?) > 0 AND EXISTS (
            SELECT 1 FROM message a WHERE a.session_id = s.id AND json_extract(a.data,'$.parentID') = m.id
              AND json_extract(a.data,'$.role') = 'assistant' AND json_extract(a.data,'$.finish') = 'stop'
              AND json_extract(a.data,'$.time.completed') > 0 AND json_extract(a.data,'$.error') IS NULL)) AS drafts,
        count(*) FILTER (WHERE json_extract(p.data,'$.type') = 'tool'
          AND json_extract(p.data,'$.tool') NOT IN ('connect_claim_work','connect_project_status')) AS otherTools
        FROM session s JOIN message m ON m.session_id = s.id JOIN part p ON p.message_id = m.id AND p.session_id = s.id
        WHERE s.id = ? AND s.parent_id IS NULL AND s.directory = ?`).get(code, session, join(ctx.work, "ledger"));
      assert.ok(proof.drafts === 1 && proof.otherTools === 0, "Missing native draft or unexpected tool before send");
      return proof;
    } finally { db.close(); }
  }

  // Check the actual launch cleanup, including the daemon side of socket close.
  async function drained(ctx, expected) {
    const end = performance.now() + 5_000;
    while (performance.now() < end) {
      const snapshot = receipts(ctx);
      if (snapshot.claims.length === expected && snapshot.mail.total === 0) return snapshot;
      await pause(50);
    }
    fail("Project claims or private deliveries survived cleanup.");
  }
  return { receipts, nativeProgress, eventReceipt, pendingDraft, drained };
};
