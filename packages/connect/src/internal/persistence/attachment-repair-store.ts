import type { DatabaseSync } from "node:sqlite";
import type { AgentResultV1 } from "../../contracts/types.js";
import type { AttachmentRow } from "./attachment-store.js";
import { projectionChanged } from "./projection-changes.js";

/** The managed state an attachment holds, as a repair found it or as it writes it. */
export type ManagedRecord = Pick<AttachmentRow, "managedDigest" | "managedEffectDigest" | "restoreDigest" | "restoreBytes">;

/**
 * A repair made at an attachment's own generation, recorded before the
 * attachment row or its file moves.
 *
 * Such a repair keeps the row attached, so the row cannot say a change is
 * under way. This record does. It holds the row as it was and as the repair
 * writes it, and the file as it was, so a daemon that stops part way puts both
 * back, or marks the harness for repair, instead of leaving a file nothing
 * checked recorded as proven. Once settled it keeps the repair's answer, so the
 * plan is answered the same way every time.
 */
export interface AttachmentRepairRow {
  readonly planId: string;
  readonly planDigest: string;
  readonly attachmentId: string;
  readonly generation: number;
  readonly state: "staged" | "settled" | "repair_required";
  readonly before: ManagedRecord;
  readonly after: ManagedRecord;
  /** The file before the repair. Nothing when there was no file. */
  readonly source: string | undefined;
  /** Set just before the harness's file is written, which can clear a sign in the old lines use. */
  readonly attempted: boolean;
  readonly result?: AgentResultV1;
}

type RawRepair = { plan_id: string; plan_digest: string; attachment_id: string; generation: number; state: AttachmentRepairRow["state"]; before_json: string; after_json: string; source_bytes: string | null; attempted: number; result_json: string | null };
const columns = "plan_id, plan_digest, attachment_id, generation, state, before_json, after_json, source_bytes, attempted, result_json";
const toRow = (raw: RawRepair): AttachmentRepairRow => ({
  planId: raw.plan_id, planDigest: raw.plan_digest, attachmentId: raw.attachment_id, generation: raw.generation, state: raw.state,
  before: JSON.parse(raw.before_json) as ManagedRecord, after: JSON.parse(raw.after_json) as ManagedRecord,
  source: raw.source_bytes ?? undefined, attempted: raw.attempted === 1,
  ...(raw.result_json === null ? {} : { result: JSON.parse(raw.result_json) as AgentResultV1 }),
});
const managed = ({ managedDigest, managedEffectDigest, restoreDigest, restoreBytes }: ManagedRecord): string => JSON.stringify({ managedDigest, managedEffectDigest, restoreDigest, restoreBytes });

/** Ended repairs are kept as answers only for a while: the newest few, and the last one of each attachment, which says whether it needs repair. */
const keptAnswers = 32;
export const stageAttachmentRepair = (db: DatabaseSync, repair: AttachmentRepairRow, at: string): void => {
  db.prepare("DELETE FROM attachment_repairs WHERE state <> 'staged' AND rowid NOT IN (SELECT MAX(rowid) FROM attachment_repairs GROUP BY attachment_id) AND rowid NOT IN (SELECT rowid FROM attachment_repairs ORDER BY rowid DESC LIMIT ?)").run(keptAnswers);
  db.prepare("INSERT INTO attachment_repairs (plan_id, plan_digest, attachment_id, generation, state, before_json, after_json, source_bytes, attempted, created_at) VALUES (?, ?, ?, ?, 'staged', ?, ?, ?, 0, ?)")
    .run(repair.planId, repair.planDigest, repair.attachmentId, repair.generation, managed(repair.before), managed(repair.after), repair.source ?? null, at);
};

export const markAttachmentRepairAttempted = (db: DatabaseSync, planId: string): void => {
  db.prepare("UPDATE attachment_repairs SET attempted = 1 WHERE plan_id = ? AND state = 'staged'").run(planId);
};

/**
 * Ends a staged repair with its answer. Only a staged repair moves, so a settled answer never changes.
 * Whether the harness needs repair follows from the answer, so clients that wait for a change are told.
 */
export const settleAttachmentRepair = (db: DatabaseSync, planId: string, state: "settled" | "repair_required", result: AgentResultV1, at: string): void => {
  const { changes } = db.prepare("UPDATE attachment_repairs SET state = ?, result_json = ?, settled_at = ? WHERE plan_id = ? AND state = 'staged'").run(state, JSON.stringify(result), at, planId);
  if (Number(changes) > 0) projectionChanged(db);
};

export const findAttachmentRepair = (db: DatabaseSync, planId: string): AttachmentRepairRow | undefined => {
  const raw = db.prepare(`SELECT ${columns} FROM attachment_repairs WHERE plan_id = ?`).get(planId) as RawRepair | undefined;
  return raw === undefined ? undefined : toRow(raw);
};

export const stagedAttachmentRepairs = (db: DatabaseSync): readonly AttachmentRepairRow[] =>
  (db.prepare(`SELECT ${columns} FROM attachment_repairs WHERE state = 'staged' ORDER BY rowid`).all() as RawRepair[]).map(toRow);

/**
 * Whether the last repair of this attachment, at this generation, ended with a
 * file nobody checked. Only a repair at a new generation, with its own full
 * checks, ends it: a repair that keeps the pass never starts on such a row.
 */
export const attachmentRepairRequired = (db: DatabaseSync, attachmentId: string, generation: number): boolean =>
  (db.prepare("SELECT state FROM attachment_repairs WHERE attachment_id = ? AND generation = ? ORDER BY rowid DESC LIMIT 1").get(attachmentId, generation) as { state: string } | undefined)?.state === "repair_required";

/**
 * Whether an attachment may be used: attached, its checks passed or were not
 * needed or wait for Allow on its Enclavis model, and no repair at its generation ended with a file nobody checked.
 * Every pass delivery, launch and attached status asks this one question.
 */
export const attachmentUsable = (db: DatabaseSync, row: Pick<AttachmentRow, "attachmentId" | "generation" | "lifecycleState" | "modelCanary" | "toolCanary" | "credentialModelKey" | "canaryDetail">): boolean =>
  row.lifecycleState === "attached"
  && (row.modelCanary === "pass" || row.toolCanary === "pass" || enclavisModelsState(row) !== undefined)
  && (row.modelCanary === "pass" || row.modelCanary === "skipped")
  && (row.toolCanary === "pass" || row.toolCanary === "skipped")
  && !attachmentRepairRequired(db, row.attachmentId, row.generation);

/**
 * Where an attachment to Enclavis models stands before its model check passes: waiting for the owner's Allow, or failed after it.
 * Such an attachment skips both checks until Allow, and its stored key is the hosted name the resolver gave its model.
 */
export const enclavisModelsState = (row: Pick<AttachmentRow, "modelCanary" | "toolCanary" | "credentialModelKey" | "canaryDetail">): "waiting" | "failed" | undefined =>
  row.modelCanary === "skipped" && row.toolCanary === "skipped" && row.credentialModelKey?.startsWith("enclavis/") === true ? row.canaryDetail === undefined ? "waiting" : "failed" : undefined;
