import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { sha256 } from "./memory-store.js";

// Hash-only resume-privacy markers in v138 memory_sessions. No raw content, no transaction control.
// Owner token lives in agent_id (never in snapshot_text/last_human_digest, which may be cleared).
const NS = "connect.resume-privacy.marker/v1:";
const CAP = 128;
const HEX64 = /^[0-9a-f]{64}$/;
const ASTRA = "gpt-6.3-astra";
const LUNA = "gpt-6-luna";
const LUNA_TAG = "luna:";

export class ResumePrivacyError extends Error {}
export type ResumeMarker = { owner: string; model: string };
export type ResumeClaim = { ok: true; owner: string } | { ok: false; reason: "full" };

const fail = (msg: string): never => { throw new ResumePrivacyError(msg); };

// Astra keeps the legacy agent_id layout; Luna is tagged under the same namespace (same cap).
const prefixOf = (model: string): string => model === ASTRA ? NS : model === LUNA ? NS + LUNA_TAG : fail("invalid resume model");

const keyOf = (destination: string): string => {
  if (typeof destination !== "string" || !HEX64.test(destination)) fail("invalid destination digest");
  const key = sha256(`${NS}session_hash\u0000${destination}`);
  return typeof key === "string" && HEX64.test(key) ? key : fail("invalid marker hash");
};

function read(db: DatabaseSync, key: string): ResumeMarker | undefined {
  const rows = db.prepare("SELECT agent_id, project, mode, no_inject FROM memory_sessions WHERE session_hash = ?").all(key) as Record<string, unknown>[];
  if (rows.length === 0) return undefined;
  const r = rows[0];
  if (rows.length !== 1 || typeof r.agent_id !== "string" || !r.agent_id.startsWith(NS)) return fail("marker collision");
  const rest = r.agent_id.slice(NS.length);
  const model = rest.startsWith(LUNA_TAG) ? LUNA : ASTRA;
  const owner = model === LUNA ? rest.slice(LUNA_TAG.length) : rest;
  if (!HEX64.test(owner) || r.project !== null || r.mode !== "private" || Number(r.no_inject) !== 1) fail("malformed marker");
  return { owner, model };
}

/** Survives restart. Throws on collision, malformed row or DB error; undefined only when truly absent. */
export function lookupResumeMarker(db: DatabaseSync, destination: string): ResumeMarker | undefined {
  return read(db, keyOf(destination));
}

/** Call inside the caller's BEGIN IMMEDIATE, before physical send. Fresh owner token per claim. */
export function claimResumeMarker(db: DatabaseSync, destination: string, model: string = ASTRA): ResumeClaim {
  if (db.isTransaction !== true) fail("claim requires caller's open transaction");
  const pre = prefixOf(model);
  const key = keyOf(destination);
  const prev = read(db, key);
  // A destination stays pinned to its model until exact settlement.
  if (prev && prev.model !== model) fail("marker model mismatch");
  const owner = randomBytes(32).toString("hex");
  const now = new Date().toISOString();
  if (prev) {
    const res = db.prepare("UPDATE memory_sessions SET agent_id = ?, seen_at = ? WHERE session_hash = ? AND agent_id = ?")
      .run(pre + owner, now, key, prefixOf(prev.model) + prev.owner);
    if (Number(res.changes) !== 1) fail("marker replace conflict");
    return { ok: true, owner };
  }
  const c = db.prepare("SELECT count(*) AS n FROM memory_sessions WHERE substr(agent_id, 1, ?) = ?").get(NS.length, NS) as { n?: unknown } | undefined;
  const n = Number(c?.n);
  if (!Number.isSafeInteger(n) || n < 0) fail("malformed marker count");
  if (n >= CAP) return { ok: false, reason: "full" };
  const ins = db.prepare(
    `INSERT INTO memory_sessions (session_hash, agent_id, project, mode, snapshot_text, snapshot_tokens, snapshot_at,
       seen_at, prefix_fingerprint, last_human_digest, no_inject, first_seen_at)
     VALUES (?, ?, NULL, 'private', NULL, NULL, NULL, ?, NULL, NULL, 1, ?)`,
  ).run(key, pre + owner, now, now);
  if (Number(ins.changes) !== 1) fail("marker insert failed");
  return { ok: true, owner };
}

/** Exact owner compare-delete for a verified settlement. false = absent or owned by a later claim. */
export function settleResumeMarker(db: DatabaseSync, destination: string, owner: string, model: string = ASTRA): boolean {
  if (typeof owner !== "string" || !HEX64.test(owner)) fail("invalid owner token");
  const pre = prefixOf(model);
  const key = keyOf(destination);
  const res = db.prepare(
    "DELETE FROM memory_sessions WHERE session_hash = ? AND agent_id = ? AND project IS NULL AND mode = 'private' AND no_inject = 1",
  ).run(key, pre + owner);
  if (Number(res.changes) === 1) return true;
  read(db, key); // throws on malformed/collision rather than reporting absent
  return false;
}
