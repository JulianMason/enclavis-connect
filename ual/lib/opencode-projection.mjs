import assert from "node:assert/strict";
import { delegatedModel } from "./delegation.mjs";
import { fail } from "./scratch.mjs";

function parse(text, label) {
  try { return JSON.parse(text); } catch { fail(`${label}: invalid JSON`); }
}

// 2.5.1 only: inspect the scratch projection independently of Connect's reader.
// A session can contain old inline assistants and newer session_part assistants.
export function projection(db, directory, role, session, provider = "enclavis-connect", modelKey = delegatedModel) {
  try {
    db.exec("BEGIN");
    const root = db.prepare(`SELECT id, time_busy, time_idle, idle_outcome, time_suspended,
      (SELECT count(*) FROM session_inbox WHERE session_id = s.id) AS queued
      FROM session_v2 s WHERE parent_id IS NULL AND directory = ? AND (id = ? OR (? IS NULL AND title = ?))`)
      .all(directory, session ?? null, session ?? null, `${role}: claim`);
    assert.equal(root.length, 1, `${role}: missing or ambiguous v2 session`);
    const rows = db.prepare(`SELECT id, seq, type, data FROM session_message WHERE session_id = ? ORDER BY seq`).all(root[0].id);
    const parts = db.prepare(`SELECT type, data FROM session_part WHERE session_id = ? AND message_id = ? ORDER BY ordinal`);
    const prompts = [], tools = [];
    let current, idle = 0, answers = 0, split = 0, inline = 0, other = 0, failed = 0, authFailure = false, markedAnswer = false;
    for (const row of rows) {
      const data = parse(row.data, "Native v2 message");
      if (row.type === "user") {
        assert.ok(!current || current.settled, "Unsettled preceding v2 turn");
        current = { id: row.id, prompt: data.text, settled: false, stop: false };
        prompts.push(current);
      } else if (row.type === "assistant") {
        assert.ok(current && !current.settled, "Orphaned v2 assistant");
        answers++;
        if (data.model?.providerID !== provider || data.model?.id !== modelKey) other++;
        const separate = parts.all(root[0].id, row.id);
        if (separate.length) split++;
        else if (data.content?.length) inline++;
        const content = separate.length ? separate.map(p => {
          const part = parse(p.data, "Native v2 part");
          assert.ok(p.type === part.type, "Mismatched native v2 part");
          return part;
        }) : data.content;
        for (const part of content) if (part.type === "tool") tools.push({ parent: current.id, tool: part.name,
          status: part.state.status, input: JSON.stringify(part.state.input), separate: separate.length > 0,
          output: part.state.content?.filter(p => p.type === "text").map(p => p.text).join("\n") });
        current.reply = content.filter(p => p.type === "text").map(p => p.text).join("").trim();
        markedAnswer ||= /handoff_private|handoff_group|project_inbox|\b(?:private|privately|confidential|unsent|draft)\b/i.test(current.reply);
        markedAnswer ||= content.some(p => p.type === "text" && /handoff_private|handoff_group|project_inbox/i.test(p.text));
        current.stop = data.finish === "stop" && data.time?.completed > 0 && content.some(p => p.type === "text" && p.text?.trim());
        if (data.error || data.retry || data.finish === "error") failed++;
        if (data.error?.type === "provider.auth" && data.error.status === 401) authFailure = true;
      } else if (row.type === "idle") {
        idle++;
        if (data.outcome !== "succeeded" || data.error) failed++;
        if (current) current.settled = Boolean(current.stop && !failed);
      } else if (row.type === "location-switched") fail("Unexpected v2 location change");
    }
    const { time_idle, time_busy, idle_outcome, time_suspended, queued } = root[0];
    const claims = tools.filter(p => p.tool === "connect_claim_work");
    const progress = { answers, other, split, inline, idle, failed, authFailure, queued, busy: time_busy != null && time_busy > (time_idle ?? -1), suspended: time_suspended != null,
      outcome: ["succeeded", "failed", "interrupted"].includes(idle_outcome) ? idle_outcome : null,
      claims: claims.length, claimed: claims.filter(p => p.status === "completed").length,
      sent: tools.filter(p => p.tool === "connect_handoff_group" && p.status === "completed").length };
    progress.settled = Boolean(prompts.length && idle === prompts.length && prompts.every(p => p.settled) && !failed && !queued &&
      !progress.busy && !progress.suspended && time_idle > 0 && progress.outcome === "succeeded" && tools.every(p => p.status === "completed"));
    return { prompts, tools, progress, markedAnswer };
  } finally { db.close(); }
}
