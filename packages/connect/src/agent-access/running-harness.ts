import type { DatabaseSync } from "node:sqlite";
import type { AgentResultV1, RunningHarnessV1 } from "../contracts/types.js";
import type { AgentAdapter, AgentInstallationV1 } from "../internal/agents/agent-adapter.js";
import { attachmentCredentialEffectDigest, readAttachmentCredential } from "../internal/agents/attachment-credentials.js";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import { shownPath } from "../internal/agents/adapters/owned-file.js";
import { rewriteAttachedManaged, type AttachmentRow } from "../internal/persistence/attachment-store.js";
import { keptForRepair, rejectedResult, rollbackReason, sourceDigest, type PendingPlan } from "./agent-access-primitives.js";
import { appliedVerification, fileAfterCanaries, restoreOwed, type CanaryTally, type createAttachmentCanaries } from "./attachment-canaries.js";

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

interface RepairInPlaceOptions {
  readonly database: DatabaseSync;
  readonly credentials?: CredentialStore;
  readonly modelOrigin: () => string;
  readonly runCanaries: ReturnType<typeof createAttachmentCanaries>;
  readonly attachmentCredentials: Map<string, CachedPass>;
  readonly capabilities: (adapter: AgentAdapter) => { readonly model: boolean };
}

/**
 * A repair whose pass still opens, made at the attachment's own generation.
 *
 * The pass, the generation and the helper's arguments stay as they are, so a
 * harness already running on them keeps working. Only the file and the
 * owner's earlier copy on record change. The record moves first, while it is
 * still the one read here, and the file follows; the checks then run on the
 * same pass. Checks that fail put the file and the record back as they were.
 */
export const createRepairInPlace = ({ database, credentials, modelOrigin, runCanaries, attachmentCredentials, capabilities }: RepairInPlaceOptions) =>
  async (adapter: AgentAdapter, plan: PendingPlan, planId: string, live: AttachmentRow, source: string | undefined, at: Date): Promise<AgentResultV1> => {
    const name = plan.installation.displayName;
    const leaf = adapter.attachmentCredentialLeaf;
    const secret = credentials === undefined || leaf === undefined || live.verifierDigest === undefined || live.lifecycleState !== "attached" ? undefined
      : await readAttachmentCredential(credentials, live.attachmentId, live.generation, live.verifierDigest);
    if (leaf === undefined || secret === undefined || live.verifierDigest === undefined || plan.surface === undefined) return rejectedResult(planId, "generation_conflict", `${name}'s pass changed since you looked. Repair ${name} again.`);
    const installation = plan.installation;
    const restore = restoreOwed(plan, live);
    const written: AttachmentRow = { ...live, ...restore, managedDigest: sourceDigest(plan.bytes), managedEffectDigest: attachmentCredentialEffectDigest(leaf, plan.bytes) };
    const remember = (managedDigest: string): void => { attachmentCredentials.set(live.agentId, { attachmentId: live.attachmentId, generation: live.generation, verifierDigest: live.verifierDigest!, managedDigest, secret }); };
    if (!rewriteAttachedManaged(database, live, written.managedDigest, written.managedEffectDigest, at.toISOString(), restore)) return rejectedResult(planId, "generation_conflict");
    remember(written.managedDigest);

    const tally: CanaryTally = { model: capabilities(adapter).model ? "pending" : "skipped", tool: plan.surface.toolKey === undefined ? "skipped" : "pending", detail: {}, stop: {} };
    let wrote = false;
    try {
      await adapter.applyManagedFragment(installation, plan.bytes, source);
      wrote = true;
      await runCanaries(adapter, live.agentId, installation, plan.surface, secret, tally);
    } catch {
      tally.model = tally.model === "pass" || tally.model === "skipped" ? tally.model : "fail";
      tally.tool = tally.tool === "skipped" ? "skipped" : "fail";
    }
    const { model, tool } = tally;
    if (wrote && (model === "pass" || model === "skipped") && (tool === "pass" || tool === "skipped")) {
      const { after, rewrite, holds } = await fileAfterCanaries(adapter, installation, plan.bytes, written.managedDigest, restore.restoreBytes, live.generation, modelOrigin());
      if (holds && (rewrite === undefined || rewriteAttachedManaged(database, written, sourceDigest(after), attachmentCredentialEffectDigest(leaf, after), at.toISOString(), rewrite.restore === restore.restoreBytes ? restore : { restoreDigest: sourceDigest(rewrite.restore), restoreBytes: rewrite.restore }))) {
        if (rewrite !== undefined) remember(sourceDigest(after));
        return { schema: "AgentResultV1", status: "applied", planId, planDigest: plan.planDigest, currentGeneration: live.generation, verification: appliedVerification(model, tool), runningHarness: "kept_working" };
      }
    }

    // Nothing new was proved, so the file and the record go back to the
    // attachment that was already working. An agent that cleared its earlier
    // sign in cannot use the old lines again, so those stay for repair.
    if (wrote && adapter.restoreLeansOnClearedLogin?.(source) === true) return keptForRepair(planId, name);
    const leftAsIs = rejectedResult(planId, "apply_failed", `${shownPath(installation.configPath)} changed while Connect checked ${name}, so Connect left it as it is. Repair ${name} again.`);
    const current = await adapter.readSource(installation).catch(() => undefined);
    if (sourceDigest(current) !== sourceDigest(source)) {
      if (sourceDigest(current) !== written.managedDigest) return leftAsIs;
      try {
        if (adapter.restoreManagedFragment !== undefined) await adapter.restoreManagedFragment(installation, source, current);
        else await adapter.applyManagedFragment(installation, source, current);
      } catch { /* the file read next decides */ }
      if (sourceDigest(await adapter.readSource(installation).catch(() => undefined)) !== sourceDigest(source)) return leftAsIs;
    }
    rewriteAttachedManaged(database, written, live.managedDigest, live.managedEffectDigest, at.toISOString(), { restoreDigest: live.restoreDigest, restoreBytes: live.restoreBytes });
    remember(live.managedDigest);
    if (!wrote) return rejectedResult(planId, "apply_failed", `Connect could not write ${name}'s settings, so it left them as they were. Try again.`);
    const failed = tally.model === "pass" || tally.model === "skipped" ? tally.model : "fail";
    return { schema: "AgentResultV1", status: "rolled_back", planId, planDigest: plan.planDigest, reason: rollbackReason(failed, tally.tool), restoredStateDigest: sourceDigest(source), ...(Object.keys(tally.detail).length === 0 ? {} : { canaryDetail: tally.detail }), ...(Object.keys(tally.stop).length === 0 ? {} : { canaryStop: tally.stop }) };
  };
