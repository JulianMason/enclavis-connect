import type { DatabaseSync } from "node:sqlite";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import type { AgentAdapter, AgentInstallationV1 } from "../internal/agents/agent-adapter.js";
import type { CanaryWitness } from "../internal/agents/canary-witness.js";
import { liveAttachments, recordAttachedBinaryVersion, rewriteAttachedManaged, type AttachmentRow } from "../internal/persistence/attachment-store.js";
import { projectionChanged } from "../internal/persistence/projection-changes.js";
import { attachmentUsable } from "../internal/persistence/attachment-repair-store.js";
import { attachmentCredentialEffectDigest, packagedHelperCommand, readAttachmentCredential } from "../internal/agents/attachment-credentials.js";
import { requireReadableKeychain } from "../internal/credentials/keychain-state.js";
import { binaryIdentity, opensKeychain, sourceDigest, untilStopped } from "./agent-access-primitives.js";

interface AgentDiscoveryOwnerOptions {
  readonly database: DatabaseSync;
  readonly adapters: readonly AgentAdapter[];
  readonly witness: CanaryWitness;
  readonly modelOrigin: () => string;
  readonly credentials?: CredentialStore;
  /** Told once when an attached harness is found at a new version it still holds, with the version it had. */
  readonly versionMoved?: (attachmentId: string, from: string) => void;
  /** Runs a restore in the change queue while no change runs, else answers false, so a restore never races or waits on a change. */
  readonly whenIdle?: (work: () => Promise<boolean>) => Promise<boolean>;
}

/** After a restore that did not put the lines back, the next one waits this long, so a burst of requests tries once. */
const restoreRetryMs = 10_000;

