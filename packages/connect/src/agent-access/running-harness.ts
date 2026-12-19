import type { DatabaseSync } from "node:sqlite";
import type { AgentResultV1, RunningHarnessV1 } from "../contracts/types.js";
import { AgentApplyError, givesConnectModel, type AgentAdapter, type AgentInstallationV1 } from "../internal/agents/agent-adapter.js";
import { attachmentCredentialEffectDigest, readAttachmentCredential } from "../internal/agents/attachment-credentials.js";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import { shownPath } from "../internal/agents/adapters/owned-file.js";
import { findAttachedById, rewriteAttachedManaged, type AttachmentRow } from "../internal/persistence/attachment-store.js";
import { attachmentRepairRequired, markAttachmentRepairAttempted, settleAttachmentRepair, stageAttachmentRepair, stagedAttachmentRepairs, type AttachmentRepairRow, type ManagedRecord } from "../internal/persistence/attachment-repair-store.js";
import { keptForRepair, rejectedResult, rollbackReason, sourceDigest, type PendingPlan } from "./agent-access-primitives.js";
import { appliedVerification, fileAfterCanaries, restoreOwed, type CanaryTally, type createAttachmentCanaries } from "./attachment-canaries.js";
import { repairSay, reportCheck, reportWrite, type RepairSteps } from "./repair-progress.js";
import { forgetRefusals, keepsRefusing, workedSince } from "../internal/agents/refusal-watch.js";

type CachedPass = { readonly attachmentId: string; readonly generation: number; readonly verifierDigest: string; readonly managedDigest: string; readonly secret: string };

/**
 * What a copy of the harness already running needs once its pass changed.
 *
 * A harness reads the helper's arguments, and with them the generation, when
 * it starts. One started before the change keeps asking for the old pass,
 * which no longer opens. Connect stops a shared background server the harness
 * itself documents, so the next window starts one on the new arguments; any
 * window already open must still be restarted, and the answer says so.
 */
export const afterPassChanged = async (adapter: AgentAdapter, installation: AgentInstallationV1): Promise<{ readonly runningHarness: RunningHarnessV1; readonly backgroundServerStopped?: true }> => {
  const stopped = await adapter.stopBackgroundServer?.(installation).catch(() => false) ?? false;
  return stopped ? { runningHarness: "restart_required", backgroundServerStopped: true } : { runningHarness: "restart_required" };
};

/**
 * Why the harness's own running copy stopped using Connect, unless the owner turned that watch off with
 * ENCLAVIS_CONNECT_HARNESS_WATCH=off: what the harness itself wrote on this Mac, or Connect refusing it again and
 * again. Either one is over once a call from the harness works again.
 */
export const harnessFailing = async (adapter: AgentAdapter, installation: AgentInstallationV1): Promise<string | undefined> => {
  if (process.env.ENCLAVIS_CONNECT_HARNESS_WATCH === "off") return undefined;
  const own = await adapter.harnessFailure?.(installation).catch(() => undefined);
  if (own !== undefined && !workedSince(adapter.agentId, own.atMs)) return own.cause;
  return keepsRefusing(adapter.agentId) ? `Connect refused ${installation.displayName} again and again. A ${installation.displayName} window that was open before its pass changed may still use the old pass. Quit that window and open it again.` : undefined;
};

interface RepairInPlaceOptions {
  readonly database: DatabaseSync;
  readonly credentials?: CredentialStore;
  readonly modelOrigin: () => string;
  readonly runCanaries: ReturnType<typeof createAttachmentCanaries>;
  readonly attachmentCredentials: Map<string, CachedPass>;
  readonly capabilities: (adapter: AgentAdapter) => { readonly model: boolean };
}

const managedOf = ({ managedDigest, managedEffectDigest, restoreDigest, restoreBytes }: ManagedRecord): ManagedRecord => ({ managedDigest, managedEffectDigest, restoreDigest, restoreBytes });

/**
 * Ends a repair with its answer, and with the row back as it was unless the
 * harness keeps the new lines. Both land together, so a repair is never ended
 * with its row half way.
 */
