import type { DatabaseSync } from "node:sqlite";
import { defaultToolkitId, type CanaryStopV1 } from "../../contracts/types.js";
import { rejectPendingForAttachmentRelease } from "./invocation-store.js";
import { attachmentRepairRequired } from "./attachment-repair-store.js";
import { readUntilAuthorityWrite } from "./authority-reads.js";
import { projectionChanged } from "./projection-changes.js";

/**
 * The typed reader and writer for `attachments`.
 *
 * A row here is the durable record of a change Connect made to a file it does
 * not own. It is written before that file is touched and it carries the exact
 * bytes that were there before, so a daemon that dies halfway through has
 * everything it needs to put the file back exactly as it found it.
 *
 * The row never says attached until both canaries have passed. Until then it
 * says staging, which means a change is in progress and may still be undone.
 *
 * Every write tells a waiting page, because attach, detach, repair and their
 * outcomes change what the Agents page shows.
 */
export type AttachmentStateV1 = "staging" | "attached" | "detached";
/** `skipped` means the owner approved a model-only generation.  It is not a
 * success for a tool check and must remain distinguishable from `pass`. */
export type CanaryOutcomeV1 = "pending" | "pass" | "fail" | "skipped";
/** Why an attempt ended before any test could run: the keychain stopped it, or the write itself failed. */
export type AttachmentApplyFailure =
  | { readonly kind: "keychain"; readonly keychain: "missing" | "locked" | "unchecked" }
  | { readonly kind: "write"; readonly detail?: string };

export interface AttachmentRow {
  readonly attachmentId: string;
  readonly toolkitId: string;
  readonly agentId: string;
  readonly generation: number;
  readonly lifecycleState: AttachmentStateV1;
  readonly binaryPath: string;
  readonly binaryVersion: string;
  readonly configPath: string;
  /** The file as Connect found it, before the managed fragment was added. */
  readonly sourceDigest: string;
  /** The file as Connect wrote it. Anything else means someone else has edited it. */
  readonly managedDigest: string;
  readonly restoreDigest: string;
  /** Nothing when there was no file at all, which is not the same as an empty one. */
  readonly restoreBytes: string | undefined;
  readonly modelCanary: CanaryOutcomeV1;
  readonly toolCanary: CanaryOutcomeV1;
  readonly planId: string;
  readonly planDigest: string;
  readonly verifierDigest?: string;
  readonly deliveryMode?: string;
  readonly managedEffectDigest?: string;
  readonly credentialBindingDigest?: string;
  readonly predecessorAttachmentId?: string;
  readonly credentialModelKey?: string;
  readonly credentialToolKey?: "invoke";
  /** The copies of the owner's files this attempt kept, recorded when its rollback could not put the file back. */
  readonly keptCopies?: readonly string[];
  /** What stopped a failed attach test before the model was called, recorded with its canaries. */
  readonly canaryStop?: Readonly<{ readonly model?: CanaryStopV1; readonly tool?: CanaryStopV1 }>;
  /** What each failed attach test said, recorded with its canaries so a replay answers as the live result did. */
  readonly canaryDetail?: Readonly<{ readonly model?: string; readonly tool?: string }>;
  /** Why the attempt ended before a test ran, recorded with its release so a replay answers as the live result did. */
  readonly applyFailure?: AttachmentApplyFailure;
  readonly leftChangedAt?: string;
}

interface RawRow {
  readonly attachment_id: string;
  readonly toolkit_id: string;
  readonly agent_id: string;
  readonly generation: number;
  readonly lifecycle_state: string;
  readonly binary_path: string;
  readonly binary_version: string;
  readonly config_path: string;
  readonly source_digest: string;
  readonly managed_digest: string;
  readonly restore_digest: string;
  readonly restore_bytes: string | null;
  readonly model_canary: string;
  readonly tool_canary: string;
  readonly plan_id: string;
  readonly plan_digest: string;
  readonly verifier_digest?: string;
  readonly delivery_mode?: string;
  readonly managed_effect_digest?: string;
  readonly credential_binding_digest?: string;
  readonly predecessor_attachment_id?: string | null;
  readonly credential_model_key?: string | null;
  readonly credential_tool_key?: "invoke" | null;
  readonly kept_copies?: string | null;
  readonly canary_stop?: string | null;
  readonly canary_detail?: string | null;
  readonly apply_failure?: string | null;
  readonly left_changed_at?: string | null;
}

