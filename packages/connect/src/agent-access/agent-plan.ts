import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AgentCommandV1, PlanRejectReasonV1 } from "../contracts/types.js";
import { defaultToolkitId } from "../contracts/types.js";
import type { AgentInstallationV1 } from "../internal/agents/agent-adapter.js";
import { externalMcpAgentId, externalMcpDisplayName, externalMcpMarker, isExternalMcpAttachment } from "../internal/agents/external-mcp-client.js";
import { controlSocketPath } from "../internal/control/control-client.js";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import { findLiveAttachment, nextAttachmentGeneration } from "../internal/persistence/attachment-store.js";
import type { Toolkits } from "../toolkits/index.js";
import type { createAgentDiscoveryOwner } from "./agent-discovery-owner.js";
import type { createAgentSurfaceResolver } from "./agent-surface-resolver.js";
import { binaryIdentity, longestRestorableSource, sourceDigest, type PreparedPlan } from "./agent-access-primitives.js";

type AgentDiscoveryOwner = ReturnType<typeof createAgentDiscoveryOwner>;
interface AgentPlannerOptions extends Pick<AgentDiscoveryOwner, "byId" | "installationFor" | "capabilities"> {
  readonly database: DatabaseSync;
  readonly modelOrigin: () => string;
  readonly credentials?: CredentialStore;
  readonly toolkits: Toolkits;
  readonly surfaceNow: ReturnType<typeof createAgentSurfaceResolver>;
}

