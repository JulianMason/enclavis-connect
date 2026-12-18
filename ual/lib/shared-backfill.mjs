import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { fail } from "./scratch.mjs";

const hash = value => createHash("sha256").update(value).digest("hex");

export function sharedBackfill(ctx, state) {
  const { id, open: { session }, native: { agent, session: other } } = state;
  const receiver = hash(session), peer = hash(other);
  const folder = join(ctx.work, "ledger");
  function inspect(conversation, phase) {
    ctx.checkIsolation();
    const path = join(ctx.data, "connect.sqlite");
    if (ctx.data !== join(ctx.dir, "data") || realpathSync(path) !== path) fail("Expected scratch Connect storage.");
    const file = lstatSync(path);
    if (!file.isFile() || file.nlink !== 1) fail("Expected a private scratch database.");
    const db = new DatabaseSync(path, { readOnly: true, timeout: 500 });
    try {
      db.exec("BEGIN");
      const members = db.prepare("SELECT agent, session, folder FROM shared_sources WHERE conversation = ?").all(conversation);
      const count = phase === "before" ? 1 : ["revoked", "unlinked", "restarted"].includes(phase) ? 0 : 2;
      if (members.length !== count || members.some(m => m.folder !== folder)
        || (count && !members.some(m => m.agent === agent && m.session === other))
        || (count === 2 && !members.some(m => m.agent === "opencode" && m.session === session))) fail(`Unexpected membership at ${phase}.`);
      const read = db.prepare(`SELECT agent_id, project, mode, first_seen_at, no_inject, snapshot_text, snapshot_tokens,
        snapshot_at, prefix_fingerprint, last_human_digest FROM memory_sessions WHERE session_hash = ?`);
      const row = read.get(receiver);
      if (row && (row.agent_id !== "opencode" || row.mode === "private")) fail("OpenCode receiver hidden or misattributed.");
      if (row?.snapshot_text != null) row.snapshot_text = hash(row.snapshot_text);
      return { row, peer: hash(JSON.stringify(read.get(peer) ?? null)) };
    } finally { db.close(); }
  }

  const before = inspect(id, "before");
  if (before.row?.first_seen_at === null) fail("OpenCode was already excluded before membership.");
  const phases = ["peer", "member", "automatic", "explicit", "revoked", "relinked", "unlinked", "restarted"];
  let fresh, excluded, index = 0;
  return phase => {
    if (!phase || phase !== phases[index] || state.open.session !== session) fail("Missing or misordered backfill evidence.");
    if (phase === "relinked") {
      fresh = state.id;
      if (!fresh || fresh === id) fail("Expected a fresh conversation.");
    }
    if (state.id !== (fresh ?? id)) fail("Unexpected backfill conversation.");
    const current = inspect(state.id, phase);
    if (current.peer !== before.peer) fail("Shared reading changed the other member's memory.");
    if (phase === "peer") {
      if (!isDeepStrictEqual(before.row, current.row)) fail("Linking or another reader changed OpenCode memory.");
      index++;
      return;
    }
    const { row } = current;
    // notLive excludes an existing NULL cutoff; a missing row would admit the entire history.
    if (row?.first_seen_at !== null) fail(`Missing OpenCode backfill exclusion at ${phase}.`);
    if (phase === "member") {
      if (before.row ? !isDeepStrictEqual({ ...row }, { ...before.row, first_seen_at: null })
        : row.mode !== null || row.no_inject !== 0 || row.snapshot_text !== null) fail("Member read changed OpenCode memory policy or snapshot.");
      excluded = row;
    }
    if (!isDeepStrictEqual(row, excluded)) fail(`OpenCode memory changed at ${phase}.`);
    index++;
    // Delegation can leave scratch Connect without a prior snapshot. Never report that as a positive preservation witness.
    if (phase === "restarted") return { receiver, phases, baseline: before.row ? "dated" : "missing",
      firstSeenAt: row.first_seen_at, mode: row.mode, snapshot: before.row?.snapshot_text == null ? "absent at baseline" : "preserved" };
  };
}
