import type { DatabaseSync } from "node:sqlite";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import type { AgentAdapter, AgentInstallationV1 } from "../internal/agents/agent-adapter.js";
import type { CanaryWitness } from "../internal/agents/canary-witness.js";
import { liveAttachments, rewriteAttachedManaged, type AttachmentRow } from "../internal/persistence/attachment-store.js";
import { attachmentCredentialEffectDigest, readAttachmentCredential } from "../internal/agents/attachment-credentials.js";
import { controlSocketPath } from "../internal/control/control-client.js";
import { binaryIdentity, sourceDigest } from "./agent-access-primitives.js";
import type { createAgentSurfaceResolver } from "./agent-surface-resolver.js";

interface AgentDiscoveryOwnerOptions {
  readonly database: DatabaseSync;
  readonly adapters: readonly AgentAdapter[];
  readonly witness: CanaryWitness;
  readonly modelOrigin: () => string;
  readonly credentials?: CredentialStore;
  readonly surface: ReturnType<typeof createAgentSurfaceResolver>;
}

export const createAgentDiscoveryOwner = ({ database, adapters, witness, modelOrigin, credentials, surface }: AgentDiscoveryOwnerOptions) => {
const byId = new Map(adapters.map((adapter) => [adapter.agentId, adapter]));
const capabilities = (adapter: AgentAdapter): { readonly model: boolean; readonly tools: boolean } => adapter.capabilities ?? { model: true, tools: true };
type Discovery =
  | { readonly status: "pending"; readonly work: Promise<void> }
  | { readonly status: "ready"; readonly installation: AgentInstallationV1 | undefined; readonly binaryIdentity: string | undefined }
  | { readonly status: "failed" };
const discoveries = new Map<string, Discovery>();

/** Start one probe per agent and retain its last settled answer for reads. */
const discover = (adapter: AgentAdapter): Promise<void> => {
  const current = discoveries.get(adapter.agentId);
  if (current?.status === "pending") return current.work;
  let finish: () => void = () => undefined;
  const work = new Promise<void>((resolve) => { finish = resolve; });
  discoveries.set(adapter.agentId, { status: "pending", work });
  void adapter.detect().then(
    (installation) => discoveries.set(adapter.agentId, { status: "ready", installation, binaryIdentity: installation === undefined ? undefined : binaryIdentity(installation.binaryPath) }),
    () => discoveries.set(adapter.agentId, { status: "failed" }),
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
    const source = await adapter.readSource(installation);
    return adapter.holdsConnect(source, modelOrigin()) && (sourceDigest(source) === row.managedDigest || adapter.holdsConnectAfterCanary?.(source, modelOrigin()) === true) ? adapter : undefined;
  } catch { return undefined; }
};

const cachedAttachmentCredential = async (agentId: string, generation: number): Promise<string | undefined> => {
  const row = liveAttachments(database).find((candidate) => candidate.agentId === agentId && candidate.generation === generation && (candidate.lifecycleState === "staging" || candidate.lifecycleState === "attached"));
  const cached = attachmentCredentials.get(agentId);
  // An unrecognised generation is never evidence that the current cache is
  // stale. A helper may ask for a just-revoked generation while its agent is
  // stopping, and that must not evict the current one.
  if (row === undefined) return undefined;
  try {
    if (cached !== undefined && cached.attachmentId === row.attachmentId && cached.generation === row.generation && cached.verifierDigest === row.verifierDigest && cached.managedDigest === row.managedDigest && await attestedAttachment(row) !== undefined) {
      const current = liveAttachments(database).find((candidate) => candidate.attachmentId === row.attachmentId && candidate.generation === row.generation && candidate.verifierDigest === row.verifierDigest && (candidate.lifecycleState === "staging" || candidate.lifecycleState === "attached"));
      if (current?.lifecycleState === "attached" || current?.lifecycleState === "staging" && witness.isWatched(cached.secret)) return cached.secret;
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
 * Brings an attached agent's file back to the route this daemon serves.
 *
 * A file written by an earlier version names that version's helper. While the
 * file still carries Connect's own fragment, the adapter compiles the same
 * generation over it, keeping the owner's other settings, and writes it through
 * its own write path. Anything else is left for the owner to repair.
 */
const reconcileAttachment = async (row: AttachmentRow): Promise<void> => {
  const adapter = byId.get(row.agentId);
  const discovery = discoveries.get(row.agentId);
  const installation = discovery?.status === "ready" ? discovery.installation : undefined;
  const leaf = adapter?.attachmentCredentialLeaf;
  if (adapter === undefined || leaf === undefined || installation === undefined || installation.configPath !== row.configPath || installation.binaryPath !== row.binaryPath || installation.binaryVersion !== row.binaryVersion) return;
  const source = await adapter.readSource(installation);
  if (!adapter.holdsOwnFragment(source) || adapter.holdsConnect(source, modelOrigin())) return;
  const current = await surface(row.toolCanary !== "skipped", row.modelCanary !== "skipped");
  if (current === undefined || current === "model_selection_required" || (row.credentialModelKey !== undefined && current.modelKey !== row.credentialModelKey)) return;
  const fragment = adapter.compileManagedFragment(installation, source, { ...current, credentialLeaf: { ...leaf, args: [...leaf.args ?? [], "--generation", String(row.generation), "--socket", controlSocketPath()] } });
  if (fragment === undefined || !adapter.holdsConnect(fragment.bytes, modelOrigin())) return;
  await adapter.applyManagedFragment(installation, fragment.bytes, source);
  rewriteAttachedManaged(database, row.attachmentId, sourceDigest(fragment.bytes), attachmentCredentialEffectDigest(leaf, fragment.bytes), new Date().toISOString());
  console.error(JSON.stringify({ event: "attachment_reconciled", agentId: row.agentId, generation: row.generation }));
};

const rehydrateAttachmentCredentials = async (): Promise<void> => {
  attachmentCredentials.clear();
  if (credentials === undefined) return;
  for (const listed of liveAttachments(database)) {
    if (listed.lifecycleState !== "attached" || listed.verifierDigest === undefined) continue;
    try {
      if (await attestedAttachment(listed) === undefined) await reconcileAttachment(listed).catch(() => undefined);
      const row = liveAttachments(database).find((candidate) => candidate.attachmentId === listed.attachmentId && candidate.lifecycleState === "attached");
      if (row?.verifierDigest === undefined || await attestedAttachment(row) === undefined) continue;
      const secret = await readAttachmentCredential(credentials, row.attachmentId, row.generation, row.verifierDigest);
      if (secret === undefined) { console.error(JSON.stringify({ event: "attachment_credential_unavailable", agentId: row.agentId, generation: row.generation, stage: "startup" })); continue; }
      attachmentCredentials.set(row.agentId, { attachmentId: row.attachmentId, generation: row.generation, verifierDigest: row.verifierDigest, managedDigest: row.managedDigest, secret });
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