const settleRepair = (database: DatabaseSync, repair: AttachmentRepairRow, state: "settled" | "repair_required", result: AgentResultV1, rowBack: boolean, at: Date): AgentResultV1 => {
  database.exec("BEGIN IMMEDIATE");
  try {
    const row = rowBack ? findAttachedById(database, repair.attachmentId) : undefined;
    if (row?.generation === repair.generation && row.managedDigest === repair.after.managedDigest) rewriteAttachedManaged(database, row, repair.before.managedDigest, repair.before.managedEffectDigest, at.toISOString(), { restoreDigest: repair.before.restoreDigest, restoreBytes: repair.before.restoreBytes });
    settleAttachmentRepair(database, repair.planId, state, result, at.toISOString());
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  return result;
};

/**
 * Ends a repair that proved nothing.
 *
 * A harness that may have cleared the sign in its old lines used cannot use
 * them again, so those are never written back: the new lines stay and the
 * harness needs repair. Otherwise the file goes back to what the repair found
 * and the row to the attachment that was already working. A file somebody else
 * changed meanwhile is theirs, so it stays, the row still goes back, and the
 * harness needs repair, since nothing checked what it holds now.
 */
const unwindRepair = async (database: DatabaseSync, adapter: AgentAdapter, installation: AgentInstallationV1, repair: AttachmentRepairRow, loginCleared: boolean, failed: AgentResultV1, at: Date, steps?: RepairSteps): Promise<AgentResultV1> => {
  const name = installation.displayName;
  steps?.start("restore");
  if (loginCleared) { steps?.fail("restore", repairSay.keptNew(name)); return settleRepair(database, repair, "repair_required", keptForRepair(repair.planId, name), false, at); }
  const current = await adapter.readSource(installation).catch(() => undefined);
  let back = sourceDigest(current) === sourceDigest(repair.source);
  if (!back && sourceDigest(current) === repair.after.managedDigest) {
    try {
      if (adapter.restoreManagedFragment !== undefined) await adapter.restoreManagedFragment(installation, repair.source, current);
      else await adapter.applyManagedFragment(installation, repair.source, current);
    } catch { /* the file read next decides */ }
    back = sourceDigest(await adapter.readSource(installation).catch(() => undefined)) === sourceDigest(repair.source);
  }
  if (back) steps?.done("restore", repairSay.back); else steps?.fail("restore", repairSay.notBack);
  return back ? settleRepair(database, repair, "settled", failed, true, at)
    : settleRepair(database, repair, "repair_required", rejectedResult(repair.planId, "apply_failed", `${shownPath(installation.configPath)} changed while Connect checked ${name}, so Connect left it as it is. Repair ${name} again.`), true, at);
};

/**
 * A repair whose pass still opens, made at the attachment's own generation.
 *
 * The pass, the generation and the helper's arguments stay as they are, so a
 * harness already running on them keeps working. Only the file and the
 * owner's earlier copy on record change. The repair is recorded first, with
 * the row and the file as they were. The row moves next, while it is still
 * the one read here, and the file follows; the checks then run on the same
 * pass. Checks that pass end the record with the answer. Checks that fail put
 * the file and the row back as they were, or mark the harness for repair.
 */
export const createRepairInPlace = ({ database, credentials, modelOrigin, runCanaries, attachmentCredentials, capabilities }: RepairInPlaceOptions) =>
  async (adapter: AgentAdapter, plan: PendingPlan, planId: string, live: AttachmentRow, source: string | undefined, at: Date, steps?: RepairSteps): Promise<AgentResultV1> => {
    const name = plan.installation.displayName;
    const leaf = adapter.attachmentCredentialLeaf;
    const secret = credentials === undefined || leaf === undefined || live.verifierDigest === undefined || live.lifecycleState !== "attached" ? undefined
      : await readAttachmentCredential(credentials, live.attachmentId, live.generation, live.verifierDigest);
    if (leaf === undefined || secret === undefined || live.verifierDigest === undefined || plan.surface === undefined) return rejectedResult(planId, "generation_conflict", `${name}'s pass changed since you looked. Repair ${name} again.`);
    // A plan made before the harness needed repair cannot clear it here: only a new generation's full checks can.
    if (attachmentRepairRequired(database, live.attachmentId, live.generation)) return rejectedResult(planId, "generation_conflict", `${name} needs a full repair since you looked. Repair ${name} again.`);
    const installation = plan.installation;
    const restore = restoreOwed(plan, live);
    const written: AttachmentRow = { ...live, ...restore, managedDigest: sourceDigest(plan.bytes), managedEffectDigest: attachmentCredentialEffectDigest(leaf, plan.bytes) };
    const remember = (managedDigest: string): void => { attachmentCredentials.set(live.agentId, { attachmentId: live.attachmentId, generation: live.generation, verifierDigest: live.verifierDigest!, managedDigest, secret }); };
    const repair: AttachmentRepairRow = { planId, planDigest: plan.planDigest, attachmentId: live.attachmentId, generation: live.generation, state: "staged", before: managedOf(live), after: managedOf(written), source, attempted: false };
    steps?.start("copy");
    stageAttachmentRepair(database, repair, at.toISOString());
    if (!rewriteAttachedManaged(database, live, written.managedDigest, written.managedEffectDigest, at.toISOString(), restore)) return settleRepair(database, repair, "settled", rejectedResult(planId, "generation_conflict"), false, at);
    remember(written.managedDigest);
    steps?.done("copy", repairSay.copy);

    const tally: CanaryTally = { model: givesConnectModel(capabilities(adapter).model, plan.surface) ? "pending" : "skipped", tool: plan.surface.toolKey === undefined ? "skipped" : "pending", detail: {}, stop: {} };
    let wrote = false;
    // An apply error is raised only after the bytes were written, so the
    // harness may have cleared the sign in its old lines used, as a write that
    // finished may have.
    let touched = false;
    let failing: string | undefined;
    try {
      steps?.start("write");
      markAttachmentRepairAttempted(database, planId);
      await adapter.applyManagedFragment(installation, plan.bytes, source);
      wrote = true;
      touched = true;
      // The key was read above. A harness whose own running copy turned Connect off starts again on these settings.
      failing = await harnessFailing(adapter, installation);
      const stopped = failing !== undefined && await adapter.stopBackgroundServer?.(installation).catch(() => false) === true;
      // The harness starts again on these settings, so what Connect refused before does not count after this.
      if (failing !== undefined) forgetRefusals(adapter.agentId);
      reportWrite(steps, adapter, installation, source, plan.bytes, failing === undefined ? undefined : repairSay.service(name, stopped));
      await runCanaries(adapter, live.agentId, installation, plan.surface, secret, tally, false, steps, { digest: written.managedDigest, generation: live.generation });
    } catch (error) {
      if (!wrote) steps?.fail("write", repairSay.notWritten);
      steps?.stop();
      if (error instanceof AgentApplyError) touched = true;
      tally.model = tally.model === "pass" || tally.model === "skipped" ? tally.model : "fail";
      tally.tool = tally.tool === "skipped" ? "skipped" : "fail";
    }
    const { model, tool } = tally;
    const passed = wrote && (model === "pass" || model === "skipped") && (tool === "pass" || tool === "skipped");
    let held = false;
    if (passed) {
      steps?.start("check");
      const { after, rewrite, holds } = await fileAfterCanaries(adapter, installation, plan.bytes, written.managedDigest, restore.restoreBytes, live.generation, modelOrigin());
      const stillFailing = holds && failing !== undefined && await harnessFailing(adapter, installation) !== undefined;
      if (stillFailing) steps?.fail("check", repairSay.stillOff(name));
      else reportCheck(steps, name, holds, rewrite !== undefined);
      // The settings are Connect's and they work, so they stay. Only the harness's running copy did not start again.
      if (stillFailing) return settleRepair(database, repair, "settled", rejectedResult(planId, "apply_failed", `${name} still has Connect turned off. Quit ${name}, open it again, then choose Fix again.`), false, at);
      held = holds;
      if (holds) {
        const applied: AgentResultV1 = { schema: "AgentResultV1", status: "applied", planId, planDigest: plan.planDigest, currentGeneration: live.generation, verification: appliedVerification(model, tool), runningHarness: "kept_working" };
        database.exec("BEGIN IMMEDIATE");
        let promoted = false;
        try {
          promoted = rewrite === undefined || rewriteAttachedManaged(database, written, sourceDigest(after), attachmentCredentialEffectDigest(leaf, after), at.toISOString(), rewrite.restore === restore.restoreBytes ? restore : { restoreDigest: sourceDigest(rewrite.restore), restoreBytes: rewrite.restore });
          if (promoted) settleAttachmentRepair(database, planId, "settled", applied, at.toISOString());
          database.exec(promoted ? "COMMIT" : "ROLLBACK");
        } catch { database.exec("ROLLBACK"); promoted = false; }
        if (promoted) {
          if (rewrite !== undefined) remember(sourceDigest(after));
          return applied;
        }
      }
    }

    // Nothing new was proved, so the file and the record go back to the
    // attachment that was already working, or the harness needs repair.
    const loginCleared = touched && adapter.restoreLeansOnClearedLogin?.(source) === true;
    const failed = (): AgentResultV1 => {
      if (!wrote) return rejectedResult(planId, "apply_failed", `Connect could not write ${name}'s settings, so ${name}'s settings stay as they were. Try again.`);
      // Both checks passed, so no check failed: the file or its record stopped the repair.
      if (passed) return held ? rejectedResult(planId, "apply_failed", `Connect could not record the new setup for ${name}, so it put the settings back as they were. Try again.`)
        : rejectedResult(planId, "generation_conflict", `${shownPath(installation.configPath)} no longer held Connect's lines after the checks passed, so ${name}'s settings stay as they were before this repair. Repair ${name} again.`);
      const outcome = tally.model === "pass" || tally.model === "skipped" ? tally.model : "fail";
      return { schema: "AgentResultV1", status: "rolled_back", planId, planDigest: plan.planDigest, reason: rollbackReason(outcome, tally.tool), restoredStateDigest: sourceDigest(source), ...(Object.keys(tally.detail).length === 0 ? {} : { canaryDetail: tally.detail }), ...(Object.keys(tally.stop).length === 0 ? {} : { canaryStop: tally.stop }) };
    };
    const ended = await unwindRepair(database, adapter, installation, { ...repair, attempted: true }, loginCleared, failed(), at, steps);
    remember(findAttachedById(database, live.attachmentId)?.managedDigest ?? live.managedDigest);
    return ended;
  };

/**
 * Ends the repairs a stopped daemon left part way.
 *
 * Nothing here guesses that a repair worked. One that never reached the file
 * puts the row back. One that did is unwound like a repair whose checks
 * failed, so the file and the row go back, or the harness needs repair.
 */
export const recoverRepairs = async (database: DatabaseSync, byId: ReadonlyMap<string, AgentAdapter>, at: Date): Promise<void> => {
  for (const repair of stagedAttachmentRepairs(database)) {
    try {
      const row = findAttachedById(database, repair.attachmentId);
      const adapter = row === undefined ? undefined : byId.get(row.agentId);
      if (row === undefined || adapter === undefined || row.generation !== repair.generation) { settleRepair(database, repair, "settled", rejectedResult(repair.planId, "generation_conflict"), false, at); continue; }
      const installation: AgentInstallationV1 = { agentId: row.agentId, displayName: adapter.displayName, binaryPath: row.binaryPath, binaryVersion: row.binaryVersion, configPath: row.configPath, supported: true };
      const name = adapter.displayName;
      const stopped = rejectedResult(repair.planId, "apply_failed", `Connect stopped before it finished checking ${name}, so it ${repair.attempted ? "put" : "left"} ${name}'s settings ${repair.attempted ? "back " : ""}as they were. Repair ${name} again.`);
      if (!repair.attempted) { settleRepair(database, repair, "settled", stopped, true, at); continue; }
      await unwindRepair(database, adapter, installation, repair, adapter.restoreLeansOnClearedLogin?.(repair.source) === true, stopped, at);
    } catch { /* left staged, so the next pass tries again */ }
  }
};
