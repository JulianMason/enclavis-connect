import type { DatabaseSync } from "node:sqlite";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import type { AgentAdapter, AgentInstallationV1 } from "../internal/agents/agent-adapter.js";
import type { CanaryWitness } from "../internal/agents/canary-witness.js";
import { liveAttachments, rewriteAttachedManaged, type AttachmentRow } from "../internal/persistence/attachment-store.js";
import { projectionChanged } from "../internal/persistence/projection-changes.js";
import { attachmentCredentialEffectDigest, packagedHelperCommand, readAttachmentCredential } from "../internal/agents/attachment-credentials.js";
import { binaryIdentity, sourceDigest } from "./agent-access-primitives.js";

interface AgentDiscoveryOwnerOptions {
  readonly database: DatabaseSync;
  readonly adapters: readonly AgentAdapter[];
  readonly witness: CanaryWitness;
  readonly modelOrigin: () => string;
  readonly credentials?: CredentialStore;
}

export const createAgentDiscoveryOwner = ({ database, adapters, witness, modelOrigin, credentials }: AgentDiscoveryOwnerOptions) => {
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
    const discovery = adapter === undefined ? undefined : discoveries.get(row.agentId);
    const installation = discovery?.status === "ready" ? discovery.installation : undefined;
    if (adapter === undefined || installation === undefined || discovery?.status !== "ready" || discovery.binaryIdentity === undefined || discovery.binaryIdentity !== binaryIdentity(installation.binaryPath) || installation.configPath !== row.configPath || installation.binaryPath !== row.binaryPath || installation.binaryVersion !== row.binaryVersion) return undefined;
    // The stable helper link is resolved again at every delivery, so a link
    // moved since this daemon started no longer names its own sidecar.
    if (adapter.attachmentCredentialLeaf !== undefined && adapter.attachmentCredentialLeaf.command !== packagedHelperCommand()) return undefined;
    // Every address that would carry the pass must still be this daemon's, for
    // this generation. The owner's own settings beside Connect's lines are
    // theirs to change, and changing one does not move where the pass goes.
    return adapter.holdsConnect(await adapter.readSource(installation), modelOrigin(), row.generation) ? adapter : undefined;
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
    // back from the store as soon as it does again, with no restart.
    if ((held || row.lifecycleState === "attached") && await attestedAttachment(row) !== undefined && (held || await remember(row, "request"))) {
      const current = liveAttachments(database).find((candidate) => candidate.attachmentId === row.attachmentId && candidate.generation === row.generation && candidate.verifierDigest === row.verifierDigest && (candidate.lifecycleState === "staging" || candidate.lifecycleState === "attached"));
      const secret = attachmentCredentials.get(agentId)?.secret;
      if (secret !== undefined && (current?.lifecycleState === "attached" || current?.lifecycleState === "staging" && witness.isWatched(secret))) return secret;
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
 * Only the exact bytes this row recorded qualify, so every route, tool and
 * binding in them is still the row's. The adapter changes the helper path and
 * nothing else; any other drift is left for the owner to repair. What landed
 * must read back as exactly those bytes, and the row moves only if it is still
 * the one read here.
 */
const reconcileAttachment = async (row: AttachmentRow): Promise<boolean> => {
  const adapter = byId.get(row.agentId);
  const discovery = discoveries.get(row.agentId);
  const installation = discovery?.status === "ready" ? discovery.installation : undefined;
  const leaf = adapter?.attachmentCredentialLeaf;
  if (adapter?.migrateLegacyHelper === undefined || leaf === undefined || installation === undefined || installation.configPath !== row.configPath || installation.binaryPath !== row.binaryPath || installation.binaryVersion !== row.binaryVersion) return false;
  const source = await adapter.readSource(installation);
  if (sourceDigest(source) !== row.managedDigest) return false;
  const migrated = adapter.migrateLegacyHelper(source, row.generation);
  if (migrated === undefined || !adapter.holdsConnect(migrated, modelOrigin(), row.generation)) return false;
  await adapter.applyManagedFragment(installation, migrated, source);
  // Claude Code leaves these bytes as written; any difference is not ours to record.
  let after: string | undefined;
  let recorded = false;
  try {
    after = await adapter.readSource(installation);
    recorded = after === migrated && rewriteAttachedManaged(database, row, sourceDigest(after), attachmentCredentialEffectDigest(leaf, after), new Date().toISOString());
  } catch { /* put back below */ }
  // A row that did not move gets the exact bytes it records back, so the file and the row still agree. A file somebody else changed is left alone.
  if (!recorded && (after === undefined || after === migrated)) {
    const putBack = adapter.restoreManagedFragment !== undefined ? adapter.restoreManagedFragment(installation, source, migrated) : adapter.applyManagedFragment(installation, source, migrated);
    await putBack.catch(() => undefined);
  }
  console.error(JSON.stringify({ event: recorded ? "attachment_reconciled" : "attachment_reconcile_conflict", agentId: row.agentId, generation: row.generation }));
  return recorded;
};

const rehydrateAttachmentCredentials = async (): Promise<void> => {
  attachmentCredentials.clear();
  if (credentials === undefined) return;
  for (const listed of liveAttachments(database)) {
    if (listed.lifecycleState !== "attached" || listed.verifierDigest === undefined) continue;
    try {
      if (await attestedAttachment(listed) === undefined && !await reconcileAttachment(listed).catch(() => false)) continue;
      const row = liveAttachments(database).find((candidate) => candidate.attachmentId === listed.attachmentId && candidate.lifecycleState === "attached");
      if (row === undefined || await attestedAttachment(row) === undefined) continue;
      await remember(row, "startup");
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
  // answer. Only a real, parsed version outside the adapter's proved range
  // is an unsupported agent.
  if (!current.installation.supported && !/^\d+\.\d+\.\d+$/.test(current.installation.binaryVersion)) {
    console.error(JSON.stringify({ event: "agent_discovery_unusable_version", agentId: adapter.agentId, binaryVersion: current.installation.binaryVersion }));
    return { reason: "conflict" };
  }
  return current.installation;
};


  return { byId, capabilities, discoveries, discover, initialDiscovery, attachmentCredentials, attestedAttachment, cachedAttachmentCredential, rehydrateAttachmentCredentials, installationFor };
};
