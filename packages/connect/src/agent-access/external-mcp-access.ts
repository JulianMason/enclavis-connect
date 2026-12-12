import type { DatabaseSync } from "node:sqlite";
import type { AgentResultV1 } from "../contracts/types.js";
import type { Toolkits } from "../toolkits/index.js";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import { attachmentCredentialBindingDigest, attachmentCredentialLocator, credentialVerifierDigest, forgetAttachmentSecrets, issueAttachmentCredential, readAttachmentCredential } from "../internal/agents/attachment-credentials.js";
import { externalMcpAgentId, externalMcpDeliveryMode, externalMcpDisplayName, externalMcpMarker, externalMcpPassNotKept, externalMcpScopedPath, isExternalMcpAttachment } from "../internal/agents/external-mcp-client.js";
import { findLiveAttachment, insertStagedAttachment, lastAttachmentGeneration, liveAttachments, releaseLiveAttachment, releaseStagedAttachment, settleStagedAttachment, supersedeAttachment, type AttachmentRow } from "../internal/persistence/attachment-store.js";
import { applyFailureOf, applyFailureResult, digest, keychainRefusal, passesInKeychain, rejectedResult, sourceDigest, type PendingPlan } from "./agent-access-primitives.js";

interface ExternalMcpAccessOptions {
  readonly database: DatabaseSync;
  readonly credentials?: CredentialStore;
  readonly toolkits: Toolkits;
  readonly now: () => Date;
  readonly newId: () => string;
  readonly verifyDatabaseIdentity: () => void;
  readonly settledResult: (planId: string, planDigest: string) => AgentResultV1 | undefined;
  readonly externalPendingResult: (row: AttachmentRow, credential?: string) => AgentResultV1;
}

/**
 * The Other MCP app attachment. It has no file and no binary: Connect keeps a
 * pass for it in the keychain, hands that pass to the owner once, and counts
 * the app attached when it opens the Toolkit's tool server with that pass,
 * first initialize and then tools/list.
 */
