import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AgentKeptSkillCopyV1, AgentQueryV1, AgentRepairNeedV1, AgentSkillProjectionV1, AgentSummaryV1 } from "../contracts/types.js";
import type { AgentAdapter } from "../internal/agents/agent-adapter.js";
import { readAttachmentCredential } from "../internal/agents/attachment-credentials.js";
import { shownPath } from "../internal/agents/adapters/owned-file.js";
import { enclavisChatAgentId, enclavisChatDisplayName } from "../internal/agents/enclavis-chat-caller.js";
import { externalMcpAgentId, externalMcpDisplayName } from "../internal/agents/external-mcp-client.js";
import { lastSignIn, signedInAppName } from "../internal/persistence/oauth-client-store.js";
import { nativeSkillsLeaves } from "../internal/agents/native-skills.js";
import { canonicalTargetPath } from "../internal/agents/package-projection.js";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import { currentAgentInstallation } from "../internal/persistence/agent-installation-store.js";
import { findLiveAttachment, lastAttachmentGeneration, liveAttachments } from "../internal/persistence/attachment-store.js";
import { attachmentRepairRequired, enclavisModelsState, findAttachmentRepair } from "../internal/persistence/attachment-repair-store.js";
import { listPackageInstallations, listPackageProjectionIntents, listPackageProjectionReceipts } from "../internal/persistence/package-store.js";
import { compareVersions } from "../internal/update/update-verify.js";
import { nativeProjectionHome } from "./agent-access-primitives.js";
import { findAgentAcquisition, findConnectManagedAgentAcquisition, findConnectManagedAgentAcquisitionRelease } from "./acquisition-registry.js";
import type { createAgentDiscoveryOwner } from "./agent-discovery-owner.js";
import { realRoot } from "./package-projection-owner.js";
import { ownToolsState } from "../internal/agents/harness-tool-gate.js";
import { versionCheckPlanId } from "./version-checks.js";
import { harnessFailing } from "./running-harness.js";

interface AgentSummaryProjectionV1 { readonly agents: readonly AgentSummaryV1[]; readonly degraded: boolean; readonly stale: boolean }
type AgentDiscoveryOwner = ReturnType<typeof createAgentDiscoveryOwner>;
interface AgentSummariesOptions extends Pick<AgentDiscoveryOwner, "discoveries" | "discover" | "attachmentCredentials" | "cachedAttachmentCredential" | "capabilities"> {
  readonly database: DatabaseSync;
  readonly adapters: readonly AgentAdapter[];
  readonly modelOrigin: () => string;
  readonly credentials?: CredentialStore;
}