// A row with no attachment pass stores zeros in its NOT NULL digest columns. They read back as no pass, so
// no caller mistakes them for one and asks the keychain for a secret that was never stored.
const absentDigest = "0".repeat(64);
const recordedDigest = (value: string | undefined): string | undefined => value === absentDigest ? undefined : value;

const toRow = (raw: RawRow): AttachmentRow => ({
  attachmentId: raw.attachment_id,
  toolkitId: raw.toolkit_id,
  agentId: raw.agent_id,
  generation: Number(raw.generation),
  lifecycleState: raw.lifecycle_state as AttachmentStateV1,
  binaryPath: raw.binary_path,
  binaryVersion: raw.binary_version,
  configPath: raw.config_path,
  sourceDigest: raw.source_digest,
  managedDigest: raw.managed_digest,
  restoreDigest: raw.restore_digest,
  restoreBytes: raw.restore_bytes ?? undefined,
  modelCanary: raw.model_canary as CanaryOutcomeV1,
  toolCanary: raw.tool_canary as CanaryOutcomeV1,
  planId: raw.plan_id,
  planDigest: raw.plan_digest,
  verifierDigest: recordedDigest(raw.verifier_digest),
  deliveryMode: raw.delivery_mode,
  managedEffectDigest: recordedDigest(raw.managed_effect_digest),
  credentialBindingDigest: recordedDigest(raw.credential_binding_digest),
  predecessorAttachmentId: raw.predecessor_attachment_id ?? undefined,
  credentialModelKey: raw.credential_model_key ?? undefined,
  credentialToolKey: raw.credential_tool_key ?? undefined,
  keptCopies: raw.kept_copies == null ? undefined : JSON.parse(raw.kept_copies) as string[],
  canaryStop: raw.canary_stop == null ? undefined : JSON.parse(raw.canary_stop) as AttachmentRow["canaryStop"],
  canaryDetail: raw.canary_detail == null ? undefined : JSON.parse(raw.canary_detail) as AttachmentRow["canaryDetail"],
  applyFailure: raw.apply_failure == null ? undefined : JSON.parse(raw.apply_failure) as AttachmentApplyFailure,
  leftChangedAt: raw.left_changed_at ?? undefined,
});

const columns = "attachment_id, agent_id, generation, lifecycle_state, binary_path, binary_version, config_path, source_digest, managed_digest, restore_digest, restore_bytes, model_canary, tool_canary, plan_id, plan_digest, toolkit_id, verifier_digest, delivery_mode, managed_effect_digest, credential_binding_digest, predecessor_attachment_id, credential_model_key, credential_tool_key, kept_copies, canary_stop, canary_detail, apply_failure, left_changed_at";

/** Every attachment that still holds an agent's configuration, staged or settled. */
export const liveAttachments = (db: DatabaseSync): readonly AttachmentRow[] =>
  (db.prepare(`SELECT ${columns} FROM attachments WHERE lifecycle_state <> 'detached' ORDER BY created_at, attachment_id`).all() as unknown as RawRow[]).map(toRow);

/** Whether this attachment generation may still call: live, and not left needing repair. */
export const attachmentStaysCurrent = (db: DatabaseSync, attachmentId: string, generation: number): (() => boolean) =>
  readUntilAuthorityWrite(db, () => liveAttachments(db).some((row) => row.attachmentId === attachmentId && row.generation === generation && (row.lifecycleState === "attached" || row.lifecycleState === "staging")) && !attachmentRepairRequired(db, attachmentId, generation));

