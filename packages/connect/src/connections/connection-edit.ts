import type { DatabaseSync } from "node:sqlite";
import type { ConnectionResultV1, ConnectionSnapshotV1, ResultRejectReasonV1 } from "../contracts/types.js";
import type { ArtifactStore } from "../internal/artifacts/local-owner.js";
import { readConnectionCredential } from "../internal/credentials/connection-secret.js";
import { isClientCredentialsAccountLabel, oauthDeliveryAudience } from "../internal/credentials/oauth-audience.js";
import type { OAuthOperations } from "../internal/credentials/oauth-operations.js";
import { credentialLocator, type CredentialStore } from "../internal/credentials/os-credential-store.js";
import { nextAuthorityRevision } from "../internal/persistence/authority-revision.js";
import { setModelConnectionProxy, setModelConnectionRules } from "../internal/persistence/model-connection-store.js";
import { projectionChanged } from "../internal/persistence/projection-changes.js";
import { listCatalogueToolsForConnection, rebuildCanaryCandidateProjection, setToolConnectionServer } from "../internal/persistence/tool-connection-store.js";
import { namedServers, serverCallRefusal } from "../internal/protocols/openapi.js";
import type { ProtocolRegistry } from "../internal/protocols/registry.js";
import type { UpstreamProbe } from "../internal/upstream/model-probe.js";
import type { PlannedChange } from "./connection-plan-builder.js";
import { authorityDigest, authorityRevision, connectionWrite, readAuthorityState } from "./connection-writes.js";
import { checkModelConnection } from "./model-catalogue-maintenance.js";
import { checkAlone } from "./tool-source-maintenance.js";

type Edit = Extract<PlannedChange, { readonly kind: "edit" }>;
export type EditParts = { readonly database: DatabaseSync; readonly credentials: CredentialStore; readonly oauth?: OAuthOperations; readonly probe: UpstreamProbe; readonly protocols: ProtocolRegistry; readonly artifacts?: ArtifactStore; readonly recheck: (connectionId: string) => Promise<unknown> };

/**
 * Changes a connection's address, API key, or client ID and secret and keeps the connection itself, so
 * its calls, tools and rules stay with it. The new details are asked first;
 * nothing is stored unless they answer.
 */
export const editConnectionInPlace = async ({ database, credentials, oauth, probe, protocols, artifacts, recheck }: EditParts, plan: { readonly planId: string; readonly planDigest: string }, change: Edit, at: Date): Promise<ConnectionResultV1> => {
  const refused = (reason: ResultRejectReasonV1, detail?: string): ConnectionResultV1 => ({ schema: "ConnectionResultV1", planId: plan.planId, status: "rejected", reason, ...(detail === undefined ? {} : { detail }) }) as ConnectionResultV1;
  const state = readAuthorityState(database);
  const model = state.models.find((row) => row.connectionId === change.connectionId);
  const row = model ?? state.toolSources.find((candidate) => candidate.connectionId === change.connectionId);
  if (row === undefined || row.generation !== change.generation || row.revision !== change.revision) return refused("generation_conflict");
  const machine = isClientCredentialsAccountLabel(row.accountLabel);
  const locator = row.credentialKind === "api_key" ? credentialLocator(row.connectionId, machine ? "oauth_grant" : "api_key", row.generation) : undefined;
  // A machine to machine sign in fetches a token with the new client ID and secret first; the old grant goes back if anything after refuses.
  const client = change.clientCredentials;
  const grant = client !== undefined && locator !== undefined ? await credentials.read(locator).catch(() => undefined) : undefined;
  const fetched = !machine || locator === undefined || oauth === undefined ? undefined : client === undefined ? await oauth.maintain({ connectionId: row.connectionId, grantLocator: locator })
    : await oauth.acquire({ connectionId: row.connectionId, grantLocator: locator, tokenEndpoint: client.tokenEndpoint, clientId: client.clientId, ...(client.clientSecret === undefined ? {} : { clientSecret: client.clientSecret }), scopes: client.scopes, ...(client.audience === undefined ? {} : { audience: client.audience }), clientAuthentication: client.clientAuthentication ?? "basic" });
  if (client !== undefined && fetched?.status !== "refreshed") return refused("credential_rejected", fetched?.status === "unavailable" ? fetched.detail : undefined);
  const restore = async (): Promise<void> => { if (grant !== undefined && locator !== undefined) await credentials.put(locator, grant).catch(() => undefined); };
  const kept = change.secret === undefined ? await readConnectionCredential(credentials, row).then((read) => read.secret, () => undefined) : undefined;
  const secret = change.secret ?? kept;
  if (locator !== undefined && secret === undefined) return refused("apply_failed");
  const write = connectionWrite(change.draft, { database, models: probe, protocols, artifacts, planId: plan.planId, planDigest: plan.planDigest, connectionId: row.connectionId, generation: row.generation, revision: row.revision, credentialKind: row.credentialKind, credentialLocator: row.credentialLocator, ...(model === undefined ? {} : { subscriptionProfile: model.subscriptionProfile, wireProfile: model.wireProfile, ...(model.outboundProxy === undefined ? {} : { outboundProxy: model.outboundProxy }) }) });
  const verified = await write.verify(secret).catch(() => false as const);
  const failed = verified === "credential_rejected" ? refused(verified) : typeof verified === "object" ? refused("source_refused", verified.refusal) : verified !== true ? refused("verification_failed") : undefined;
  if (failed !== undefined) { await restore(); return failed; }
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
      await restore();
      return refused("apply_failed");
    }
  }
  // Its tools or models are read again from the new details, under the same connection.
  await recheck(row.connectionId).catch(() => undefined);
  const applied = readAuthorityState(database);
  return { schema: "ConnectionResultV1", status: "applied", planId: plan.planId, planDigest: plan.planDigest, currentGeneration: authorityRevision(applied), currentStateDigest: authorityDigest(applied) };
};