export const createExternalMcpAccess = ({ database, credentials, toolkits, now, newId, verifyDatabaseIdentity, settledResult, externalPendingResult }: ExternalMcpAccessOptions) => {
  const handshakeStages = new Map<string, ReadonlySet<"initialize" | "tools_list">>();
  const currentCredential = (row: AttachmentRow | undefined): Promise<string | undefined> =>
    credentials === undefined || row?.verifierDigest === undefined ? Promise.resolve(undefined) : readAttachmentCredential(credentials, row.attachmentId, row.generation, row.verifierDigest);

  /** Settles a staged attachment once the app has made both handshake calls with its pass. */
  const observeHandshake = async (attachmentId: string, generation: number, stage: "initialize" | "tools_list"): Promise<boolean> => {
    const live = liveAttachments(database);
    // A staged attempt released by any other path leaves no stage behind.
    for (const staged of handshakeStages.keys()) if (!live.some((candidate) => candidate.attachmentId === staged && candidate.lifecycleState === "staging")) handshakeStages.delete(staged);
    const row = live.find((candidate) => candidate.attachmentId === attachmentId && candidate.generation === generation);
    if (row === undefined || row.lifecycleState !== "staging" || !isExternalMcpAttachment(row) || row.modelCanary !== "skipped" || row.toolCanary !== "pending") return false;
    if (stage === "initialize") {
      handshakeStages.set(row.attachmentId, new Set(["initialize"]));
      return false;
    }
    if (!handshakeStages.get(row.attachmentId)?.has("initialize")) return false;
    if (await currentCredential(row) === undefined) return false;
    const selected = await toolkits.snapshot({ toolkitId: row.toolkitId });
    if (selected.toolkits.length !== 1 || selected.toolkits[0]?.toolkitId !== row.toolkitId || selected.toolkits[0].lifecycleState !== "active") return false;
    verifyDatabaseIdentity();
    settleStagedAttachment(database, row.attachmentId, "skipped", "pass", { restoreDigest: row.restoreDigest, restoreBytes: row.restoreBytes }, now().toISOString());
    handshakeStages.delete(row.attachmentId);
    return true;
  };

  const readCredential = (generation: number): Promise<string | undefined> =>
    currentCredential(liveAttachments(database).find((candidate) => candidate.agentId === externalMcpAgentId && candidate.generation === generation && isExternalMcpAttachment(candidate)));

  const isAttached = async (): Promise<boolean> => {
    const row = findLiveAttachment(database, externalMcpAgentId);
    return row?.lifecycleState === "attached" && isExternalMcpAttachment(row) && await currentCredential(row) !== undefined;
  };

  /** Applies an approved plan for the app. The caller has already taken the plan out of pending. */
  const apply = async (plan: PendingPlan, planId: string, at: Date): Promise<AgentResultV1> => {
    if (credentials === undefined || (plan.command.kind !== "attach" && plan.command.kind !== "repair" && plan.command.kind !== "detach")) return rejectedResult(planId, "invalid_confirmation");
    const live = findLiveAttachment(database, externalMcpAgentId);
    if ((live?.generation ?? 0) !== plan.expectedGeneration || (live !== undefined && !isExternalMcpAttachment(live))) return rejectedResult(planId, "generation_conflict");
    // Attach, repair and detach each write or remove the app's pass, in the keychain when Connect keeps it there, so one check stops all three before anything changes.
    const keychainBlocked = await keychainRefusal(planId, externalMcpDisplayName, false, passesInKeychain()); if (keychainBlocked !== undefined) return keychainBlocked;
    if (plan.command.kind === "detach") {
      if (live === undefined) return rejectedResult(planId, "generation_conflict");
      releaseLiveAttachment(database, live.attachmentId, { model: live.modelCanary, tool: live.toolCanary }, at.toISOString());
      handshakeStages.delete(live.attachmentId);
      try { await credentials.remove(attachmentCredentialLocator(live.attachmentId, live.generation)); }
      catch { console.error(JSON.stringify({ event: "external_mcp_credential_cleanup_deferred", generation: live.generation })); }
      return { schema: "AgentResultV1", status: "detached", planId, planDigest: plan.planDigest, releasedGeneration: live.generation, restoredStateDigest: sourceDigest(undefined) };
    }
    const selected = await toolkits.snapshot({ toolkitId: plan.toolkitId });
    if (selected.toolkits.length !== 1 || selected.toolkits[0]?.toolkitId !== plan.toolkitId || selected.toolkits[0].lifecycleState !== "active") return rejectedResult(planId, "generation_conflict");
    if (lastAttachmentGeneration(database, externalMcpAgentId) !== plan.nextGeneration - 1) return rejectedResult(planId, "generation_conflict");
    const secret = issueAttachmentCredential();
    const attachmentId = newId();
    const row: AttachmentRow = {
      attachmentId,
      toolkitId: plan.toolkitId,
      agentId: externalMcpAgentId,
      generation: plan.nextGeneration,
      lifecycleState: "staging",
      binaryPath: externalMcpMarker,
      binaryVersion: "MCP Streamable HTTP",
      configPath: externalMcpMarker,
      sourceDigest: sourceDigest(undefined),
      managedDigest: digest(JSON.stringify({ kind: "external_mcp_client", toolkitId: plan.toolkitId, generation: plan.nextGeneration })),
      restoreDigest: sourceDigest(undefined),
      restoreBytes: undefined,
      modelCanary: "skipped",
      toolCanary: "pending",
      planId,
      planDigest: plan.planDigest,
      verifierDigest: credentialVerifierDigest(secret),
      deliveryMode: externalMcpDeliveryMode,
      credentialToolKey: "invoke",
      credentialBindingDigest: attachmentCredentialBindingDigest({ schema: "AttachmentCredentialBindingV1", attachmentId, agentId: externalMcpAgentId, generation: plan.nextGeneration, toolkitId: plan.toolkitId, toolKey: "invoke" }),
      managedEffectDigest: digest(JSON.stringify({ kind: "external_mcp_client", path: externalMcpScopedPath(plan.toolkitId), header: "Authorization", scheme: "Bearer" })),
    };
    try {
      if (live === undefined) insertStagedAttachment(database, row, at.toISOString());
      else supersedeAttachment(database, live, row, at.toISOString());
    } catch { return rejectedResult(planId, "generation_conflict"); }
    try { await credentials.put(attachmentCredentialLocator(row.attachmentId, row.generation), secret); }
    catch (error) {
      console.error(JSON.stringify({ event: "external_mcp_credential_store_failed", generation: row.generation }));
      // No pass reached the app, so nothing stays staged: a proven earlier generation is live again and a retry can plan.
      let reinstated: boolean | undefined;
      const caught = applyFailureOf(error);
      const failure = caught.kind === "write" ? { kind: "write", detail: externalMcpPassNotKept } as const : caught;
      try { reinstated = releaseStagedAttachment(database, row, { model: "skipped", tool: "fail" }, at.toISOString(), true, failure); }
      catch { console.error(JSON.stringify({ event: "external_mcp_release_deferred", generation: row.generation })); }
      finally {
        // A store can keep the pass and still report a failure, so the staged row's pass goes too.
        await forgetAttachmentSecrets(credentials, row);
      }
      // A row still staged has no pass now, so the next recovery pass releases it and settles the earlier generation's pass.
      if (live !== undefined && reinstated === false) await credentials.remove(attachmentCredentialLocator(live.attachmentId, live.generation)).catch(() => undefined);
      // A row the release could not end still reads as waiting, but it holds no pass, so the owner hears the failure.
      return (reinstated === undefined ? undefined : settledResult(planId, plan.planDigest)) ?? applyFailureResult(planId, externalMcpDisplayName, failure);
    }
    if (live !== undefined) {
      handshakeStages.delete(live.attachmentId);
      try { await credentials.remove(attachmentCredentialLocator(live.attachmentId, live.generation)); }
      catch { console.error(JSON.stringify({ event: "external_mcp_prior_credential_cleanup_deferred", generation: live.generation })); }
    }
    return externalPendingResult(row, secret);
  };

  return { observeHandshake, readCredential, isAttached, apply };
};