/** The unfinished changes a start must finish or undo. */
export const stagedAttachments = (db: DatabaseSync): readonly AttachmentRow[] =>
  (db.prepare(`SELECT ${columns} FROM attachments WHERE lifecycle_state = 'staging' ORDER BY created_at, attachment_id`).all() as unknown as RawRow[]).map(toRow);

/** Historical rows are retained for generation fencing, but can also identify
 * a marked fragment left behind by an older failed transition. */
export const detachedAttachments = (db: DatabaseSync, agentId: string): readonly AttachmentRow[] =>
  (db.prepare(`SELECT ${columns} FROM attachments WHERE agent_id = ? AND lifecycle_state = 'detached' ORDER BY generation DESC`).all(agentId) as unknown as RawRow[]).map(toRow);

export const findLiveAttachment = (db: DatabaseSync, agentId: string): AttachmentRow | undefined => {
  const raw = db.prepare(`SELECT ${columns} FROM attachments WHERE agent_id = ? AND lifecycle_state <> 'detached'`).get(agentId) as unknown as RawRow | undefined;
  return raw === undefined ? undefined : toRow(raw);
};

export const findAttachedById = (db: DatabaseSync, attachmentId: string): AttachmentRow | undefined => {
  const raw = db.prepare(`SELECT ${columns} FROM attachments WHERE attachment_id = ? AND lifecycle_state = 'attached'`).get(attachmentId) as unknown as RawRow | undefined;
  return raw === undefined ? undefined : toRow(raw);
};

export const findAttachmentByPlan = (db: DatabaseSync, planId: string): AttachmentRow | undefined => {
  const raw = db.prepare(`SELECT ${columns} FROM attachments WHERE plan_id = ?`).get(planId) as unknown as RawRow | undefined;
  return raw === undefined ? undefined : toRow(raw);
};

/** The newest row a repair or upgrade put in this one's place, if any. */
export const findSuccessorAttachment = (db: DatabaseSync, attachmentId: string): AttachmentRow | undefined => {
  const raw = db.prepare(`SELECT ${columns} FROM attachments WHERE predecessor_attachment_id = ? ORDER BY generation DESC LIMIT 1`).get(attachmentId) as unknown as RawRow | undefined;
  return raw === undefined ? undefined : toRow(raw);
};

/**
 * The number the next attachment of this agent carries.
 *
 * Generations count every attempt, including the ones that were rolled back. A
 * number that was once written to a configuration file is never handed out
 * again, so a stale file can always be told apart from the current one.
 */
export const nextAttachmentGeneration = (db: DatabaseSync, agentId: string): number => {
  const raw = db.prepare("SELECT MAX(generation) AS highest FROM attachments WHERE agent_id = ?").get(agentId) as { highest?: number | null } | undefined;
  const highest = Number(raw?.highest ?? 0);
  if (!Number.isSafeInteger(highest) || highest < 0) throw new Error("connectd found an attachment generation outside the safe integer range");
  return highest + 1;
};

/** The newest generation ever allocated for one agent, including a rollback. */
export const lastAttachmentGeneration = (db: DatabaseSync, agentId: string): number => {
  const raw = db.prepare("SELECT MAX(generation) AS highest FROM attachments WHERE agent_id = ?").get(agentId) as { highest?: number | null } | undefined;
  const highest = Number(raw?.highest ?? 0);
  if (!Number.isSafeInteger(highest) || highest < 0) throw new Error("connectd found an attachment generation outside the safe integer range");
  return highest;
};

