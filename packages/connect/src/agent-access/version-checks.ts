import type { DatabaseSync } from "node:sqlite";
import type { AgentAdapter, AgentInstallationV1 } from "../internal/agents/agent-adapter.js";
import { recordHarnessUpdate } from "../internal/agents/harness-updates.js";
import { findAttachedById, type AttachmentRow } from "../internal/persistence/attachment-store.js";
import { attachmentUsable, enclavisModelsState, settleAttachmentRepair, stageAttachmentRepair } from "../internal/persistence/attachment-repair-store.js";
import { digest, rejectedResult } from "./agent-access-primitives.js";
import { credentialLeafFor } from "./agent-plan.js";
import type { CanaryTally, createAttachmentCanaries } from "./attachment-canaries.js";
import type { createAgentSurfaceResolver } from "./agent-surface-resolver.js";

interface VersionChecksOptions {
  readonly database: DatabaseSync;
  readonly byId: ReadonlyMap<string, AgentAdapter>;
  readonly installationFor: (adapter: AgentAdapter, retryFailed?: boolean) => Promise<AgentInstallationV1 | { readonly reason: "conflict" }>;
  readonly cachedAttachmentCredential: (agentId: string, generation: number) => Promise<string | undefined>;
  readonly runCanaries: ReturnType<typeof createAttachmentCanaries>;
  readonly surfaceNow: ReturnType<typeof createAgentSurfaceResolver>;
  readonly now: () => Date;
}

/**
 * The repair record a failed check leaves, so the harness list can say why. A failed check stops the
 * checks for that generation, so there is one at most, and it stays found if the person puts the old version back.
 */
export const versionCheckPlanId = (row: Pick<AttachmentRow, "attachmentId" | "generation">): string =>
  `version-check:${row.attachmentId}:${row.generation}`;

/**
 * A harness that changed its version under an attachment stays attached, and
 * Connect checks the new version at once with the same calls an attach makes:
 * one model call and one tool call through Connect, on the attachment's own
 * generation and pass. A pass is one quiet line in Activity. A fail marks the
 * attachment for Repair with the reason, and Repair sets it up again at a new
 * generation with full checks.
 */
export const createVersionChecks = ({ database, byId, installationFor, cachedAttachmentCredential, runCanaries, surfaceNow, now }: VersionChecksOptions) =>
  async (attachmentId: string, from: string): Promise<void> => {
    const row = findAttachedById(database, attachmentId);
    const skipped = (why: string): void => { console.error(JSON.stringify({ event: "version_check_skipped", ...(row === undefined ? {} : { agentId: row.agentId }), why })); };
    const adapter = row === undefined ? undefined : byId.get(row.agentId);
    if (row === undefined || adapter === undefined) return skipped("no_row");
    // An attachment to an Enclavis model waits for the owner's Allow, and its checks run then.
    if (enclavisModelsState(row) !== undefined) return skipped("enclavis_model");
    if (!attachmentUsable(database, row)) return skipped("not_usable");
    const installation = await installationFor(adapter, false);
    if ("reason" in installation) return skipped("no_installation");
    if (installation.binaryVersion !== row.binaryVersion || installation.binaryPath !== row.binaryPath || installation.configPath !== row.configPath) return skipped("installation_changed");
    const surface = await surfaceNow(row.credentialToolKey !== undefined);
    if (typeof surface !== "object" || surface.modelKey !== row.credentialModelKey || surface.toolKey !== row.credentialToolKey) return skipped("surface_changed");
    const secret = await cachedAttachmentCredential(row.agentId, row.generation);
    if (secret === undefined) return skipped("no_pass");
    const tally: CanaryTally = { model: "pending", tool: row.credentialToolKey === undefined ? "skipped" : "pending", detail: {}, stop: {} };
    await runCanaries(adapter, row.agentId, installation, { ...surface, credentialLeaf: credentialLeafFor(adapter, row.generation) }, secret, tally, true).catch(() => undefined);
    console.error(JSON.stringify({ event: "version_check", agentId: row.agentId, from, to: row.binaryVersion, model: tally.model, tool: tally.tool }));
    const name = adapter.displayName;
    if (tally.model === "pass" && (tally.tool === "pass" || tally.tool === "skipped")) return recordHarnessUpdate(database, row.agentId, from, row.binaryVersion, true, `${name} updated to ${row.binaryVersion}. Still connected.`);
    const cause = tally.model !== "pass"
      ? `${name} ${row.binaryVersion} did not reach Connect's model when Connect checked it after the update.`
      : `${name} ${row.binaryVersion} reached Connect's model, but not Connect's tools, when Connect checked it after the update.`;
    // Only an attachment still at the generation and version just checked is marked.
    const current = findAttachedById(database, attachmentId);
    if (current?.generation !== row.generation || current.binaryVersion !== row.binaryVersion) return;
    const planId = versionCheckPlanId(row);
    const at = now().toISOString();
    const kept = { managedDigest: row.managedDigest, managedEffectDigest: row.managedEffectDigest, restoreDigest: row.restoreDigest, restoreBytes: row.restoreBytes };
    stageAttachmentRepair(database, { planId, planDigest: digest(planId), attachmentId, generation: row.generation, state: "staged", before: kept, after: kept, source: undefined, attempted: false }, at);
    settleAttachmentRepair(database, planId, "repair_required", rejectedResult(planId, "verification_failed", cause), at);
    recordHarnessUpdate(database, row.agentId, from, row.binaryVersion, false, `${cause} Press Repair on ${name} in Connect.`);
  };
