import type { DatabaseSync } from "node:sqlite";
import type { AgentAdapter, AgentInstallationV1 } from "../internal/agents/agent-adapter.js";
import { findAttachedById, recordAllowedChecks } from "../internal/persistence/attachment-store.js";
import { attachmentUsable } from "../internal/persistence/attachment-repair-store.js";
import { credentialLeafFor } from "./agent-plan.js";
import type { CanaryTally, createAttachmentCanaries } from "./attachment-canaries.js";
import type { createAgentSurfaceResolver } from "./agent-surface-resolver.js";

interface AllowedModelChecksOptions {
  readonly database: DatabaseSync;
  readonly byId: ReadonlyMap<string, AgentAdapter>;
  readonly installationFor: (adapter: AgentAdapter, retryFailed?: boolean) => Promise<AgentInstallationV1 | { readonly reason: "conflict" }>;
  readonly cachedAttachmentCredential: (agentId: string, generation: number) => Promise<string | undefined>;
  readonly runCanaries: ReturnType<typeof createAttachmentCanaries>;
  readonly surfaceNow: ReturnType<typeof createAgentSurfaceResolver>;
  readonly now: () => Date;
}

/**
 * The checks an attachment to an Enclavis model left waiting, run once each
 * time Enclavis acknowledges that attachment, which it does only once the
 * owner has allowed it. They run on the attachment's own generation and pass,
 * against the file it wrote, and a pass makes it a harness Connect launches.
 * A failure keeps it attached and waiting for the next acknowledgement.
 */
export const createAllowedModelChecks = ({ database, byId, installationFor, cachedAttachmentCredential, runCanaries, surfaceNow, now }: AllowedModelChecksOptions) =>
  async (attachmentId: string): Promise<void> => {
    const row = findAttachedById(database, attachmentId);
    const adapter = row === undefined ? undefined : byId.get(row.agentId);
    if (row === undefined || adapter === undefined || row.modelCanary !== "skipped" || row.credentialModelKey?.startsWith("enclavis/") !== true || !attachmentUsable(database, row)) return;
    const installation = await installationFor(adapter, false);
    if ("reason" in installation || installation.binaryPath !== row.binaryPath || installation.configPath !== row.configPath) return;
    // The same model and tool the attachment wrote, or nothing: a changed account is the owner's Repair.
    const surface = await surfaceNow(row.credentialToolKey !== undefined);
    if (typeof surface !== "object" || surface.modelKey !== row.credentialModelKey || surface.toolKey !== row.credentialToolKey) return;
    if (!adapter.holdsConnect(await adapter.readSource(installation).catch(() => undefined), surface.modelOrigin, row.generation)) return;
    const secret = await cachedAttachmentCredential(row.agentId, row.generation);
    if (secret === undefined) return;
    const tally: CanaryTally = { model: "pending", tool: row.credentialToolKey === undefined ? "skipped" : "pending", detail: {}, stop: {} };
    await runCanaries(adapter, row.agentId, installation, { ...surface, credentialLeaf: credentialLeafFor(adapter, row.generation) }, secret, tally, true).catch(() => undefined);
    const passed = tally.model === "pass" && (tally.tool === "pass" || tally.tool === "skipped");
    console.error(JSON.stringify({ event: "allowed_model_checks", agentId: row.agentId, model: tally.model, tool: tally.tool }));
    recordAllowedChecks(database, row, tally.tool === "pass" ? "pass" : "skipped", passed ? undefined : tally.model !== "pass" ? { model: tally.detail.model ?? "no model call reached Connect" } : { tool: tally.detail.tool ?? "no tool call reached Connect" }, now().toISOString());
  };
