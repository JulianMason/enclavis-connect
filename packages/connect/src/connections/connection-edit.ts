import type { DatabaseSync } from "node:sqlite";
import type { ConnectionResultV1, ResultRejectReasonV1 } from "../contracts/types.js";
import type { ArtifactStore } from "../internal/artifacts/local-owner.js";
import { readConnectionCredential } from "../internal/credentials/connection-secret.js";
import { credentialLocator, type CredentialStore } from "../internal/credentials/os-credential-store.js";
import { nextAuthorityRevision } from "../internal/persistence/authority-revision.js";
import { rebuildCanaryCandidateProjection } from "../internal/persistence/tool-connection-store.js";
import type { ProtocolRegistry } from "../internal/protocols/registry.js";
import type { UpstreamProbe } from "../internal/upstream/model-probe.js";
import type { PlannedChange } from "./connection-plan-builder.js";
import { authorityDigest, authorityRevision, connectionWrite, readAuthorityState } from "./connection-writes.js";

type Edit = Extract<PlannedChange, { readonly kind: "edit" }>;
export type EditParts = { readonly database: DatabaseSync; readonly credentials: CredentialStore; readonly probe: UpstreamProbe; readonly protocols: ProtocolRegistry; readonly artifacts?: ArtifactStore; readonly recheck: (connectionId: string) => Promise<unknown> };

/**
 * Changes a connection's address or API key and keeps the connection itself, so
 * its calls, tools and rules stay with it. The new details are asked first;
 * nothing is stored unless they answer.
 */
export const editConnectionInPlace = async ({ database, credentials, probe, protocols, artifacts, recheck }: EditParts, plan: { readonly planId: string; readonly planDigest: string }, change: Edit, at: Date): Promise<ConnectionResultV1> => {
  const refused = (reason: ResultRejectReasonV1, detail?: string): ConnectionResultV1 => ({ schema: "ConnectionResultV1", planId: plan.planId, status: "rejected", reason, ...(detail === undefined ? {} : { detail }) }) as ConnectionResultV1;
  const state = readAuthorityState(database);
  const model = state.models.find((row) => row.connectionId === change.connectionId);
  const row = model ?? state.toolSources.find((candidate) => candidate.connectionId === change.connectionId);
  if (row === undefined || row.generation !== change.generation || row.revision !== change.revision) return refused("generation_conflict");
  const locator = row.credentialKind === "api_key" ? credentialLocator(row.connectionId, "api_key", row.generation) : undefined;
  const kept = change.secret === undefined ? await readConnectionCredential(credentials, row).then((read) => read.secret, () => undefined) : undefined;
  const secret = change.secret ?? kept;
  if (locator !== undefined && secret === undefined) return refused("apply_failed");
  const write = connectionWrite(change.draft, { database, models: probe, protocols, artifacts, planId: plan.planId, planDigest: plan.planDigest, connectionId: row.connectionId, generation: row.generation, revision: row.revision, credentialKind: row.credentialKind, credentialLocator: row.credentialLocator, ...(model === undefined ? {} : { subscriptionProfile: model.subscriptionProfile, wireProfile: model.wireProfile }) });
  const verified = await write.verify(secret).catch(() => false as const);
  if (verified === "credential_rejected") return refused(verified);
  if (typeof verified === "object") return refused("source_refused", verified.refusal);
  if (verified !== true) return refused("verification_failed");
  const address = change.draft.kind === "add_model" ? change.draft.endpoint : change.draft.source;
  const before = model?.endpoint ?? ("source" in row ? row.source : undefined);
  const old = change.secret === undefined || locator === undefined ? undefined : await credentials.read(locator).catch(() => undefined);
  try { if (change.secret !== undefined && locator !== undefined) await credentials.put(locator, change.secret); } catch { return refused("apply_failed"); }
  if (address !== before) {
    database.exec("BEGIN IMMEDIATE");
    try {
      const table = model === undefined ? "tool_connections SET source" : "model_connections SET endpoint";
      const changed = Number(database.prepare(`UPDATE ${table} = ?, revision = ?, updated_at = ? WHERE connection_id = ? AND generation = ? AND revision = ?`).run(address, nextAuthorityRevision(database), at.toISOString(), row.connectionId, row.generation, row.revision).changes);
      if (changed !== 1) throw new Error("connectd could not change the connection in place");
      // The attach check tool is bound to the address it was read from, so it moves with it.
      if (model === undefined) rebuildCanaryCandidateProjection(database);
      database.exec("COMMIT");
    } catch {
      try { database.exec("ROLLBACK"); } catch { /* no transaction remains to roll back */ }
      // The key goes back as it was, so a refused change leaves the connection whole.
      if (old !== undefined && locator !== undefined) await credentials.put(locator, old).catch(() => undefined);
      return refused("apply_failed");
    }
  }
  // Its tools or models are read again from the new details, under the same connection.
  await recheck(row.connectionId).catch(() => undefined);
  const applied = readAuthorityState(database);
  return { schema: "ConnectionResultV1", status: "applied", planId: plan.planId, planDigest: plan.planDigest, currentGeneration: authorityRevision(applied), currentStateDigest: authorityDigest(applied) };
};