export const insertStagedAttachment = (db: DatabaseSync, row: AttachmentRow, at: string): void => {
  if (!Number.isSafeInteger(row.generation) || row.generation < 1) throw new Error("connectd refused an attachment generation outside the safe integer range");
  db.prepare(
    "INSERT INTO attachments (attachment_id, agent_id, generation, lifecycle_state, binary_path, binary_version, config_path, source_digest, managed_digest, restore_digest, restore_bytes, model_canary, tool_canary, plan_id, plan_digest, created_at, updated_at, toolkit_id, verifier_digest, delivery_mode, managed_effect_digest, credential_binding_digest, predecessor_attachment_id, credential_model_key, credential_tool_key)"
    + " VALUES (?, ?, ?, 'staging', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    row.attachmentId,
    row.agentId,
    row.generation,
    row.binaryPath,
    row.binaryVersion,
    row.configPath,
    row.sourceDigest,
    row.managedDigest,
    row.restoreDigest,
    row.restoreBytes ?? null,
    row.modelCanary,
    row.toolCanary,
    row.planId,
    row.planDigest,
    at,
    at,
    row.toolkitId || defaultToolkitId,
    row.verifierDigest ?? absentDigest,
    row.deliveryMode ?? "managed_credential_file",
    row.managedEffectDigest ?? absentDigest,
    row.credentialBindingDigest ?? absentDigest,
    row.predecessorAttachmentId ?? null,
    row.credentialModelKey ?? null,
    row.credentialToolKey ?? null,
  );
  projectionChanged(db);
};

/** Replace a vendor-pending continuation with the exact detected attachment.
 * The row and generation are retained: vendor acquisition never mints a
 * second attachment attempt after the user returns from the official journey. */
export const replaceVendorPendingAttachment = (db: DatabaseSync, row: AttachmentRow, at: string): void => {
  const changes = db.prepare("UPDATE attachments SET binary_path = ?, binary_version = ?, config_path = ?, source_digest = ?, managed_digest = ?, restore_digest = ?, restore_bytes = ?, model_canary = ?, tool_canary = ?, plan_id = ?, plan_digest = ?, updated_at = ?, toolkit_id = ?, verifier_digest = ?, delivery_mode = ?, managed_effect_digest = ?, credential_binding_digest = ?, credential_model_key = ?, credential_tool_key = ? WHERE attachment_id = ? AND lifecycle_state = 'staging' AND binary_path LIKE 'vendor-acquisition:%'").run(
    row.binaryPath, row.binaryVersion, row.configPath, row.sourceDigest, row.managedDigest, row.restoreDigest, row.restoreBytes ?? null, row.modelCanary, row.toolCanary, row.planId, row.planDigest, at, row.toolkitId, row.verifierDigest ?? absentDigest, row.deliveryMode ?? "managed_credential_file", row.managedEffectDigest ?? absentDigest, row.credentialBindingDigest ?? absentDigest, row.credentialModelKey ?? null, row.credentialToolKey ?? null, row.attachmentId,
  ).changes;
  if (Number(changes) !== 1) throw new Error("connectd could not resume the vendor acquisition continuation");
  projectionChanged(db);
};

/**
 * Records what the canaries said, leaving the change staged.
 *
 * A rollback that could not put the file back must not be filed away as done.
 * The row stays staging, which is the truth: Connect's fragment may still be in
 * a file it does not own, and this row is the only record of how to remove it.
 */
