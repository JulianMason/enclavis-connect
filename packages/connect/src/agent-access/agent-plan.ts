import type { DatabaseSync } from "node:sqlite";
import type { AgentCommandV1, PlanRejectReasonV1 } from "../contracts/types.js";
import { defaultToolkitId } from "../contracts/types.js";
import type { AgentAdapter, AgentInstallationV1, ConnectLeftoversV1 } from "../internal/agents/agent-adapter.js";
import { shownPath } from "../internal/agents/adapters/owned-file.js";
import { externalMcpAgentId, externalMcpDisplayName, externalMcpMarker, isExternalMcpAttachment, signedInAppClientId } from "../internal/agents/external-mcp-client.js";
import { controlSocketPath } from "../internal/control/control-client.js";
import { readAttachmentCredential } from "../internal/agents/attachment-credentials.js";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import { attachmentRepairRequired } from "../internal/persistence/attachment-repair-store.js";
import { findLiveAttachment, lastAttachmentGeneration, nextAttachmentGeneration } from "../internal/persistence/attachment-store.js";
import type { Toolkits } from "../toolkits/index.js";
import type { createAgentDiscoveryOwner } from "./agent-discovery-owner.js";
import type { createAgentSurfaceResolver } from "./agent-surface-resolver.js";
import { binaryIdentity, longestRestorableSource, sourceDigest, type PreparedPlan } from "./agent-access-primitives.js";
import { planSignedInApp } from "./signed-in-app-access.js";
import { harnessFailing } from "./running-harness.js";

type AgentDiscoveryOwner = ReturnType<typeof createAgentDiscoveryOwner>;

const linesOf = (piece: ConnectLeftoversV1["found"][number]): string => piece.from === piece.to ? `line ${piece.from}` : `lines ${piece.from} to ${piece.to}`;
/**
 * Lines an older Connect left, taken out as part of this attach when every one
 * is exactly Connect's. One piece Connect cannot tell from the owner's own
 * keeps the whole file as it is, and the owner is told where to look.
 */
const clearedLeftovers = (leftovers: ConnectLeftoversV1, configPath: string): { readonly reason: "leftover_connect_lines"; readonly detail: string } | { readonly bytes: string | undefined; readonly backups: PreparedPlan["backups"]; readonly changes: readonly string[] } => {
  const blocking = leftovers.found.filter((piece) => !piece.exact);
  if (leftovers.found.length === 0) return { reason: "leftover_connect_lines", detail: `Connect found a mark of its own in ${shownPath(configPath)} but none of the lines it writes beside it.` };
  if (blocking.length > 0) return { reason: "leftover_connect_lines", detail: `Connect cannot tell these lines from your own: ${blocking.map((piece) => `${shownPath(piece.file)} ${linesOf(piece)}, ${piece.what}`).join("; ")}.` };
  const stamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
  const backups = [...new Set([configPath, ...leftovers.found.map((piece) => piece.file)])].map((from) => ({ from, to: `${from}.before-connect-${stamp}` }));
  return {
    bytes: leftovers.bytes,
    backups,
    changes: [
      ...leftovers.found.map((piece) => `Takes out ${piece.what}, left by an older Connect in ${shownPath(piece.file)}, ${linesOf(piece)}.`),
      ...(leftovers.model === undefined ? [] : [leftovers.model]),
      ...backups.map((backup) => `Keeps a copy of ${shownPath(backup.from)} as it was, at ${shownPath(backup.to)}.`),
    ],
  };
};
/**
 * The owner's file as it was before Connect wrote in it. No file at all is an
 * earlier state too. Nothing back means Connect kept no copy it can put back.
 */
const earlierCopy = (live: { readonly restoreBytes: string | undefined; readonly restoreDigest: string }): { readonly bytes: string | undefined } | undefined =>
  live.restoreBytes !== undefined || live.restoreDigest === sourceDigest(undefined) ? { bytes: live.restoreBytes } : undefined;
