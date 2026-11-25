import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { AgentAdapter, AgentInstallationV1 } from "../internal/agents/agent-adapter.js";
import type { GrantRegister } from "../internal/agents/grants.js";
import { attachmentCredentialLocator } from "../internal/agents/attachment-credentials.js";
import { isExternalMcpAttachment } from "../internal/agents/external-mcp-client.js";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import { detachedAttachments, findLiveAttachment, lastAttachmentGeneration, recordAttachmentLeftChanged, releaseStagedAttachment, stagedAttachments, type AttachmentRow } from "../internal/persistence/attachment-store.js";
import type { createAgentAcquisitionManager } from "./acquisition-installer.js";
import type { createAgentDiscoveryOwner } from "./agent-discovery-owner.js";
import { keepCopy, sourceDigest } from "./agent-access-primitives.js";
import { recoverRepairs } from "./running-harness.js";

interface AttachmentRecoveryOptions {
  readonly database: DatabaseSync;
  readonly adapters: readonly AgentAdapter[];
  readonly grants: GrantRegister;
  readonly now: () => Date;
  readonly modelOrigin: () => string;
  readonly acquisition: ReturnType<typeof createAgentAcquisitionManager>;
  readonly byId: ReadonlyMap<string, AgentAdapter>;
  readonly installationFor: ReturnType<typeof createAgentDiscoveryOwner>["installationFor"];
  readonly credentials?: CredentialStore;
}