// The adapters keep each detail to a short reason and 4096 characters of output.
// The clip only bounds the column, so a reply never fails to record its canaries.
const canaryDetailLimit = 16_384;
const storedFailure = (failure: AttachmentApplyFailure): string => JSON.stringify(failure.kind === "write" && failure.detail !== undefined ? { ...failure, detail: failure.detail.slice(0, canaryDetailLimit) } : failure);
export const recordAttachmentCanaries = (db: DatabaseSync, attachmentId: string, canaries: { readonly model: CanaryOutcomeV1; readonly tool: CanaryOutcomeV1 }, at: string, { stop = {}, detail = {}, failure }: { readonly stop?: AttachmentRow["canaryStop"]; readonly detail?: AttachmentRow["canaryDetail"]; readonly failure?: AttachmentApplyFailure } = {}): void => {
  const clipped = Object.fromEntries(Object.entries(detail).map(([kind, text]) => [kind, text.slice(0, canaryDetailLimit)]));
  db.prepare("UPDATE attachments SET model_canary = ?, tool_canary = ?, canary_stop = ?, canary_detail = ?, apply_failure = ?, updated_at = ? WHERE attachment_id = ? AND lifecycle_state = 'staging'").run(canaries.model, canaries.tool, Object.keys(stop).length === 0 ? null : JSON.stringify(stop), Object.keys(clipped).length === 0 ? null : JSON.stringify(clipped), failure === undefined ? null : storedFailure(failure), at, attachmentId);
  projectionChanged(db);
};

/**
 * Records that Connect answered the file changed while it checked and left it,
 * and where the owner's files from before are kept, so the record can say so
 * across a restart and after the file is put back.
 */
export const recordAttachmentLeftChanged = (db: DatabaseSync, attachmentId: string, copies: readonly string[], at: string): void => {
  db.prepare("UPDATE attachments SET kept_copies = ?, left_changed_at = ?, updated_at = ? WHERE attachment_id = ? AND lifecycle_state = 'staging'").run(copies.length === 0 ? null : JSON.stringify(copies), at, at, attachmentId);
  projectionChanged(db);
};

/**
 * Stages a change that replaces the attachment an agent already has.
 *
 * A repair is exactly this: the same agent, a new generation, against a file
 * that has drifted. One live attachment per agent is a database rule, so the
 * old row is released and the new one staged together or not at all. Doing it
 * in two steps would leave a moment where an agent has no record of the
 * fragment sitting in its file.
 */