export const createAgentDiscoveryOwner = ({ database, adapters, witness, modelOrigin, credentials, versionMoved, whenIdle }: AgentDiscoveryOwnerOptions) => {
const byId = new Map(adapters.map((adapter) => [adapter.agentId, adapter]));
const capabilities = (adapter: AgentAdapter): { readonly model: boolean; readonly tools: boolean } => adapter.capabilities ?? { model: true, tools: true };
type Discovery =
  | { readonly status: "pending"; readonly work: Promise<void> }
  | { readonly status: "ready"; readonly installation: AgentInstallationV1 | undefined; readonly binaryIdentity: string | undefined }
  | { readonly status: "failed" };
const discoveries = new Map<string, Discovery>();
const settledAnswers = new Map<string, string>();
// A settled answer the page has not seen (a harness found, gone, or able to read Skills) tells a waiting page.
// The same answer again does not, so a page whose read starts a probe is not woken by its own read.
const settle = (agentId: string, settled: Exclude<Discovery, { status: "pending" }>): void => {
  discoveries.set(agentId, settled);
  const answer = JSON.stringify(settled);
  if (settledAnswers.get(agentId) === answer) return;
  settledAnswers.set(agentId, answer);
  projectionChanged(database);
};

/** Start one probe per agent and retain its last settled answer for reads. */
const discover = (adapter: AgentAdapter): Promise<void> => {
  const current = discoveries.get(adapter.agentId);
  if (current?.status === "pending") return current.work;
  let finish: () => void = () => undefined;
  const work = new Promise<void>((resolve) => { finish = resolve; });
  discoveries.set(adapter.agentId, { status: "pending", work });
  void adapter.detect().then(
    (installation) => settle(adapter.agentId, { status: "ready", installation, binaryIdentity: installation === undefined ? undefined : binaryIdentity(installation.binaryPath) }),
    () => settle(adapter.agentId, { status: "failed" }),
  ).finally(finish);
  return work;
};

// Begin discovery with the daemon, rather than making its first status read
// the point at which arbitrary native binaries are launched.
const initialDiscovery = Promise.all(adapters.map(discover));
type CachedAttachmentCredential = { readonly attachmentId: string; readonly generation: number; readonly verifierDigest: string; readonly managedDigest: string; readonly secret: string };
const attachmentCredentials = new Map<string, CachedAttachmentCredential>();

const attestedAttachment = async (row: AttachmentRow): Promise<AgentAdapter | undefined> => {
  try {
    const adapter = byId.get(row.agentId);
    let discovery = adapter === undefined ? undefined : discoveries.get(row.agentId);
    // A request that comes while this daemon is still asking the harness its version waits for that answer rather than being refused.
    if (discovery?.status === "pending") { await discovery.work; discovery = discoveries.get(row.agentId); }
    // An agent that updated itself in place left a new binary at the path it
    // was found at. That binary is asked its version again rather than refused.
    const seen = discovery?.status === "ready" ? discovery.installation : undefined;
    const onDisk = seen === undefined ? undefined : binaryIdentity(seen.binaryPath);
    if (adapter !== undefined && discovery?.status === "ready" && onDisk !== undefined && onDisk !== discovery.binaryIdentity) { await discover(adapter); discovery = discoveries.get(row.agentId); }
    const installation = discovery?.status === "ready" ? discovery.installation : undefined;
    // A new version is the same attachment only while Connect still supports it.
    const sameVersion = installation?.binaryVersion === row.binaryVersion;
    if (adapter === undefined || installation === undefined || discovery?.status !== "ready" || discovery.binaryIdentity === undefined || discovery.binaryIdentity !== binaryIdentity(installation.binaryPath) || installation.configPath !== row.configPath || installation.binaryPath !== row.binaryPath || !(sameVersion || (installation.supported && row.lifecycleState === "attached"))) return undefined;
    // The stable helper link is resolved again at every delivery, so a link
    // moved since this daemon started no longer names its own sidecar.
    if (adapter.attachmentCredentialLeaf !== undefined && adapter.attachmentCredentialLeaf.command !== packagedHelperCommand()) return undefined;
    // Every address that would carry the pass must still be this daemon's, for
    // this generation. The owner's own settings beside Connect's lines are
    // theirs to change, and changing one does not move where the pass goes.
    if (!adapter.holdsConnect(await adapter.readSource(installation), modelOrigin(), row.generation)) return undefined;
    if (!sameVersion && recordAttachedBinaryVersion(database, row, installation.binaryVersion, new Date().toISOString())) {
      console.error(JSON.stringify({ event: "attachment_binary_updated", agentId: row.agentId, generation: row.generation, from: row.binaryVersion, to: installation.binaryVersion }));
      versionMoved?.(row.attachmentId, row.binaryVersion);
    }
    return adapter;
  } catch { return undefined; }
};

/** Reads an attached row's pass from the store into the cache. */
const remember = async (row: AttachmentRow, stage: "startup" | "request"): Promise<boolean> => {
  if (credentials === undefined || row.verifierDigest === undefined) return false;
  const secret = await readAttachmentCredential(credentials, row.attachmentId, row.generation, row.verifierDigest);
  if (secret === undefined) { console.error(JSON.stringify({ event: "attachment_credential_unavailable", agentId: row.agentId, generation: row.generation, stage })); return false; }
  attachmentCredentials.set(row.agentId, { attachmentId: row.attachmentId, generation: row.generation, verifierDigest: row.verifierDigest, managedDigest: row.managedDigest, secret });
  return true;
};

const cachedAttachmentCredential = async (agentId: string, generation: number): Promise<string | undefined> => {
  const row = liveAttachments(database).find((candidate) => candidate.agentId === agentId && candidate.generation === generation && (candidate.lifecycleState === "staging" || candidate.lifecycleState === "attached"));
  const cached = attachmentCredentials.get(agentId);
  // An unrecognised generation is never evidence that the current cache is
  // stale. A helper may ask for a just-revoked generation while its agent is
  // stopping, and that must not evict the current one.
  if (row === undefined) return undefined;
  try {
    const held = cached !== undefined && cached.attachmentId === row.attachmentId && cached.generation === row.generation && cached.verifierDigest === row.verifierDigest && cached.managedDigest === row.managedDigest;
    // A pass dropped while the file did not hold Connect, say mid save, comes
    // back from the store as soon as it does again, with no restart. So does a
    // pass stopped because a repair ended with a file nobody checked, once a
    // later repair settles.
    if ((row.lifecycleState === "attached" ? attachmentUsable(database, row) : held) && await attestedOrRestored(row) !== undefined && (held || await remember(row, "request"))) {
      const current = liveAttachments(database).find((candidate) => candidate.attachmentId === row.attachmentId && candidate.generation === row.generation && candidate.verifierDigest === row.verifierDigest && (candidate.lifecycleState === "staging" || candidate.lifecycleState === "attached"));
      const secret = attachmentCredentials.get(agentId)?.secret;
      if (secret !== undefined && ((current !== undefined && attachmentUsable(database, current)) || (current?.lifecycleState === "staging" && witness.isWatched(secret)))) return secret;
      // A staged helper can race its canary window opening or closing. It is
      // not a stale binding, so retain it for the watched request.
      if (current?.lifecycleState === "staging") return undefined;
    }
  }
  catch { /* stale source fails closed below */ }
  attachmentCredentials.delete(agentId);
  return undefined;
};

/**
 * Moves an attached agent's file from an earlier sidecar's helper path to the
 * stable one.
 *
 * Only the exact bytes this row recorded qualify, or bytes whose own lines the
 * adapter vouches for, so every route, tool and binding in them is still the
 * row's. The adapter changes the helper and nothing else; any other drift is
 * left for the owner to repair.
 *
 * The row moves to the new bytes before the file does, and only if it is still
 * the one read here. Writing the new bytes can clear a sign in the old ones
 * lean on, so the old bytes are never written back. Unless the new bytes land
 * and read back exactly, the row returns to the old digest: a file that still
 * holds the old bytes agrees with it again, and any other file needs Repair.
 */
const reconcileAttachment = async (row: AttachmentRow, stopping?: AbortSignal): Promise<boolean> => {
  const adapter = byId.get(row.agentId);
  const discovery = discoveries.get(row.agentId);
  const installation = discovery?.status === "ready" ? discovery.installation : undefined;
  const leaf = adapter?.attachmentCredentialLeaf;
  if (adapter?.migrateLegacyHelper === undefined || leaf === undefined || installation === undefined || installation.configPath !== row.configPath || installation.binaryPath !== row.binaryPath || (installation.binaryVersion !== row.binaryVersion && !installation.supported)) return false;
  const source = await adapter.readSource(installation);
  // Keys the owner changed beside Connect's own lines are theirs, so such a file moves too. Its row keeps what Connect
  // recorded, so detach still takes out only Connect's lines and the owner's edits stay.
  const asRecorded = sourceDigest(source) === row.managedDigest;
  if (!asRecorded && adapter.ownsManagedLines?.(source, modelOrigin(), row.generation) !== true) return false;
  const migrated = adapter.migrateLegacyHelper(source, row.generation);
  if (migrated === undefined || !adapter.holdsConnect(migrated, modelOrigin(), row.generation)) return false;
  // This pass runs on its own, so it must never make macOS ask for a keychain.
  // While the keychain cannot be used, row and file stay as they are and a later pass tries again.
  if (opensKeychain(adapter, installation, migrated, source)) { try { await untilStopped(requireReadableKeychain(), stopping); } catch { return false; } }
  // From here the row and the file change together, so a stop that came first leaves both as they are, and a later one waits for this row.
  if (stopping?.aborted === true) return false;
  const staged = { ...row, managedDigest: sourceDigest(migrated) };
  let recorded = false;
  try {
    if (!asRecorded || rewriteAttachedManaged(database, row, staged.managedDigest, attachmentCredentialEffectDigest(leaf, migrated), new Date().toISOString())) {
      await adapter.applyManagedFragment(installation, migrated, source);
      recorded = await adapter.readSource(installation) === migrated;
    }
  } catch { /* the row returns below */ }
  if (!recorded && asRecorded) {
    try { rewriteAttachedManaged(database, staged, row.managedDigest, row.managedEffectDigest, new Date().toISOString()); } catch { /* the row and the file disagree, so the agent needs Repair */ }
  }
  console.error(JSON.stringify({ event: recorded ? "attachment_reconciled" : "attachment_reconcile_conflict", agentId: row.agentId, generation: row.generation }));
  return recorded;
};

/**
 * Puts back an attached harness's own lines while Connect runs, the way start
 * does, when something changed them. Requests that come during one restore
 * share it. Activity says so when the lines are back.
 */
const restoring = new Map<string, Promise<boolean>>();
const lastFailedAt = new Map<string, number>();
const restoreLive = (row: AttachmentRow): Promise<boolean> => {
  const running = restoring.get(row.agentId);
  if (running !== undefined) return running;
  if (whenIdle === undefined || Date.now() - (lastFailedAt.get(row.agentId) ?? -Infinity) < restoreRetryMs) return Promise.resolve(false);
  const work = whenIdle(() => reconcileAttachment(row)).catch(() => false).then((restored) => {
    if (!restored) { lastFailedAt.set(row.agentId, Date.now()); return false; }
    lastFailedAt.delete(row.agentId);
    try {
      database.prepare("INSERT INTO trust_changes (scope, key, value_json, origin, note, at) VALUES (?, 'harness_restore', '\"restored\"', 'harness', ?, ?)").run(`harness:${row.agentId}`, `Connect put back its ${byId.get(row.agentId)?.displayName ?? row.agentId} settings after they were changed`, new Date().toISOString());
      projectionChanged(database);
    } catch { /* the lines are back either way */ }
    return true;
  }).finally(() => restoring.delete(row.agentId));
  restoring.set(row.agentId, work);
  return work;
};
/** An attached row whose own lines drifted is restored first and attested again, so its pass never goes out for a file that is not Connect's. */
const attestedOrRestored = async (row: AttachmentRow): Promise<AgentAdapter | undefined> =>
  await attestedAttachment(row) ?? (row.lifecycleState === "attached" && await restoreLive(row) ? await attestedAttachment(row) : undefined);

/** Fills the pass cache at start. A stop ends the checks and keychain reads, which only look. */
const rehydrateAttachmentCredentials = async (stopping?: AbortSignal): Promise<void> => {
  attachmentCredentials.clear();
  if (credentials === undefined) return;
  for (const listed of liveAttachments(database)) {
    if (stopping?.aborted === true) return;
    if (listed.lifecycleState !== "attached" || listed.verifierDigest === undefined) continue;
    try {
      if (await untilStopped(attestedAttachment(listed), stopping) === undefined && !await reconcileAttachment(listed, stopping).catch(() => false)) continue;
      const row = liveAttachments(database).find((candidate) => candidate.attachmentId === listed.attachmentId && candidate.lifecycleState === "attached");
      if (row === undefined || !attachmentUsable(database, row) || await untilStopped(attestedAttachment(row), stopping) === undefined) continue;
      await untilStopped(remember(row, "startup"), stopping);
    } catch { console.error(JSON.stringify({ event: "attachment_credential_unavailable", agentId: listed.agentId, generation: listed.generation, stage: "startup" })); }
  }
};

/**
 * The settled answer for one adapter, sharing the daemon's discovery work.
 *
 * Prepare must not launch a second version probe while startup discovery is
 * still running: a slow or temporarily unavailable executable used to be
 * reported as an unsupported version. One fresh retry is enough to recover a
 * transient probe failure without turning prepare into an unbounded loop.
 */
const installationFor = async (adapter: AgentAdapter, retryFailed = true): Promise<AgentInstallationV1 | { readonly reason: "conflict" }> => {
  const settled = async (): Promise<Discovery | undefined> => {
    await discover(adapter);
    const current = discoveries.get(adapter.agentId);
    if (current?.status === "pending") await current.work;
    return discoveries.get(adapter.agentId);
  };
  let current = await settled();
  // Acquisition can add a Connect-owned binary after startup discovery. A
  // cached "not found" answer must not hide that new installation from the
  // next explicit attach request.
  if (current?.status === "ready" && current.installation === undefined) {
    discoveries.delete(adapter.agentId);
    current = await settled();
  }
  if (retryFailed && current?.status === "failed") current = await settled();
  if (current?.status !== "ready" || current.installation === undefined || current.binaryIdentity === undefined) {
    console.error(JSON.stringify({ event: "agent_discovery_unavailable", agentId: adapter.agentId, status: current?.status ?? "missing" }));
    return { reason: "conflict" };
  }
  // An unknown version means the bounded probe did not produce a parseable
  // answer. Only a real, parsed version older than the adapter's floor is
  // an unsupported agent.
  if (!current.installation.supported && !/^\d+\.\d+\.\d+$/.test(current.installation.binaryVersion)) {
    console.error(JSON.stringify({ event: "agent_discovery_unusable_version", agentId: adapter.agentId, binaryVersion: current.installation.binaryVersion }));
    return { reason: "conflict" };
  }
  return current.installation;
};


  return { byId, capabilities, discoveries, discover, initialDiscovery, attachmentCredentials, attestedAttachment, cachedAttachmentCredential, rehydrateAttachmentCredentials, installationFor };
};