export const createAttachmentRecovery = ({ database, adapters, grants, now, modelOrigin, acquisition, byId, installationFor, credentials }: AttachmentRecoveryOptions) => {
  /**
   * Puts an agent's file back exactly as Connect found it.
   *
   * An agent whose configuration lives in more than one place is written to in
   * more than one step, so a daemon that stopped part way through leaves a file
   * holding neither what Connect found nor what Connect meant to write. What
   * landed is still Connect's to take back, so the adapter is asked to take its
   * own fragment out of whatever is there now.
   *
   * The only bytes this writes are either the bytes Connect found or the
   * adapter's verified fragment-only removal. The latter is needed when the
   * agent has added harmless metadata after Connect wrote its fragment: the
   * owner change is preserved and the marked Connect block still comes out.
   * A file with no mark of Connect's remains untouched.
   *
   * A restored file comes back with the bytes it was verified to hold, so the
   * caller decides what follows without reading the file again.
   */
  const restore = async (adapter: AgentAdapter, installation: AgentInstallationV1, row: AttachmentRow): Promise<{ readonly source: string | undefined } | "changed"> => {
    // An agent that has cleared its earlier sign in cannot use those lines again,
    // even when somebody has put them back exactly, so nothing here writes or
    // accepts them and the attempt stays for repair.
    const leansOnClearedLogin = adapter.restoreLeansOnClearedLogin?.(row.restoreBytes) === true;
    const current = await adapter.readSource(installation);
    if (sourceDigest(current) === row.restoreDigest) return leansOnClearedLogin ? "changed" : { source: current };
    // A file with neither Connect's marks nor settings shaped like Connect's
    // holds nothing of this attempt. It is the owner's as it stands, so it
    // counts as put back and keeps its bytes. One whose marks are gone but
    // whose settings stay is still not Connect's to edit.
    if (sourceDigest(current) !== row.managedDigest && !adapter.holdsOwnFragment(current)) return adapter.holdsOwnBody(current) ? "changed" : { source: current };
    if (leansOnClearedLogin) return "changed";
    let bytesToRestore = row.restoreBytes;
    if (sourceDigest(current) !== row.managedDigest) {
      // Whether the owner had this file before Connect wrote in it is recorded
      // in the attachment, and nowhere else. The adapter cannot see the past,
      // so this tells it, exactly as a detach does.
      const removal = adapter.removeManagedFragment(installation, current, {
        fileExistedBefore: row.restoreDigest !== sourceDigest(undefined),
        restoreBytes: row.restoreBytes, generation: row.generation,
        sourceMatchesManaged: sourceDigest(current) === row.managedDigest,
      });
      if (removal === undefined) return "changed";
      // The adapter only returns this value after validating the exact
      // Connect-owned fragment. If unrelated owner bytes were added, keeping
      // them is safer than forcing the old whole-file pre-image and makes
      // recovery converge instead of leaving a stale managed mark.
      bytesToRestore = sourceDigest(removal.bytes) === row.restoreDigest ? row.restoreBytes : removal.bytes;
    }
    // The bytes just read are handed back to the adapter, so a file saved in
    // the moment between reading and writing is not overwritten. Only bytes go
    // back: a restore does not attach again, so nothing an attach does around
    // its write runs here.
    try {
      if (adapter.restoreManagedFragment !== undefined) await adapter.restoreManagedFragment(installation, bytesToRestore, current);
      else await adapter.applyManagedFragment(installation, bytesToRestore, current);
    } catch { /* the file read next decides the answer, not the error */ }
    // A file that does not read back as Connect meant was written in by
    // somebody else in the moment since. It is theirs now, and the record
    // stays open: a file Connect cannot return to the owner or its verified
    // fragment-only removal is not a file Connect decides about. A file that
    // does read back that way is restored, whatever the write reported.
    const after = await adapter.readSource(installation);
    return sourceDigest(after) === sourceDigest(bytesToRestore) ? { source: after } : "changed";
  };
  /**
   * Finishes what a stopped daemon left half done.
   *
   * A staged row means connectd died between writing an agent's file and
   * proving the agent could use it. Nothing here guesses that it worked. The
   * generation is revoked and the managed fragment is taken back out, whether
   * all of it landed or only part of it, so the owner is never shown a half
   * verified attachment, never left with an agent pointing at a daemon that
   * does not know it, and no second generation is issued behind their back.
   */
  const recoverStaged = async (): Promise<void> => {
    await acquisition.recover();
    await recoverRepairs(database, byId, now());
    for (const row of stagedAttachments(database)) {
      try {
        // A vendor journey has not touched configuration yet. It is a durable
        // continuation, not a broken managed fragment to roll back.
        if (row.binaryPath.startsWith("vendor-acquisition:")) continue;
        // A configurable MCP client intentionally remains staged until the
        // client itself authenticates and completes initialize + tools/list.
        // It has no native file to roll back on daemon restart. It waits only
        // while its pass is stored: older builds left the row staged when the
        // store refused the pass, and no client can ever finish that, so it is
        // released like a failed attach and a proven earlier generation returns.
        if (isExternalMcpAttachment(row)) {
          if (credentials !== undefined && !await credentials.present(attachmentCredentialLocator(row.attachmentId, row.generation))) {
            // An earlier generation that does not come back loses its pass, as a failed attach removes it.
            const earlier = releaseStagedAttachment(database, row, { model: "skipped", tool: "fail" }, now().toISOString(), true) ? undefined : detachedAttachments(database, row.agentId).find((candidate) => candidate.attachmentId === row.predecessorAttachmentId);
            if (earlier !== undefined) await credentials.remove(attachmentCredentialLocator(earlier.attachmentId, earlier.generation)).catch(() => undefined);
          }
          continue;
        }
        const adapter = byId.get(row.agentId);
        if (adapter === undefined) continue;
        // The file to put back is the one the row names, not the one an agent
        // reads today. An agent that moved its configuration since must not
        // have the old bytes written into its new home, and the old file must
        // not be left holding Connect's fragment.
        const staged: AgentInstallationV1 = {
          agentId: row.agentId,
          displayName: adapter.displayName,
          binaryPath: row.binaryPath,
          binaryVersion: row.binaryVersion,
          configPath: row.configPath,
          supported: true,
        };
        // Only a file actually put back ends the record. Anything else stays
        // staged, so the owner still sees the change and can detach it.
        // A restored file that still carries Connect's earlier lines is the
        // predecessor's, so that attachment is live again in the same write.
        const restored = await restore(adapter, staged, row);
        if (restored !== "changed") {
          releaseStagedAttachment(database, row, { model: row.modelCanary, tool: row.toolCanary }, now().toISOString(), adapter.holdsConnect(restored.source, modelOrigin()), undefined, sourceDigest(restored.source));
          grants.revokeFor(row.agentId);
        } else if (row.leftChangedAt === undefined) {
          // The file stays as it is and the record says so, so the attempt
          // answers and the owner is offered what fits: a repair or a detach.
          recordAttachmentLeftChanged(database, row.attachmentId, row.keptCopies ?? [], now().toISOString());
        }
      } catch { /* left staged, so the next call tries again */ }
    }
  };
  /**
   * Reconcile the one legacy case where an old daemon released a row after
   * writing its fragment. It is invoked only for the requested agent, so an
   * ordinary owner action never waits on unrelated CLIs.
   */
  const reconcileDetached = async (agentId?: string): Promise<void> => {
    // A failed pre-recovery implementation could release its row after the
    // file write, leaving a valid marked fragment with only detached history.
    // Reconcile that narrow case once: a current, version-certified install;
    // the same path recorded by the row; and both adapter ownership checks.
    // Detached rows are otherwise historical and must never be replayed.
    for (const adapter of adapters) {
      if (agentId !== undefined && adapter.agentId !== agentId) continue;
      if (findLiveAttachment(database, adapter.agentId) !== undefined) continue;
      try {
        const discovered = await installationFor(adapter, false);
        if ("reason" in discovered) continue;
        const row = detachedAttachments(database, adapter.agentId).find((candidate) => candidate.binaryPath === discovered.binaryPath && candidate.binaryVersion === discovered.binaryVersion && candidate.configPath === discovered.configPath);
        if (row === undefined) continue;
        const source = await adapter.readSource(discovered);
        if (!adapter.holdsOwnFragment(source) || !adapter.holdsConnect(source, modelOrigin())) continue;
        const removal = adapter.removeManagedFragment(discovered, source, {
          fileExistedBefore: row.restoreDigest !== sourceDigest(undefined),
          restoreBytes: row.restoreBytes, generation: row.generation,
          sourceMatchesManaged: sourceDigest(source) === row.managedDigest,
          modelOrigin: modelOrigin(),
        });
        if (removal === undefined) continue;
        await adapter.applyManagedFragment(discovered, removal.bytes, source);
        const after = await adapter.readSource(discovered);
        if (sourceDigest(after) !== sourceDigest(removal.bytes)) continue;
      } catch { /* leave the marked file and history for an explicit repair */ }
    }
  };
  /**
   * Takes Connect's lines out of a harness this store has no record of.
   *
   * After a reset a harness file still sends its harness to this Connect, which
   * no longer knows it, so the harness fails each time it starts. Lines that
   * point at this Connect, for a harness never attached here, are Connect's
   * own to take back. A copy of each file is kept beside it first.
   */
  const clearUnrecorded = async (): Promise<void> => {
    const stamp = now().toISOString().replaceAll(/[:.]/g, "-");
    for (const adapter of adapters) {
      if (lastAttachmentGeneration(database, adapter.agentId) !== 0) continue;
      try {
        const found = await installationFor(adapter, false);
        if ("reason" in found || !found.supported) continue;
        const source = await adapter.readSource(found);
        if (!adapter.holdsOwnFragment(source) || !adapter.holdsConnect(source, modelOrigin())) continue;
        // A harness that takes out only what a record proves, such as Claude Code,
        // gives back nothing here; its leftovers, when each is exactly Connect's, are taken instead.
        const leftovers = adapter.leftovers?.(found, source);
        const exact = leftovers !== undefined && leftovers.found.length > 0 && leftovers.found.every((piece) => piece.exact) ? leftovers : undefined;
        const removal = adapter.removeManagedFragment(found, source, { fileExistedBefore: true, sourceMatchesManaged: false, modelOrigin: modelOrigin() }) ?? exact;
        if (removal === undefined) continue;
        const files = new Set([found.configPath, ...leftovers?.found.map((piece) => piece.file) ?? []]);
        for (const file of files) if (existsSync(file)) keepCopy(file, `${file}.before-connect-${stamp}`);
        await adapter.applyManagedFragment(found, removal.bytes, source);
      } catch { /* the file stays as it is, and an attach still clears it */ }
    }
  };
  return { restore, recoverStaged, reconcileDetached, clearUnrecorded };
};