/** The program and arguments a harness runs for its pass at one generation. */
export const credentialLeafFor = (adapter: AgentAdapter, generation: number) => adapter.attachmentCredentialLeaf === undefined ? undefined : { ...adapter.attachmentCredentialLeaf, args: [...adapter.attachmentCredentialLeaf.args ?? [], "--generation", String(generation), "--socket", controlSocketPath()] };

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
  const planned = async (command: AgentCommandV1): Promise<PreparedPlan | { readonly reason: PlanRejectReasonV1; readonly detail?: string }> => {
    if (signedInAppClientId(command.agentId) !== undefined) return planSignedInApp(database, command);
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
    if (!installation.supported) {
      return installation.provedRange === undefined
        ? { reason: "unsupported_in_c0", detail: `Connect has no proved way to attach ${installation.displayName} yet, so it will not write its settings. Pick another harness in Connect.` }
        : { reason: "agent_version_unproved", detail: `Found ${installation.displayName} ${installation.binaryVersion}. Connect is proved with ${installation.provedRange}. Install a ${installation.displayName} version in that range, or check for a Connect update, then attach again.` };
    }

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
    if (source !== undefined && source.length > longestRestorableSource) return { reason: "agent_settings_too_large", detail: `${shownPath(installation.configPath)} and the files beside it hold ${source.length} characters. Connect edits up to ${longestRestorableSource}.` };
    const expectedSourceDigest = sourceDigest(source);
    // A stale managed fragment is repairable when it is still exactly the
    // fragment Connect wrote. Restore the recorded owner preimage, then compile
    // the current literal endpoint onto that baseline. Shape-only or arbitrary
    // loopback configuration is never rewritten.
    const repairingExactManagedSource = command.kind === "repair" && live !== undefined && expectedSourceDigest === live.managedDigest && selectedToolkitId === live.toolkitId;
    const kept = repairingExactManagedSource ? earlierCopy(live) : undefined;
    let repairBaseline: { readonly bytes: string | undefined } | undefined;
    if (repairingExactManagedSource) {
      if (kept === undefined) return { reason: "conflict" };
      if (!adapter.holdsConnect(source, modelOrigin())) repairBaseline = kept;
    }
    // A row kept for repair has no earlier copy that can go back, so the
    // owner's file is the one there now with Connect's lines taken out.
    if (command.kind === "repair" && live !== undefined && adapter.restoreLeansOnClearedLogin?.(live.restoreBytes) === true) {
      const removal = adapter.removeManagedFragment(installation, source, { fileExistedBefore: true, restoreBytes: undefined, sourceMatchesManaged: false, generation: live.generation });
      if (removal === undefined) return { reason: "conflict", detail: `Look in ${shownPath(installation.configPath)}.` };
      repairBaseline = { bytes: removal.bytes };
    }
    const adapterCapabilities = capabilities(adapter);
    if (command.kind === "attach_model" && !adapterCapabilities.model) return { reason: "unsupported_in_c0", detail: `${adapter.displayName} cannot take its models from Connect. Attach it for tools instead.` };
    if (command.kind === "attach" && !adapterCapabilities.model && !adapterCapabilities.tools) return { reason: "unsupported_in_c0", detail: `${adapter.displayName} cannot take models or tools from Connect yet, so there is nothing to attach. Pick another harness in Connect.` };

    let baseline = repairBaseline === undefined ? source : repairBaseline.bytes;
    let restoreAfterApply: { readonly bytes: string | undefined } | undefined;
    let leftoverChanges: readonly string[] = [];
    let backups: PreparedPlan["backups"];
    if (repairBaseline !== undefined) restoreAfterApply = repairBaseline;
    if ((command.kind === "attach" || command.kind === "attach_model" || command.kind === "repair") && source !== undefined && adapter.holdsOwnFragment(source) && !adapter.holdsConnect(source, modelOrigin())) {
      // Lines an older Connect left, with no attachment on record, are not a
      // change in progress. They go when each is in Connect's shape, with a copy kept.
      const leftovers = live === undefined ? adapter.leftovers?.(installation, source) : undefined;
      if (leftovers !== undefined) {
        const cleared = clearedLeftovers(leftovers, installation.configPath);
        if ("reason" in cleared) return cleared;
        ({ bytes: baseline, changes: leftoverChanges, backups } = cleared);
      } else {
        const removal = adapter.removeManagedFragment(installation, source, { fileExistedBefore: true, restoreBytes: undefined, sourceMatchesManaged: false, generation: live?.generation });
        if (removal === undefined) return { reason: live === undefined ? "leftover_connect_lines" : "conflict", detail: `Look in ${shownPath(installation.configPath)}.` };
        baseline = removal.bytes;
      }
      restoreAfterApply = { bytes: baseline };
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
      // A row kept for repair has an earlier copy that leans on a cleared sign in, so only Connect's lines come out.
      const removal = live !== undefined && adapter.restoreLeansOnClearedLogin?.(live.restoreBytes) === true
        ? adapter.removeManagedFragment(installation, source, { fileExistedBefore: true, restoreBytes: undefined, sourceMatchesManaged: false, generation: live.generation })
        : adapter.removeManagedFragment(installation, source, {
        fileExistedBefore: live?.restoreDigest !== sourceDigest(undefined),
        restoreBytes: live?.restoreBytes, generation: live?.generation,
        // A repair can be an ownership-only transition: the owner changed an
        // unrelated field while Connect's fragment already has the exact
        // desired bytes. In that case the repair's managed and restore
        // digests are equal. Treating it as a whole-file exact restore would
        // keep Connect's fragment forever; remove only that fragment instead.
        // So does a copy an earlier build kept with Connect's lines in it.
        sourceMatchesManaged: sourceDigest(source) === live?.managedDigest && live?.restoreDigest !== live?.managedDigest && !adapter.holdsOwnFragment(live?.restoreBytes),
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
    const asked = await surfaceNow(command.kind !== "attach_model", capabilities(adapter).model);
    // A harness that keeps its own model attaches for Connect's tools alone while Connect has no model to give.
    const surface = asked === "model_not_configured" && command.kind !== "attach_model" && adapter.capabilities?.toolsWithoutModel === true ? await surfaceNow(true, false) : asked;
    if (surface === "model_selection_required" || surface === "model_not_configured" || surface === "tools_not_configured") return { reason: surface };
    if (surface === undefined) return { reason: "conflict" };
    // Enclavis grants a model to a harness's own pass, so one without a pass has no model to use.
    if (surface.hostedModel === true && (adapter.attachmentCredentialLeaf === undefined || credentials === undefined)) return { reason: "model_not_configured" };
    // A harness runs Connect's own installed program to fetch its pass. A
    // Connect started from anywhere else has no such program to name.
    if (adapter.attachmentCredentialLeaf?.command === "") return { reason: "unsupported_in_c0", detail: "This Connect is not running from its installed place, so a harness has no Connect program to run for its pass. Start Connect from the Connect app." };
    // A repair whose pass still opens, for the same toolkit, model and tool,
    // keeps that pass and its generation. A harness already running holds the
    // helper's arguments it read at start, and they then stay true. A harness
    // that needs repair gets a new generation, so only full checks clear it.
    // So does a harness put back after a later generation failed: that number is spent.
    // So does a harness now found at another path: Connect hands a pass only to the program its row names.
    const moved = live !== undefined && installation.binaryPath !== live.binaryPath;
    const keepsPass = command.kind === "repair" && command.newPass !== true && !moved && live?.lifecycleState === "attached" && adapter.attachmentCredentialLeaf !== undefined && credentials !== undefined && live.verifierDigest !== undefined
      && lastAttachmentGeneration(database, command.agentId) === live.generation
      && !attachmentRepairRequired(database, live.attachmentId, live.generation)
      && selectedToolkitId === live.toolkitId && surface.modelKey === live.credentialModelKey && surface.toolKey === live.credentialToolKey
      && await readAttachmentCredential(credentials, live.attachmentId, live.generation, live.verifierDigest) !== undefined;
    const generation = keepsPass ? live!.generation : shared.nextGeneration;
    const credentialLeaf = credentialLeafFor(adapter, generation);
    const plannedSurface = { ...surface, credentialLeaf };
    let fragment = adapter.compileManagedFragment(installation, baseline, plannedSurface, live?.generation);
    if (fragment === undefined) {
      if (adapter.holdsOwnFragment(baseline)) return { reason: live === undefined ? "leftover_connect_lines" : "conflict", detail: `Look in ${shownPath(installation.configPath)}.` };
      const clash = adapter.settingsClash?.(installation, baseline, live?.generation);
      return { reason: "agent_settings_conflict", detail: clash === undefined
        ? `Connect cannot safely write ${shownPath(installation.configPath)} as it stands. It holds a setting of yours that Connect would have to replace, or text Connect cannot read whole.`
        : clash.key === undefined
          ? `Connect cannot read ${shownPath(clash.file)} whole, so it will not write over it. It may hold a comment or a trailing comma. Take that out, then attach again.`
          : `Your setting ${clash.key} in ${shownPath(clash.file)} is one Connect would have to replace. Take it out of that file, then attach again.` };
    }
    if (kept !== undefined && repairBaseline === undefined) {
      // A restart deliberately leaves an accepted attachment alone. An owner
      // can explicitly repair it when the current deterministic projection no
      // longer matches the exact bytes Connect recorded as its own.
      const current = adapter.compileManagedFragment(installation, kept.bytes, { ...surface, credentialLeaf: credentialLeafFor(adapter, live!.generation) }, live!.generation);
      // Lines that already match still need writing again when the agent keeps a sign in that Repair must clear,
      // when an earlier repair ended with lines nothing checked, when the harness's running copy turned Connect off,
      // or when the harness now runs from another path.
      if (current === undefined || (command.kind !== "repair" || command.newPass !== true) && !moved && (sourceDigest(current.bytes) === expectedSourceDigest && !attachmentRepairRequired(database, live!.attachmentId, live!.generation) && await adapter.heldToolLogin?.(installation, source) === undefined && (command.kind !== "repair" || await harnessFailing(adapter, installation) === undefined))) return { reason: "conflict" };
      repairBaseline = kept;
      restoreAfterApply = kept;
      fragment = adapter.compileManagedFragment(installation, kept.bytes, plannedSurface, live!.generation);
      if (fragment === undefined) return { reason: "unsupported_in_c0", detail: `Connect cannot rebuild its lines in ${shownPath(installation.configPath)} from the copy of your file it kept. Detach ${installation.displayName}, then attach it again.` };
    }
    // A repair owes back the owner's file with Connect's lines taken out, never Connect's own lines: a detach puts that
    // copy back as it is. That holds for the file there now and for a copy an earlier build kept with Connect's lines in it.
    const owed = restoreAfterApply === undefined ? source : restoreAfterApply.bytes;
    if (command.kind === "repair" && adapter.holdsOwnFragment(owed)) {
      const removal = adapter.removeManagedFragment(installation, owed, { fileExistedBefore: live === undefined || live.restoreDigest !== sourceDigest(undefined), restoreBytes: undefined, sourceMatchesManaged: false, generation: live?.generation });
      const clean = removal === undefined ? (live === undefined ? undefined : earlierCopy(live)) : { bytes: removal.bytes };
      if (clean === undefined || adapter.holdsOwnFragment(clean.bytes)) return { reason: "conflict", detail: `Look in ${shownPath(installation.configPath)}.` };
      restoreAfterApply = clean;
    }
    const clearsLogin = await adapter.clearsEarlierLogin?.(fragment.bytes);
    const newPass = command.kind === "repair" && command.newPass === true;
    // A new pass changes the pass and nothing the owner set, so it lists only that, and anything old it must clear.
    const changes = newPass ? [`Makes a new pass for ${installation.displayName}. The old pass stops working at once.`, `Restart any open copy of ${installation.displayName} so it uses the new pass.`, ...leftoverChanges, ...(clearsLogin !== undefined && await adapter.heldToolLogin?.(installation, source) !== undefined ? [clearsLogin] : [])] : undefined;
    const completedPlan = { ...shared, nextGeneration: generation, ...(backups === undefined ? {} : { backups }), bytes: fragment.bytes, changes: changes ?? [...leftoverChanges, ...(toolkitLabel === undefined || plannedSurface.toolUrl === undefined ? [] : [selectedToolkitId === defaultToolkitId ? "Uses the tools you connected to Connect." : `Uses only the tools in ${toolkitLabel}.`]), ...fragment.redactedChanges, ...(clearsLogin === undefined ? [] : [clearsLogin]), ...(keepsPass ? [`Keeps the pass ${installation.displayName} already has, so a ${installation.displayName} that is running keeps working.`] : []), ...(command.kind === "repair" && adapter.stopBackgroundServer !== undefined && await harnessFailing(adapter, installation) !== undefined ? [`Stops ${installation.displayName}'s background service, so the next ${installation.displayName} window loads Connect again.`] : [])], surface: plannedSurface };
    return restoreAfterApply === undefined ? completedPlan : { ...completedPlan, restoreAfterApply };
  };
  return planned;
};