export const createAgentPlanner = ({ database, modelOrigin, credentials, toolkits, byId, installationFor, capabilities, surfaceNow }: AgentPlannerOptions) => {
  /**
   * What the owner would be agreeing to, without writing anything.
   *
   * Every reason a change cannot happen is found here, so a ready plan is a
  * plan that can actually be applied.
  */
  const planned = async (command: AgentCommandV1): Promise<PreparedPlan | { readonly reason: PlanRejectReasonV1 }> => {
    if (command.agentId === externalMcpAgentId) {
      if (command.kind !== "attach" && command.kind !== "repair" && command.kind !== "detach") return { reason: "invalid_command" };
      if (credentials === undefined || modelOrigin().length === 0) return { reason: "conflict" };
      const live = findLiveAttachment(database, externalMcpAgentId);
      if (live !== undefined && !isExternalMcpAttachment(live)) return { reason: "conflict" };
      if (command.kind === "attach" && live !== undefined) return { reason: "conflict" };
      if (command.kind !== "attach" && live === undefined) return { reason: "conflict" };
      const selectedToolkitId = command.kind === "detach" ? live!.toolkitId : command.toolkitId ?? live?.toolkitId ?? defaultToolkitId;
      if (command.kind !== "detach") {
        const selected = await toolkits.snapshot({ toolkitId: selectedToolkitId });
        if (selected.toolkits.length !== 1 || selected.toolkits[0]?.toolkitId !== selectedToolkitId || selected.toolkits[0].lifecycleState !== "active") return { reason: "conflict" };
      }
      const nextGeneration = command.kind === "detach" ? live!.generation : nextAttachmentGeneration(database, externalMcpAgentId);
      const installation: AgentInstallationV1 = {
        agentId: externalMcpAgentId,
        displayName: externalMcpDisplayName,
        binaryPath: externalMcpMarker,
        binaryVersion: "MCP Streamable HTTP",
        configPath: externalMcpMarker,
        supported: true,
      };
      const action = command.kind === "detach" ? "Turn off the other app's key and take away its tools."
        : command.kind === "repair" ? "Make a new key for the other app. The old key stops working at once."
        : "Let another app use your tools. Connect shows its key once.";
      return {
        command,
        toolkitId: selectedToolkitId,
        installation,
        binaryIdentity: externalMcpMarker,
        expectedGeneration: live?.generation ?? 0,
        nextGeneration,
        expectedSourceDigest: sourceDigest(undefined),
        bytes: undefined,
        restoreBytes: undefined,
        changes: command.kind === "detach" ? [action] : [action, "It can use only the tools you allow.", "It is ready once the other app opens and asks for its tools."],
        surface: undefined,
      };
    }
    const adapter = byId.get(command.agentId);
    if (adapter === undefined) return { reason: "invalid_command" };
    const discovered = await installationFor(adapter);
    if ("reason" in discovered) return discovered;
    const installation = discovered;
    if (!installation.supported) return { reason: "unsupported_in_c0" };

    const live = findLiveAttachment(database, command.agentId);
    const resumingVendorAcquisition = live?.lifecycleState === "staging" && live.binaryPath.startsWith("vendor-acquisition:");
    const modelOnlyUpgrade = command.kind === "attach" && live?.toolCanary === "skipped";
    if ((command.kind === "attach" || command.kind === "attach_model") && live !== undefined && !modelOnlyUpgrade && !resumingVendorAcquisition) return { reason: "conflict" };
    if (command.kind !== "attach" && command.kind !== "attach_model" && live === undefined) return { reason: "conflict" };
    // Repair and detach belong to the exact owner profile recorded by the
    // live attachment. A changed launch environment can make discovery point
    // at another profile; never read or edit that profile under the old row.
    if (live !== undefined && !resumingVendorAcquisition && installation.configPath !== live.configPath) return { reason: "conflict" };

    const selectedToolkitId = (command.kind === "attach" || command.kind === "repair")
      ? command.toolkitId ?? live?.toolkitId ?? defaultToolkitId
      : live?.toolkitId ?? defaultToolkitId;
    let toolkitLabel: string | undefined;
    if (command.kind !== "detach") {
      const selected = await toolkits.snapshot({ toolkitId: selectedToolkitId });
      if (selected.toolkits.length !== 1 || selected.toolkits[0]?.toolkitId !== selectedToolkitId || selected.toolkits[0].lifecycleState !== "active") return { reason: "conflict" };
      toolkitLabel = selected.toolkits[0].label;
    }

    const source = await adapter.readSource(installation);
    // Connect will not edit a file it could not put back byte for byte.
    if (source !== undefined && source.length > longestRestorableSource) return { reason: "unsupported_in_c0" };
    const expectedSourceDigest = sourceDigest(source);
    // A stale managed fragment is repairable when it is still exactly the
    // fragment Connect wrote. Restore the recorded owner preimage, then compile
    // the current literal endpoint onto that baseline. Shape-only or arbitrary
    // loopback configuration is never rewritten.
    const repairingExactManagedSource = command.kind === "repair" && live !== undefined && expectedSourceDigest === live.managedDigest && selectedToolkitId === live.toolkitId;
    let repairBaseline: string | undefined;
    if (repairingExactManagedSource) {
      if (live.restoreBytes === undefined) return { reason: "conflict" };
      if (!adapter.holdsConnect(source, modelOrigin())) repairBaseline = live.restoreBytes;
    }
    const adapterCapabilities = capabilities(adapter);
    if (command.kind === "attach_model" && !adapterCapabilities.model) return { reason: "unsupported_in_c0" };
    if (command.kind === "attach" && !adapterCapabilities.model && !adapterCapabilities.tools) return { reason: "unsupported_in_c0" };

    let baseline = repairBaseline ?? source;
    let restoreAfterApply: string | undefined;
    if (repairBaseline !== undefined) restoreAfterApply = repairBaseline;
    if ((command.kind === "attach" || command.kind === "attach_model" || command.kind === "repair") && source !== undefined && adapter.holdsOwnFragment(source) && !adapter.holdsConnect(source, modelOrigin())) {
      const removal = adapter.removeManagedFragment(installation, source, { fileExistedBefore: true, restoreBytes: undefined, sourceMatchesManaged: false, generation: live?.generation });
      // Lines an older Connect left, with no attachment on record, are not a
      // change in progress. Say so, so the owner knows what to clear.
      if (removal === undefined) return { reason: live === undefined ? "leftover_connect_lines" : "conflict" };
      baseline = removal.bytes;
      restoreAfterApply = baseline;
    }
    const installationIdentity = binaryIdentity(installation.binaryPath);
    if (installationIdentity === undefined) return { reason: "conflict" };
    const sharedBase = { command, toolkitId: selectedToolkitId, installation, binaryIdentity: installationIdentity, expectedGeneration: live?.generation ?? 0, nextGeneration: command.kind === "detach" ? live?.generation ?? 0 : resumingVendorAcquisition ? live!.generation : nextAttachmentGeneration(database, command.agentId), expectedSourceDigest, restoreBytes: source };
    const shared = restoreAfterApply === undefined ? sharedBase : { ...sharedBase, restoreAfterApply };
    if (command.kind === "detach") {
      // A file with no mark of Connect's in it has nothing of Connect's to take
      // out, and neither has a file that is not there. Whatever became of the
      // lines Connect wrote, what is there now is the owner's work alone, so
      // detaching closes the record and leaves the file exactly as it stands.
      // Asking the adapter to take Connect out of a file it never wrote in can
      // hand back nothing at all, which would delete a file the owner made.
      if (!adapter.holdsOwnFragment(source)) {
        // A mark can be taken out by hand while the settings under it stay.
        // Connect still will not edit that file, because without its marks it
        // can no longer tell where its own lines end. What it must not do is
        // call the file clean when settings shaped like Connect's are still in
        // it. Whether they route the agent anywhere is the owner's to judge,
        // and the line below says so rather than guessing for them.
        const changes = adapter.holdsOwnBody(source)
          ? ["Leaves your file exactly as it is: Connect's marks are gone from it, so Connect cannot tell which lines are its own.", "Settings shaped like Connect's, pointed at an address on this machine, are still in your file. Connect cannot tell whether they reach this Connect, and will not edit them. Check the file yourself."]
          : ["Leaves your file exactly as it is: nothing of Connect's is in it."];
        return { ...shared, bytes: source, changes, surface: undefined };
      }
      // Whether the owner had this file before Connect wrote in it is recorded
      // in the attachment, and nowhere else. The adapter cannot see the past,
      // so the transition tells it.
      const removal = adapter.removeManagedFragment(installation, source, {
        fileExistedBefore: live?.sourceDigest !== sourceDigest(undefined),
        restoreBytes: live?.restoreBytes, generation: live?.generation,
        // A repair can be an ownership-only transition: the owner changed an
        // unrelated field while Connect's fragment already has the exact
        // desired bytes. In that case the repair's managed and restore
        // digests are equal. Treating it as a whole-file exact restore would
        // keep Connect's fragment forever; remove only that fragment instead.
        sourceMatchesManaged: sourceDigest(source) === live?.managedDigest && live?.restoreDigest !== live?.managedDigest,
      });
      if (removal === undefined) return { reason: "conflict" };
      return { ...shared, bytes: removal.bytes, changes: removal.redactedChanges, surface: undefined };
    }
    // A model-only attachment may have been normalized by the agent after its
    // canary (Pi, for example, adds harmless provider defaults).  The old raw
    // managed-digest check treated that agent-owned normalization as an
    // arbitrary edit and blocked the later tools upgrade.  Recompose the
    // complete surface Connect originally installed and accept the source only
    // when the adapter reproduces it byte-for-byte.  This keeps the guard
    // fail-closed while allowing only the adapter's own recognized shape.
    if (modelOnlyUpgrade) {
      // The existing model fragment must still be the live Connect route. Some
      // agents normalize that fragment after a successful model proof, so
      // recompiling an append-style adapter over it is not a valid equality
      // check. The adapter is the only component that recognises that route.
      if (!adapter.holdsConnect(source, modelOrigin())) return { reason: "conflict" };
    }
    // A model-first plan intentionally omits tools. It still runs a real model
    // canary; tool absence is recorded as `not_configured`, never as a pass.
    const surface = await surfaceNow(command.kind !== "attach_model", capabilities(adapter).model);
    if (surface === "model_selection_required" || surface === "model_not_configured" || surface === "tools_not_configured" || surface === "tools_not_eligible") return { reason: surface };
    if (surface === undefined) return { reason: "conflict" };
    const credentialLeafFor = (generation: number) => adapter.attachmentCredentialLeaf === undefined ? undefined : { ...adapter.attachmentCredentialLeaf, args: [...adapter.attachmentCredentialLeaf.args ?? [], "--generation", String(generation), "--socket", controlSocketPath()] };
    const credentialLeaf = credentialLeafFor(shared.nextGeneration);
    const mcpOAuth = adapter.agentId === "codex" && surface.toolUrl !== undefined
      ? { clientId: "com.enclavis.connect.codex", callbackUrl: `http://127.0.0.1:${49152 + (Number.parseInt(randomUUID().slice(0, 4), 16) % 16384)}/callback/${randomUUID().replaceAll("-", "")}` }
      : undefined;
    const plannedSurface = mcpOAuth === undefined
      ? { ...surface, credentialLeaf }
      : { ...surface, credentialLeaf, mcpOAuth };
    let fragment = adapter.compileManagedFragment(installation, baseline, plannedSurface, live?.generation);
    if (fragment === undefined) return { reason: !adapter.holdsOwnFragment(source) ? "unsupported_in_c0" : live === undefined ? "leftover_connect_lines" : "conflict" };
    if (repairingExactManagedSource && repairBaseline === undefined) {
      // A restart deliberately leaves an accepted attachment alone. An owner
      // can explicitly repair it when the current deterministic projection no
      // longer matches the exact bytes Connect recorded as its own.
      if (mcpOAuth !== undefined || live?.restoreBytes === undefined) return { reason: "conflict" };
      const current = adapter.compileManagedFragment(installation, live.restoreBytes, { ...surface, credentialLeaf: credentialLeafFor(live.generation) }, live.generation);
      if (current === undefined || sourceDigest(current.bytes) === expectedSourceDigest) return { reason: "conflict" };
      repairBaseline = live.restoreBytes;
      restoreAfterApply = repairBaseline;
      fragment = adapter.compileManagedFragment(installation, repairBaseline, plannedSurface, live.generation);
      if (fragment === undefined) return { reason: "unsupported_in_c0" };
    }
    const completedPlan = { ...shared, bytes: fragment.bytes, changes: [...(toolkitLabel === undefined || plannedSurface.toolUrl === undefined ? [] : [selectedToolkitId === defaultToolkitId ? "Uses the tools you connected to Connect." : `Uses only the tools in ${toolkitLabel}.`]), ...fragment.redactedChanges], surface: plannedSurface };
    return restoreAfterApply === undefined ? completedPlan : { ...completedPlan, restoreAfterApply };
  };
  return planned;
};