/**
 * Sets which proxy one model connection uses. Its provider is asked through
 * that proxy first, with a renewal of its sign in where it has one; nothing is
 * saved unless it answers.
 */
export const changeConnectionProxy = async (parts: Parameters<typeof checkModelConnection>[0], plan: { readonly planId: string; readonly planDigest: string }, change: Extract<PlannedChange, { readonly kind: "proxy" }>, at: Date): Promise<ConnectionResultV1> => {
  const refused = (reason: ResultRejectReasonV1, detail?: string): ConnectionResultV1 => ({ schema: "ConnectionResultV1", planId: plan.planId, status: "rejected", reason, ...(detail === undefined ? {} : { detail }) });
  const { database } = parts;
  const current = () => readAuthorityState(database).models.find((row) => row.connectionId === change.connectionId && row.generation === change.generation);
  const row = current();
  if (row === undefined || row.revision !== change.revision) return refused("generation_conflict");
  const { outboundProxy: _, ...rest } = row;
  const candidate = change.proxy === undefined ? rest : { ...rest, outboundProxy: change.proxy };
  const outcome = await checkAlone(database, row.connectionId, () => checkModelConnection(parts, candidate, undefined, false)).catch(() => "no_answer" as const);
  const way = change.proxy === undefined ? "through the proxy set for all of Connect" : change.proxy === "direct" ? "directly" : `through ${change.proxy}`;
  if (outcome !== "answered") return refused(outcome === "credential_rejected" ? outcome : "verification_failed", `${row.label} did not answer ${way}${outcome === "credential_rejected" ? ": it refused the saved credential" : ""}. Nothing was changed.`);
  // A check that read a changed model list moved the revision on, so the write is bound to the row as it is now.
  const checked = current();
  if (checked === undefined) return refused("generation_conflict");
  database.exec("BEGIN IMMEDIATE");
  try {
    setModelConnectionProxy(database, { connectionId: checked.connectionId, generation: checked.generation, currentRevision: checked.revision, revision: nextAuthorityRevision(database), proxy: change.proxy }, at.toISOString());
    database.exec("COMMIT");
  } catch {
    try { database.exec("ROLLBACK"); } catch { /* no transaction remains to roll back */ }
    return refused("apply_failed");
  }
  projectionChanged(database);
  const applied = readAuthorityState(database);
  return { schema: "ConnectionResultV1", status: "applied", planId: plan.planId, planDigest: plan.planDigest, currentGeneration: authorityRevision(applied), currentStateDigest: authorityDigest(applied) };
};