export const supersedeAttachment = (db: DatabaseSync, previous: AttachmentRow, row: AttachmentRow, at: string): void => {
  db.exec("BEGIN IMMEDIATE");
  try {
    // The attachment being replaced keeps the outcomes it actually had. It is
    // ending because the owner asked for a repair, not because it failed.
    releaseAttachment(db, previous.attachmentId, { model: previous.modelCanary, tool: previous.toolCanary }, at);
    insertStagedAttachment(db, { ...row, predecessorAttachmentId: previous.attachmentId }, at);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
};

/** Records the bytes a reconciled attachment now holds, only while the row is
 * still attached at the generation and digest it was read with. Its generation
 * and credential are unchanged. A repair made at the same generation also
 * records the owner's file it now owes back on detach. */
export const rewriteAttachedManaged = (db: DatabaseSync, row: AttachmentRow, managedDigest: string, managedEffectDigest: string | undefined, at: string, restore?: Pick<AttachmentRow, "restoreDigest" | "restoreBytes">): boolean => {
  const changed = Number((restore === undefined
    ? db.prepare("UPDATE attachments SET managed_digest = ?, managed_effect_digest = COALESCE(?, managed_effect_digest), updated_at = ? WHERE attachment_id = ? AND generation = ? AND lifecycle_state = 'attached' AND managed_digest = ?").run(managedDigest, managedEffectDigest ?? null, at, row.attachmentId, row.generation, row.managedDigest)
    : db.prepare("UPDATE attachments SET managed_digest = ?, managed_effect_digest = COALESCE(?, managed_effect_digest), restore_digest = ?, restore_bytes = ?, updated_at = ? WHERE attachment_id = ? AND generation = ? AND lifecycle_state = 'attached' AND managed_digest = ?").run(managedDigest, managedEffectDigest ?? null, restore.restoreDigest, restore.restoreBytes ?? null, at, row.attachmentId, row.generation, row.managedDigest)).changes) === 1;
  if (changed) projectionChanged(db);
  return changed;
};

/** Records the checks an Enclavis model waited for until the owner's Allow, on the attached row they ran for. A pass
 * records both checks it ran; a failure leaves them waiting and keeps why, so the harness stays attached and untested. */
export const recordAllowedChecks = (db: DatabaseSync, row: AttachmentRow, tool: "pass" | "skipped", failed: AttachmentRow["canaryDetail"] | undefined, at: string): void => {
  const changes = failed === undefined
    ? db.prepare("UPDATE attachments SET model_canary = 'pass', tool_canary = ?, canary_detail = NULL, updated_at = ? WHERE attachment_id = ? AND generation = ? AND lifecycle_state = 'attached' AND model_canary = 'skipped'").run(tool, at, row.attachmentId, row.generation).changes
    : db.prepare("UPDATE attachments SET canary_detail = ?, updated_at = ? WHERE attachment_id = ? AND generation = ? AND lifecycle_state = 'attached' AND model_canary = 'skipped'").run(JSON.stringify(Object.fromEntries(Object.entries(failed).map(([kind, text]) => [kind, text.slice(0, canaryDetailLimit)]))), at, row.attachmentId, row.generation).changes;
  if (Number(changes) === 1) projectionChanged(db);
};

/** Records the version an attached agent now reports after it updated itself
 * in place, only while the row is still attached at the generation it was
 * read with. No digest holds the version, so nothing else moves. */
export const recordAttachedBinaryVersion = (db: DatabaseSync, row: AttachmentRow, binaryVersion: string, at: string): boolean => {
  const changed = Number(db.prepare("UPDATE attachments SET binary_version = ?, updated_at = ? WHERE attachment_id = ? AND generation = ? AND lifecycle_state = 'attached' AND binary_version = ?").run(binaryVersion, at, row.attachmentId, row.generation, row.binaryVersion).changes) === 1;
  if (changed) projectionChanged(db);
  return changed;
};

/** Turns a staged change into an attachment. A model-only generation carries
 * `skipped`; it never represents that value as a passed tool canary. When the
 * agent rewrote its file while proving itself, `rewritten` records those bytes
 * in the same statement, so the record never holds one without the other. */
export const settleStagedAttachment = (db: DatabaseSync, attachmentId: string, model: "pass" | "skipped", tool: "pass" | "skipped", restore: Pick<AttachmentRow, "restoreDigest" | "restoreBytes">, at: string, rewritten?: { readonly managedDigest: string; readonly managedEffectDigest: string | undefined }): void => {
  const changes = db.prepare("UPDATE attachments SET lifecycle_state = 'attached', restore_digest = ?, restore_bytes = ?, model_canary = ?, tool_canary = ?, managed_digest = COALESCE(?, managed_digest), managed_effect_digest = COALESCE(?, managed_effect_digest), updated_at = ? WHERE attachment_id = ? AND lifecycle_state = 'staging'").run(restore.restoreDigest, restore.restoreBytes ?? null, model, tool, rewritten?.managedDigest ?? null, rewritten?.managedEffectDigest ?? null, at, attachmentId).changes;
  if (Number(changes) !== 1) throw new Error("connectd could not settle the staged attachment");
  projectionChanged(db);
};

/**
 * Puts back the exact attachment a failed replacement superseded.
 *
 * `supersedeAttachment` records the predecessor's identity with the staged
 * replacement. Rollback must never infer it from timestamps or generations:
 * an older detached record can share either of those values.
 * This covers a full repair as well as a model-only-to-tools upgrade: a repair
 * deliberately restores owner drift, so the prior row's old managed digest is
 * not expected to equal the restored file bytes.
 */
export const reinstateSupersededAttachment = (db: DatabaseSync, staged: AttachmentRow, at: string): boolean => {
  const predecessorAttachmentId = (db.prepare("SELECT predecessor_attachment_id FROM attachments WHERE attachment_id = ? AND lifecycle_state = 'detached'").get(staged.attachmentId) as { readonly predecessor_attachment_id?: string | null } | undefined)?.predecessor_attachment_id ?? undefined;
  if (predecessorAttachmentId === undefined) return false;
  const changes = db.prepare(
    "UPDATE attachments SET lifecycle_state = 'attached', updated_at = ? WHERE attachment_id = ? AND agent_id = ? AND lifecycle_state = 'detached' AND model_canary IN ('pass', 'skipped') AND tool_canary IN ('pass', 'skipped') AND 'pass' IN (model_canary, tool_canary)",
  ).run(at, predecessorAttachmentId, staged.agentId).changes;
  if (Number(changes) !== 1) return false;
  projectionChanged(db);
  return true;
};

/**
 * Ends an attachment, recording what the canaries actually said.
 *
 * This is the one way out of both staging and attached, because a change that
 * was undone and a change the owner asked to remove leave the same thing
 * behind: an agent whose file is back as Connect found it.
 */
export const releaseAttachment = (db: DatabaseSync, attachmentId: string, canaries: { readonly model: CanaryOutcomeV1; readonly tool: CanaryOutcomeV1 }, at: string): void => {
  const changes = db.prepare("UPDATE attachments SET lifecycle_state = 'detached', model_canary = ?, tool_canary = ?, updated_at = ? WHERE attachment_id = ? AND lifecycle_state <> 'detached'").run(canaries.model, canaries.tool, at, attachmentId).changes;
  if (Number(changes) !== 1) throw new Error("connectd could not release the attachment");
  projectionChanged(db);
};

/** Ends a live attachment the owner detached and fails the approvals that waited on it, together or not at all. */
export const releaseLiveAttachment = (db: DatabaseSync, attachmentId: string, canaries: { readonly model: CanaryOutcomeV1; readonly tool: CanaryOutcomeV1 }, at: string): void => {
  db.exec("BEGIN IMMEDIATE");
  try {
    rejectPendingForAttachmentRelease(db, attachmentId, at);
    // A detached harness's tokens end with it and do not come back when it is attached again.
    db.prepare("UPDATE harness_tokens SET revoked_at = ? WHERE revoked_at IS NULL AND agent_id = (SELECT agent_id FROM attachments WHERE attachment_id = ?)").run(at, attachmentId);
    releaseAttachment(db, attachmentId, canaries, at);
    db.exec("COMMIT");
  } catch (error) { try { db.exec("ROLLBACK"); } catch { /* the failed statement already ended it */ } throw error; }
};

/**
 * Ends a staged attempt and brings back the proven attachment it replaced in
 * one transaction, so no failure between the two can leave the agent with
 * neither. `reinstate` says whether the file on disk still carries that
 * attachment's lines. `restoredDigest` is the digest of the file the attempt
 * left, so its answer and every replay name the bytes now on disk.
 */
export const releaseStagedAttachment = (db: DatabaseSync, staged: AttachmentRow, canaries: { readonly model: CanaryOutcomeV1; readonly tool: CanaryOutcomeV1 }, at: string, reinstate: boolean, failure?: AttachmentApplyFailure, restoredDigest?: string): boolean => {
  db.exec("BEGIN IMMEDIATE");
  try {
    rejectPendingForAttachmentRelease(db, staged.attachmentId, at);
    if (failure !== undefined) db.prepare("UPDATE attachments SET apply_failure = ? WHERE attachment_id = ? AND lifecycle_state = 'staging'").run(storedFailure(failure), staged.attachmentId);
    if (restoredDigest !== undefined) db.prepare("UPDATE attachments SET restore_digest = ? WHERE attachment_id = ? AND lifecycle_state = 'staging'").run(restoredDigest, staged.attachmentId);
    releaseAttachment(db, staged.attachmentId, canaries, at);
    const reinstated = reinstate && reinstateSupersededAttachment(db, staged, at);
    db.exec("COMMIT");
    return reinstated;
  } catch (error) { try { db.exec("ROLLBACK"); } catch { /* the failed statement already ended it */ } throw error; }
};