export const createAgentSummaries = ({ database, adapters, modelOrigin, credentials, discoveries, discover, attachmentCredentials, cachedAttachmentCredential, capabilities }: AgentSummariesOptions) => {
  const summaries = async (query: AgentQueryV1): Promise<AgentSummaryProjectionV1> => {
    const live = new Map(liveAttachments(database).map((row) => [row.agentId, row]));
    const skillProjections = new Map<string, AgentSkillProjectionV1[]>();
    const keptSkillCopies = new Map<string, AgentKeptSkillCopyV1[]>();
    // Installed harnesses that read other harnesses' Skill folders, the same rule a plan uses.
    const readers = adapters.flatMap((adapter) => {
      const discovery = discoveries.get(adapter.agentId);
      const installation = discovery?.status === "ready" ? discovery.installation : undefined;
      const leaf = installation?.supported === true ? nativeSkillsLeaves.find((candidate) => candidate.agentId === adapter.agentId)?.leaf(installation, nativeProjectionHome(adapter.agentId, installation.configPath)) : undefined;
      return leaf === undefined || leaf.alsoReads.length === 0 ? [] : [{ agentId: adapter.agentId, displayName: adapter.displayName, roots: leaf.alsoReads.map(realRoot) }];
    });
    for (const installation of listPackageInstallations(database)) {
      if (installation.lifecycleState === "uninstalled") continue;
      const receipts = new Map(listPackageProjectionReceipts(database, installation.installationId).map((receipt) => [`${receipt.attachmentId}:${receipt.contributionId}:${receipt.canonicalTargetId}`, receipt]));
      for (const intent of listPackageProjectionIntents(database, installation.installationId)) {
        const receipt = receipts.get(`${intent.targetId}:${intent.contributionId}:${intent.canonicalTarget.canonicalTargetId}`);
        const root = realRoot(dirname(canonicalTargetPath(intent.canonicalTarget)));
        const alsoSeenBy = readers.filter((reader) => reader.roots.includes(root) && !intent.consumerAttachmentGenerations.some((consumer) => consumer.attachmentId === reader.agentId)).map(({ agentId, displayName }) => Object.freeze({ agentId, displayName }));
        for (const consumer of intent.consumerAttachmentGenerations) {
          const attachment = live.get(consumer.attachmentId);
          if (attachment?.lifecycleState !== "attached" || attachment.generation !== consumer.generation) {
            // A copy the owner edited stays in place when its harness is detached, and Connect still manages it until the owner lets go of it.
            if (intent.inspectionState === "conflict" && intent.desiredState === "present") {
              const kept = keptSkillCopies.get(consumer.attachmentId) ?? [];
              kept.push({ packageId: intent.packageId, packageRevision: intent.packageRevision, contributionId: intent.contributionId, folder: shownPath(canonicalTargetPath(intent.canonicalTarget)), reason: "edited" });
              keptSkillCopies.set(consumer.attachmentId, kept);
            }
            continue;
          }
          const managedCopyState: AgentSkillProjectionV1["managedCopyState"] = intent.inspectionState === "conflict"
            ? "edited"
            : receipt === undefined || receipt.status === "staged"
              ? "pending"
              : receipt.status === "applied" && intent.desiredState === "present"
                ? "present"
                : receipt.status === "removed" && intent.desiredState === "absent"
                  ? "withdrawn"
                  : receipt.status === "recovery_required"
                    ? "recovery_required"
                    : "failed";
          const projection: AgentSkillProjectionV1 = {
            packageId: intent.packageId,
            packageRevision: intent.packageRevision,
            contributionId: intent.contributionId,
            targetId: intent.targetId,
            attachmentGeneration: consumer.generation,
            targetEligibility: "certified",
            managedCopyState,
            desiredState: intent.desiredState,
            ...(receipt === undefined || receipt.status === "staged" ? {} : { outcome: receipt.status }),
            ...(intent.inspectionState === "conflict"
              ? { reason: "projection_conflict" as const }
              : managedCopyState === "recovery_required"
                ? { reason: "recovery_required" as const }
                : managedCopyState === "failed"
                  ? { reason: "projection_write_failed" as const }
                  : {}),
            ...((managedCopyState === "present" || managedCopyState === "edited") && alsoSeenBy.length > 0 ? { alsoSeenBy: Object.freeze(alsoSeenBy) } : {}),
            projectScope: { status: "unavailable", reason: "project_scope_not_projected", provenance: "herdr" },
          };
          const current = skillProjections.get(consumer.attachmentId) ?? [];
          current.push(projection);
          skillProjections.set(consumer.attachmentId, current);
        }
      }
    }
    const agents: AgentSummaryV1[] = [];
    let degraded = false;
    let stale = false;
    for (const adapter of adapters) {
      const acquired = currentAgentInstallation(database, adapter.agentId);
      let discovery = discoveries.get(adapter.agentId);
      // A successful acquisition can replace startup's settled "not found"
      // answer. Refresh that stale answer from the adapter so the public
      // snapshot converges on the acquired binary's exact version and support
      // range without treating the durable receipt itself as certification.
      if (acquired?.lifecycleState === "installed" && discovery?.status === "ready" && discovery.installation === undefined) {
        void discover(adapter);
        discovery = discoveries.get(adapter.agentId);
      }
      // A slow probe is deliberately not an outage. Its answer is not used to
      // approve an edit, and the next status read will render its settled
      // result. A failed probe is different: the owner needs that surfaced.
      if (discovery === undefined) { void discover(adapter); }
      // Discovery is advisory until the owner asks to attach. A slow `--version`
      // must not turn the whole daemon degraded merely because a newly added
      // agent takes longer to start than the existing adapters.
      const detecting = discovery === undefined || discovery.status === "pending";
      if (discovery?.status === "failed") degraded = true;
      const installation = discovery?.status === "ready" ? discovery.installation : undefined;
      // A version Connect cannot safely edit stays visible, because the owner
      // needs to know the agent is there. It is simply never attached.
      if (installation?.supported === false && query.includeUnsupported === false) continue;
      const row = live.get(adapter.agentId);
      let attached = row?.lifecycleState === "attached";
      let needsRepair = false;
      let repair: AgentRepairNeedV1 | undefined;
      // The same answer the helper would get now, so an owner's save that has
      // since settled reads as attached again rather than needing repair.
      if (attached && row !== undefined && adapter.attachmentCredentialLeaf !== undefined && await cachedAttachmentCredential(adapter.agentId, row.generation) === undefined) { attached = false; needsRepair = true; }
      // An attempt kept open because the agent already cleared the login it replaced is repaired; any other open attempt is detached.
      const leftOpen = row?.lifecycleState === "staging" && row.leftChangedAt !== undefined;
      if (leftOpen && adapter.restoreLeansOnClearedLogin?.(row.restoreBytes) === true) needsRepair = true;
      // A repair that ended with lines nothing checked, or that a stop left part way, is not an attachment to trust.
      if (attached && row !== undefined && attachmentRepairRequired(database, row.attachmentId, row.generation)) { attached = false; needsRepair = true; }
      // A new version that failed the check Connect made after the update says so, with what failed.
      const checked = row?.lifecycleState === "attached" && needsRepair ? findAttachmentRepair(database, versionCheckPlanId(row)) : undefined;
      if (checked?.state === "repair_required" && checked.result?.status === "rejected" && checked.result.detail !== undefined) repair = { reason: "version_check_failed", cause: checked.result.detail, fix: `Choose Repair. Connect sets ${adapter.displayName} up again and checks it.` };
      if (attached && installation !== undefined) {
        try {
          const source = await adapter.readSource(installation);
          if (!adapter.holdsConnect(source, modelOrigin(), row?.generation)) { attachmentCredentials.delete(adapter.agentId); attached = false; needsRepair = true; }
          else if ((repair = await adapter.heldToolLogin?.(installation, source)) !== undefined) { attached = false; needsRepair = true; }
        } catch { attached = false; needsRepair = true; }
      }
      // Settings that hold can still be off in the harness's own running copy. The pass is fine, so it stays attached.
      const failing = attached && !needsRepair && installation !== undefined ? await harnessFailing(adapter, installation) : undefined;
      if (failing !== undefined) { needsRepair = true; repair = { reason: "harness_failing", cause: failing, fix: adapter.stopBackgroundServer === undefined ? `Quit ${adapter.displayName} and open it again. If it still fails, choose Repair.` : `Choose Repair. Connect checks its settings and its key, then stops ${adapter.displayName}'s background service. The next ${adapter.displayName} window loads Connect again.` }; }
      const adapterCapabilities = capabilities(adapter);
      let summary: AgentSummaryV1 = {
        agentId: adapter.agentId,
        displayName: adapter.displayName,
        ...(row?.attachmentId === undefined ? {} : { attachmentId: row.attachmentId }),
        attachmentKind: "certified_agent",
        binaryVersion: installation?.binaryVersion,
        supported: installation?.supported,
        certified: installation?.supported === true,
        // An existing attachment remains actionable while a new process probe
        // is in flight. Never turn a known connected agent into a false
        // "missing" state during daemon startup.
        installed: installation !== undefined || row?.lifecycleState === "attached" || acquired?.lifecycleState === "installed",
        attached,
        modelCapable: adapterCapabilities.model,
        toolsCapable: adapterCapabilities.tools,
        generation: row?.generation ?? 0,
        lastGeneration: lastAttachmentGeneration(database, adapter.agentId),
      };
      if ((attached || needsRepair) && row?.toolkitId !== undefined) summary = { ...summary, toolkitId: row.toolkitId };
      if (needsRepair) summary = { ...summary, needsRepair: true, ...(repair === undefined ? {} : { repair }) };
      else if (leftOpen) summary = { ...summary, needsDetach: true };
      const targetAcquisition = findConnectManagedAgentAcquisition(adapter.agentId); const sourceAcquisition = acquired?.lifecycleState === "installed" && acquired.receipt !== undefined ? findConnectManagedAgentAcquisitionRelease(adapter.agentId, acquired.receipt) : undefined; const targetVersion = targetAcquisition === undefined ? undefined : targetAcquisition.distribution === "npm" ? targetAcquisition.packageVersion : targetAcquisition.archiveVersion; const sourceVersion = sourceAcquisition === undefined ? undefined : sourceAcquisition.distribution === "npm" ? sourceAcquisition.packageVersion : sourceAcquisition.archiveVersion; const availableAcquisition = findAgentAcquisition(adapter.agentId);
      // An update is claimed only on a reading: the pinned release is newer than the one Connect installed.
      // A vendor's own update page is a place to go, not a reading, so it never claims one.
      if (summary.installed && targetVersion !== undefined && sourceVersion !== undefined && compareVersions(targetVersion, sourceVersion) > 0) summary = { ...summary, updateAvailable: true, update: { management: "connect_managed", targetVersion } }; else if (summary.installed && availableAcquisition !== undefined && "acquisition" in availableAcquisition) summary = { ...summary, update: { management: "vendor_managed", journeyUrl: availableAcquisition.vendorJourneyUrl } };
      if (!summary.installed && availableAcquisition?.platform === process.platform && availableAcquisition.architecture === process.arch) {
        summary = "installer" in availableAcquisition
          ? { ...summary, acquisitionAvailable: true, acquisition: { kind: "connect_managed_install", officialUrl: availableAcquisition.officialUrl } }
          : { ...summary, acquisition: { kind: "vendor_managed_acquisition", officialUrl: availableAcquisition.officialUrl, journeyUrl: availableAcquisition.vendorJourneyUrl, journey: availableAcquisition.journey, detection: availableAcquisition.detection } };
      }
      if (detecting) summary = { ...summary, detecting: true };
      const enclavisModels = row === undefined ? undefined : enclavisModelsState(row);
      if (attached) summary = { ...summary, modelAttached: row?.modelCanary === "pass", toolsAttached: row?.toolCanary === "pass", attachmentMode: row?.modelCanary === "skipped" ? "mcp_only" : row?.toolCanary === "skipped" ? "model_only" : "model_and_tools", ...(enclavisModels === undefined ? {} : { enclavisModels }) };
      // A hook taken out also asks for repair, so the card says which part went.
      const ownTools = row?.lifecycleState === "attached" ? ownToolsState(adapter.agentId, row?.configPath) : undefined;
      if (ownTools !== undefined) summary = { ...summary, ownTools };
      const projectedSkills = skillProjections.get(adapter.agentId);
      if (projectedSkills !== undefined && projectedSkills.length > 0) summary = { ...summary, skillProjections: Object.freeze(projectedSkills) };
      const kept = keptSkillCopies.get(adapter.agentId);
      if (kept !== undefined) summary = { ...summary, keptSkillCopies: Object.freeze(kept) };
      const skillLeaf = installation === undefined ? undefined : nativeSkillsLeaves.find((candidate) => candidate.agentId === adapter.agentId)?.leaf(installation, nativeProjectionHome(adapter.agentId, installation.configPath));
      if (skillLeaf !== undefined) summary = { ...summary, skillRoot: shownPath(skillLeaf.discoveryRoot) };
      if (installation !== undefined) summary = { ...summary, readsSkills: skillLeaf !== undefined };
      agents.push(summary);
    }
    const external = findLiveAttachment(database, externalMcpAgentId);
    let externalAttached = external?.lifecycleState === "attached";
    let externalNeedsRepair = false;
    if (externalAttached) {
      const secret = credentials === undefined || external?.verifierDigest === undefined
        ? undefined
        : await readAttachmentCredential(credentials, external.attachmentId, external.generation, external.verifierDigest).catch(() => undefined);
      if (secret === undefined) { externalAttached = false; externalNeedsRepair = true; }
    }
    const externalSummary: AgentSummaryV1 = {
      agentId: externalMcpAgentId,
      displayName: externalMcpDisplayName,
      ...(external?.attachmentId === undefined ? {} : { attachmentId: external.attachmentId }),
      attachmentKind: "external_mcp_client",
      binaryVersion: "MCP Streamable HTTP",
      supported: true,
      certified: true,
      installed: true,
      attached: externalAttached,
      modelCapable: false,
      toolsCapable: true,
      generation: external?.generation ?? 0,
      lastGeneration: lastAttachmentGeneration(database, externalMcpAgentId),
      modelAttached: false,
      toolsAttached: externalAttached,
      attachmentMode: "mcp_only",
      readsSkills: false,
      ...(external?.toolkitId === undefined ? {} : { toolkitId: external.toolkitId }),
      ...(external?.lifecycleState === "staging" ? { configurationPending: true as const, needsRepair: true } : {}),
      ...(externalNeedsRepair ? { needsRepair: true } : {}),
    };
    agents.push(externalSummary);
    // Each MCP app that signed in by itself and that the person allowed is its own row, until it is detached.
    for (const row of live.values()) {
      const name = signedInAppName(database, row.agentId);
      if (name === undefined || row.lifecycleState !== "attached") continue;
      const at = lastSignIn(database, row.agentId);
      agents.push({ agentId: row.agentId, displayName: name, attachmentId: row.attachmentId, attachmentKind: "external_mcp_client", binaryVersion: "MCP sign in", supported: true, certified: true, installed: true, attached: true, modelCapable: false, toolsCapable: true, generation: row.generation, lastGeneration: row.generation, modelAttached: false, toolsAttached: true, attachmentMode: "mcp_only", readsSkills: false, toolkitId: row.toolkitId, signsIn: at === undefined ? {} : { at } });
    }
    // Enclavis chat is no harness on this Mac, but the person sets which tools it may use the same way, so it is a row while it can call.
    const chat = live.get(enclavisChatAgentId);
    if (chat?.lifecycleState === "attached") agents.push({ agentId: chat.agentId, displayName: enclavisChatDisplayName, attachmentId: chat.attachmentId, attachmentKind: "enclavis_chat", binaryVersion: "Enclavis", supported: true, certified: true, installed: true, attached: true, modelCapable: false, toolsCapable: true, generation: chat.generation, lastGeneration: chat.generation, modelAttached: false, toolsAttached: true, attachmentMode: "mcp_only", readsSkills: false, toolkitId: chat.toolkitId });
    return { agents, degraded, stale };
  };
  return summaries;
};