/** Sets or clears one model connection's rules. They change no address or key, so the provider is not asked first. */
export const changeConnectionRules = (database: DatabaseSync, plan: { readonly planId: string; readonly planDigest: string }, change: Extract<PlannedChange, { readonly kind: "rules" }>, at: Date): ConnectionResultV1 => {
  const row = readAuthorityState(database).models.find((model) => model.connectionId === change.connectionId && model.generation === change.generation);
  if (row === undefined || row.revision !== change.revision) return { schema: "ConnectionResultV1", planId: plan.planId, status: "rejected", reason: "generation_conflict" };
  database.exec("BEGIN IMMEDIATE");
  try {
    setModelConnectionRules(database, { connectionId: row.connectionId, generation: row.generation, currentRevision: row.revision, revision: nextAuthorityRevision(database), rules: change.rules }, at.toISOString());
    database.exec("COMMIT");
  } catch {
    try { database.exec("ROLLBACK"); } catch { /* no transaction remains to roll back */ }
    return { schema: "ConnectionResultV1", planId: plan.planId, status: "rejected", reason: "apply_failed" };
  }
  projectionChanged(database);
  const applied = readAuthorityState(database);
  return { schema: "ConnectionResultV1", status: "applied", planId: plan.planId, planDigest: plan.planDigest, currentGeneration: authorityRevision(applied), currentStateDigest: authorityDigest(applied) };
};

/**
 * Sets which server one OpenAPI source calls. It must be one its description
 * names, and a key goes only to the host it is bound to, so a server elsewhere
 * is refused and nothing changes.
 */
export const changeConnectionServer = async (database: DatabaseSync, plan: { readonly planId: string; readonly planDigest: string }, change: Extract<PlannedChange, { readonly kind: "server" }>, at: Date): Promise<ConnectionResultV1> => {
  const refused = (reason: ResultRejectReasonV1, detail?: string): ConnectionResultV1 => ({ schema: "ConnectionResultV1", planId: plan.planId, status: "rejected", reason, ...(detail === undefined ? {} : { detail }) });
  const row = readAuthorityState(database).toolSources.find((candidate) => candidate.connectionId === change.connectionId && candidate.generation === change.generation);
  if (row === undefined || row.revision !== change.revision) return refused("generation_conflict");
  if (change.server !== undefined) {
    const named = namedServers(listCatalogueToolsForConnection(database, row.connectionId, row.generation).flatMap((tool) => tool.deliveryRecipe === undefined ? [] : [tool.deliveryRecipe]));
    if (!named.has(change.server)) return refused("source_refused", `The description of ${row.label} does not name ${change.server}. It names ${[...named].join(", ") || "no server Connect could read"}. Nothing was changed.`);
    const refusal = serverCallRefusal(row.source, change.server, row.credentialKind === "api_key", oauthDeliveryAudience(row.accountLabel));
    if (refusal !== undefined) return refused("source_refused", `${refusal} Nothing was changed.`);
  }
  database.exec("BEGIN IMMEDIATE");
  try {
    setToolConnectionServer(database, { connectionId: row.connectionId, generation: row.generation, currentRevision: row.revision, revision: nextAuthorityRevision(database), server: change.server }, at.toISOString());
    database.exec("COMMIT");
  } catch {
    try { database.exec("ROLLBACK"); } catch { /* no transaction remains to roll back */ }
    return refused("apply_failed");
  }
  projectionChanged(database);
  const applied = readAuthorityState(database);
  return { schema: "ConnectionResultV1", status: "applied", planId: plan.planId, planDigest: plan.planDigest, currentGeneration: authorityRevision(applied), currentStateDigest: authorityDigest(applied) };
};

/**
 * Adds each machine to machine sign in as saved, and the client ID of each sign in through an app the owner
 * registered, never a secret, so the form that changes it starts from what is saved.
 */
export const withSavedClients = async (snapshot: ConnectionSnapshotV1, oauth: OAuthOperations | undefined): Promise<ConnectionSnapshotV1> => {
  if (oauth === undefined || snapshot.status === "empty" || !snapshot.toolSources.some((source) => source.detail?.credentialMethod === "client_credentials" || source.detail?.credentialMethod === "oauth")) return snapshot;
  const toolSources = await Promise.all(snapshot.toolSources.map(async (source) => {
    const locator = credentialLocator(source.connectionId, "oauth_grant", source.generation);
    const saved = source.detail?.credentialMethod === "client_credentials" ? await oauth.savedClient(locator) : undefined;
    const own = source.detail?.credentialMethod === "oauth" ? await oauth.ownClientId(locator) : undefined;
    if (source.detail === undefined) return source;
    return saved !== undefined ? { ...source, detail: { ...source.detail, clientCredentials: saved } } : own !== undefined ? { ...source, detail: { ...source.detail, ownClient: { clientId: own } } } : source;
  }));
  return { ...snapshot, toolSources };
};
