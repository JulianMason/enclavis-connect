import type { DatabaseSync } from "node:sqlite";
import { recordPhoneAction, type PhoneActionV1 } from "./phone-action-store.js";

/** Separate from the request audit: the driver can finish after its caller has gone away. */
export const createPromptGuard = (db: DatabaseSync) => {
  // Older builds recorded the request digest but no message key. Never mistake this
  // process's own newly logged request for an earlier attempt.
  const head = db.prepare("SELECT coalesce(max(seq), 0) AS seq FROM main.phone_actions");
  const cutoff = head.get()!.seq;
  const current = "operation IN ('prompt.admission', 'prompt.recovery')";
  const previous = "operation IN ('session.prompt', 'session.prompt with passkey')";
  const lookups = (table: "main.phone_actions" | "temp.phone_prompt_lookup") => ({
    latest: db.prepare(`SELECT operation, stage, body_sha256, status FROM ${table}
      WHERE device_id = ? AND target = ? AND ${current} ORDER BY seq DESC LIMIT 1`),
    legacy: db.prepare(`SELECT stage, status, target FROM ${table} WHERE seq <= ? AND device_id = ?
      AND target = ? AND ${previous} AND body_sha256 = ? ORDER BY seq DESC LIMIT 3`),
    history: db.prepare(`SELECT 1 FROM ${table} WHERE seq <= ? AND device_id = ?
      AND target = ? AND ${previous} LIMIT 1`),
  });

  // Keep v138 unchanged. Bound the projection even when SQLite keeps TEMP in memory.
  const limit = 16_384;
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS phone_prompt_lookup (
    seq INTEGER PRIMARY KEY, device_id TEXT, target TEXT, operation TEXT, stage TEXT, body_sha256 TEXT, status INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS temp.phone_prompt_latest ON phone_prompt_lookup(device_id, target, seq DESC) WHERE ${current};
  CREATE INDEX IF NOT EXISTS temp.phone_prompt_legacy ON phone_prompt_lookup(device_id, target, body_sha256, seq DESC) WHERE ${previous};`);
  const ledger = lookups("main.phone_actions"), lookup = lookups("temp.phone_prompt_lookup");
  const size = db.prepare("SELECT count(*) AS rows FROM temp.phone_prompt_lookup");
  const catchUp = db.prepare(`INSERT INTO temp.phone_prompt_lookup
    SELECT seq, device_id, target, operation, stage, body_sha256, status FROM main.phone_actions
    WHERE seq >= coalesce(?, (SELECT min(seq) FROM main.phone_actions)) AND seq <= ?
      AND (${current} OR (seq <= ? AND ${previous})) LIMIT ?`);
  let next: number | null = null;
  let rows = 0;

  return (marker: PhoneActionV1, digest: string, full: boolean, { alternateTarget, legacyTargets, versioned }: {
    alternateTarget?: string; legacyTargets: readonly string[]; versioned: boolean;
  }) => {
    // Serialize the decision and append, then commit BEFORE any agent, model or prompt call.
    db.exec("BEGIN IMMEDIATE");
    try {
      const through = head.get()!.seq;
      if (typeof through !== "number" || !Number.isSafeInteger(through) || (next !== null && through < next - 1)) throw new Error("Invalid phone action sequence");
      // A shortened or full projection cannot establish absence. Use the ledger for both reads.
      const count = rows < limit && size.get()!.rows === rows
        ? rows + Number(catchUp.run(next, through, cutoff, limit - rows).changes) : limit;
      const { latest, legacy, history } = count < limit ? lookup : ledger;
      const claims = [marker.target, alternateTarget].flatMap(target => target ? latest.all(marker.deviceId, target) : []);
      const active = claims.filter(row => row.stage !== "answered" || row.status !== 409);
      const prior = active[0] ?? claims[0];
      const old = prior ? [] : legacyTargets.flatMap(target => legacy.all(cutoff, marker.deviceId, target.slice(0, 512), digest));
      let result: "dispatch" | "recover" | "conflict" | "uncertain" | "busy";
      if (claims.some(row => row.body_sha256 !== digest || row.operation === "prompt.recovery")) result = "conflict";
      else if (active.length > 1) result = "uncertain";
      // Legacy rows have no message ID. A different digest could be a changed
      // retry. Only the new composer's distinct ID namespace proves freshness.
      else if (!prior && !old.length && !versioned
        && legacyTargets.some(target => history.get(cutoff, marker.deviceId, target.slice(0, 512)))) result = "uncertain";
      // Only a proven pre-spawn refusal releases a claim. Never infer this from a wire 409.
      else if ((!prior && !old.length) || (prior?.stage === "answered" && prior.status === 409)) {
        result = full ? "busy" : "dispatch";
        // Keep a pre-admission refusal distinct from an ambiguous legacy wire 409 across restart.
        if (!prior || !full) recordPhoneAction(db, marker, full ? "answered" : "asked", full ? 409 : undefined);
      } else {
        // A legacy success must be one complete, unambiguous pair on an untruncated target.
        const receipt = prior ?? (old.length === 2 && old[1]?.stage === "asked" && old[0]?.target === old[1].target
          && legacyTargets.every(target => target.length <= 512) ? old[0] : undefined);
        if (receipt?.stage === "answered" && receipt.status === 200) {
          recordPhoneAction(db, { ...marker, operation: "prompt.recovery" }, "answered", 200);
          result = "recover";
        } else {
          if (!prior) recordPhoneAction(db, marker, "asked");
          result = "uncertain";
        }
      }
      db.exec("COMMIT");
      // Only publish committed progress. The decision's append and later answers are next.
      next = through + 1;
      rows = count;
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  };
};
