import type { DatabaseSync } from "node:sqlite";
import { nextAuthorityRevision } from "./authority-revision.js";
import type { ConnectionFactV1, ConnectionIdentityProjectionV1, ConnectionModelDetailProjectionV1, ConnectionModelSummaryV1, ConnectionHealthV1, ModelConnectionRulesV1, ModelEligibilityProjectionV1, ModelWireProfile, OAuthSubscriptionProfile, ResourceSummaryV1 } from "../../contracts/types.js";
import { isOAuthSubscriptionProfile } from "../credentials/oauth-profile.js";
import { parseModelWireProfile } from "../agents/model-wire-profile.js";
import { isOAuthAccountLabel } from "../credentials/oauth-audience.js";
import { isOnSql } from "./model-switch-store.js";
import { connectionRulesView } from "../upstream/model-connection-rules.js";

/**
 * The typed reader and writer for `model_connections`.
 *
 * Everything in a row is safe metadata. The credential locator is opaque and
 * resolves only inside the daemon's credential store; no column ever holds
 * credential material, and no caller outside this seam holds the handle.
 */
export interface ModelConnectionRow {
  readonly connectionId: string;
  readonly provider: string;
  readonly endpoint: string;
  readonly label: string;
  readonly modelKey: string | undefined;
  readonly enabled: boolean;
  readonly generation: number;
  readonly lifecycleState: "staging" | "connected" | "disabled" | "verification_required" | "disconnected";
  readonly credentialKind: "api_key" | "none";
  readonly credentialLocator: string | undefined;
  readonly accountLabel: string | undefined;
  readonly subscriptionProfile: OAuthSubscriptionProfile;
  readonly wireProfile: ModelWireProfile;
  readonly planId: string;
  readonly planDigest: string;
  readonly eligibilityReason?: "quota_exhausted" | "cooldown" | "provider_unavailable";
  readonly eligibilityUntil?: string;
  /** The authority revision this row was written at. Unique and always increasing. */
  readonly revision: number;
  /** When the owner added this connection. */
  readonly addedAt?: string;
  /** The proxy this connection's calls, model reads and sign in renewals use instead of the owner's, or "direct". Never carries sign in details. */
  readonly outboundProxy?: string;
  /** The owner's extra headers and body rules for this connection's calls. Header values are shown to no one. */
  readonly rules?: ModelConnectionRulesV1;
}

export type ModelTargetEligibilityV1 =
  | { readonly status: "eligible" }
  | { readonly status: "active_fence"; readonly reason: NonNullable<ModelConnectionRow["eligibilityReason"]>; readonly until: string }
  | { readonly status: "expired_fence"; readonly reason: NonNullable<ModelConnectionRow["eligibilityReason"]>; readonly until: string }
  | { readonly status: "malformed_fence" };

/** A hold on the whole connection, or, given an upstream model, on that one model there. Reading with a model sees both. */
export interface ModelTargetEligibilityOwnerV1 {
  readonly read: (connectionId: string, generation: number, at: string, upstreamModelId?: string) => ModelTargetEligibilityV1;
  readonly fence: (connectionId: string, generation: number, reason: NonNullable<ModelConnectionRow["eligibilityReason"]>, until: string, at: string, upstreamModelId?: string) => void;
}

interface RawRow {
  readonly connection_id: string;
  readonly provider: string;
  readonly endpoint: string;
  readonly label: string;
  readonly model_key: string | null;
  readonly enabled: number;
  readonly generation: number;
  readonly lifecycle_state: string;
  readonly credential_kind: string;
  readonly credential_locator: string | null;
  readonly account_label: string | null;
  readonly subscription_profile: string;
  readonly wire_profile: string;
  readonly plan_id: string;
  readonly plan_digest: string;
  readonly eligibility_reason: string | null;
  readonly eligibility_until: string | null;
  readonly revision: number;
  readonly created_at: string;
  readonly outbound_proxy: string | null;
  readonly connection_rules: string | null;
}

/**
 * A Claude plan Connect signed in to itself, kept from before Sign in with Claude ran through Claude Code. Connect no
 * longer calls it: it reads as needing a fresh sign in and its models are not offered, until the owner removes it.
 */
const retiredPlan = "claude_subscription";

const toRow = (raw: RawRow): ModelConnectionRow => ({
  connectionId: raw.connection_id,
  provider: raw.provider,
  endpoint: raw.endpoint,
  label: raw.label,
  modelKey: raw.model_key ?? undefined,
  enabled: raw.enabled === 1,
  generation: Number(raw.generation),
  lifecycleState: raw.subscription_profile === retiredPlan && raw.lifecycle_state === "connected" ? "verification_required" : raw.lifecycle_state as ModelConnectionRow["lifecycleState"],
  credentialKind: raw.credential_kind as ModelConnectionRow["credentialKind"],
  credentialLocator: raw.credential_locator ?? undefined,
  accountLabel: raw.account_label ?? undefined,
  subscriptionProfile: isOAuthSubscriptionProfile(raw.subscription_profile) ? raw.subscription_profile : "generic_oauth",
  wireProfile: parseModelWireProfile(raw.wire_profile) ?? "openai_compatible",
  planId: raw.plan_id,
  planDigest: raw.plan_digest,
  eligibilityReason: raw.eligibility_reason === "quota_exhausted" || raw.eligibility_reason === "cooldown" || raw.eligibility_reason === "provider_unavailable" ? raw.eligibility_reason : undefined,
  eligibilityUntil: raw.eligibility_until ?? undefined,
  revision: Number(raw.revision),
  addedAt: raw.created_at,
  ...(raw.outbound_proxy === null ? {} : { outboundProxy: raw.outbound_proxy }),
  ...(raw.connection_rules === null ? {} : { rules: JSON.parse(raw.connection_rules) as ModelConnectionRulesV1 }),
});

const selectColumns = "connection_id, provider, endpoint, label, model_key, enabled, generation, lifecycle_state, credential_kind, credential_locator, account_label, subscription_profile, wire_profile, plan_id, plan_digest, eligibility_reason, eligibility_until, revision, created_at, outbound_proxy, connection_rules";

const eligibilityReason = (value: string | null): NonNullable<ModelConnectionRow["eligibilityReason"]> | undefined => value === "quota_exhausted" || value === "cooldown" || value === "provider_unavailable" ? value : undefined;
const canonicalFuture = (value: string, at: string): boolean => {
  try { return new Date(value).toISOString() === value && value > at; } catch { return false; }
};

const fenceState = (rawReason: string | null | undefined, until: string | null | undefined, at: string): ModelTargetEligibilityV1 => {
  if (rawReason === null && until === null) return { status: "eligible" };
  const reason = eligibilityReason(rawReason ?? null);
  if (reason === undefined || until === undefined || until === null) return { status: "malformed_fence" };
  try {
    if (new Date(until).toISOString() !== until) return { status: "malformed_fence" };
  } catch { return { status: "malformed_fence" }; }
  return until > at ? { status: "active_fence", reason, until } : { status: "expired_fence", reason, until };
};

export const readModelTargetEligibility = (db: DatabaseSync, connectionId: string, generation: number, at: string, upstreamModelId?: string): ModelTargetEligibilityV1 => {
  // SAFETY: this projection contains only the two nullable columns selected below; SQLite returns one row or undefined.
  const raw = db.prepare("SELECT eligibility_reason, eligibility_until FROM model_connections WHERE connection_id = ? AND generation = ? AND lifecycle_state = 'connected' AND enabled = 1").get(connectionId, generation) as { eligibility_reason?: string | null; eligibility_until?: string | null } | undefined;
  if (raw === undefined) return { status: "malformed_fence" };
  const whole = fenceState(raw.eligibility_reason, raw.eligibility_until, at);
  if (upstreamModelId === undefined || whole.status === "active_fence" || whole.status === "malformed_fence") return whole;
  // SAFETY: two text columns of one row found by its primary key, or undefined.
  const held = db.prepare("SELECT reason, until FROM model_holds WHERE connection_id = ? AND connection_generation = ? AND upstream_model_id = ?").get(connectionId, generation, upstreamModelId) as { reason: string; until: string } | undefined;
  return held === undefined ? whole : fenceState(held.reason, held.until, at);
};

export const fenceModelTarget = (db: DatabaseSync, connectionId: string, generation: number, reason: NonNullable<ModelConnectionRow["eligibilityReason"]>, until: string, at: string, upstreamModelId?: string): void => {
  if (!canonicalFuture(until, at)) throw new Error("connectd refused a model eligibility fence that is not a canonical future instant");
  if (upstreamModelId !== undefined) {
    db.prepare("DELETE FROM model_holds WHERE until <= ?").run(at);
    const held = db.prepare("INSERT INTO model_holds (connection_id, connection_generation, upstream_model_id, reason, until) SELECT connection_id, generation, ?, ?, ? FROM model_connections WHERE connection_id = ? AND generation = ? AND lifecycle_state = 'connected' AND enabled = 1 ON CONFLICT (connection_id, connection_generation, upstream_model_id) DO UPDATE SET reason = excluded.reason, until = excluded.until").run(upstreamModelId, reason, until, connectionId, generation).changes;
    if (Number(held) !== 1) throw new Error("connectd could not hold the model on its connection");
    return;
  }
  const changed = db.prepare("UPDATE model_connections SET eligibility_reason = ?, eligibility_until = ?, updated_at = ? WHERE connection_id = ? AND generation = ? AND lifecycle_state = 'connected' AND enabled = 1").run(reason, until, at, connectionId, generation).changes;
  if (Number(changed) !== 1) throw new Error("connectd could not fence the model target");
};

/**
 * The rows that are connections.
 *
 * A staging row is a write in progress. A disconnected row is a write that
 * finished: the owner ended it, its credential is gone and its catalogue is
 * gone. The row is kept so a used revision number is never handed out twice and
 * so a restored backup can read that the credential was deliberately removed,
 * but it is not a connection and nothing may treat it as one.
 */
const live = "lifecycle_state NOT IN ('staging', 'disconnected')";

/**
 * Every settled connection. A staging row is a write in progress, not a
 * connection, so it never reaches a projection.
 */
export const listModelConnections = (db: DatabaseSync): readonly ModelConnectionRow[] =>
  (db.prepare(`SELECT ${selectColumns} FROM model_connections WHERE ${live} ORDER BY created_at, connection_id`).all() as unknown as RawRow[]).map(toRow);

/** The unfinished writes a previous run left behind. Startup recovery reads these. */
export const listStagedModelConnections = (db: DatabaseSync): readonly ModelConnectionRow[] =>
  (db.prepare(`SELECT ${selectColumns} FROM model_connections WHERE lifecycle_state = 'staging' ORDER BY created_at, connection_id`).all() as unknown as RawRow[]).map(toRow);

/** The first live connection at an endpoint, for legacy callers that do not use a route target. */
export const findModelConnectionByEndpoint = (db: DatabaseSync, endpoint: string): ModelConnectionRow | undefined => {
  const raw = db.prepare(`SELECT ${selectColumns} FROM model_connections WHERE endpoint = ? AND ${live}`).get(endpoint) as unknown as RawRow | undefined;
  return raw === undefined ? undefined : toRow(raw);
};

/** The durable record of one applied plan. This is what answers a retry after a restart. */
export const findModelConnectionByPlan = (db: DatabaseSync, planId: string): ModelConnectionRow | undefined => {
  const raw = db.prepare(`SELECT ${selectColumns} FROM model_connections WHERE plan_id = ?`).get(planId) as unknown as RawRow | undefined;
  return raw === undefined ? undefined : toRow(raw);
};

/**
 * Writes the staging half of the two-store write.
 *
 * The row is written before the credential so that the locator is durable
 * before the material exists. A crash then leaves a row that names exactly what
 * to remove. Written the other way round, a crash leaves credential material no
 * row can ever name.
 *
 * The unique `plan_id` index makes a repeat of the same plan fail rather than
 * create a second connection. Multiple accounts may intentionally share one
 * endpoint; route targets distinguish those rows.
 */
export const insertStagedModelConnection = (db: DatabaseSync, row: ModelConnectionRow, at: string): void => {
  if (!Number.isSafeInteger(row.generation) || row.generation < 1) throw new Error("connectd refused a model connection generation outside the safe integer range");
  if (!Number.isSafeInteger(row.revision) || row.revision < 1) throw new Error("connectd refused a model connection revision outside the safe integer range");
  db.prepare(
    "INSERT INTO model_connections (connection_id, authority_id, provider, endpoint, label, model_key, enabled, generation, lifecycle_state, credential_kind, credential_locator, account_label, subscription_profile, wire_profile, plan_id, plan_digest, revision, created_at, updated_at)"
    + " VALUES (?, 'local', ?, ?, ?, ?, ?, ?, 'staging', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    row.connectionId,
    row.provider,
    row.endpoint,
    row.label,
    row.modelKey ?? null,
    row.enabled ? 1 : 0,
    row.generation,
    row.credentialKind,
    row.credentialLocator ?? null,
    row.accountLabel ?? null,
    row.subscriptionProfile ?? "generic_oauth",
    row.wireProfile ?? "openai_compatible",
    row.planId,
    row.planDigest,
    row.revision,
    at,
    at,
  );
};

/** Settles a staging row once its credential is written and verified. */
export const settleStagedModelConnection = (db: DatabaseSync, connectionId: string, at: string): void => {
  const changes = db.prepare("UPDATE model_connections SET lifecycle_state = 'connected', updated_at = ? WHERE connection_id = ? AND lifecycle_state = 'staging'").run(at, connectionId).changes;
  if (Number(changes) !== 1) throw new Error("connectd could not settle the staged model connection");
};

/** Removes an unfinished write. Used by startup recovery. */
export const deleteStagedModelConnection = (db: DatabaseSync, connectionId: string): void => {
  db.prepare("DELETE FROM model_connections WHERE connection_id = ? AND lifecycle_state = 'staging'").run(connectionId);
};

/**
 * Removes the row this plan wrote, whatever state it is in.
 *
 * The failure path cannot ask only for staging rows. A database that moved the
 * row on by some other hand would keep it, and the owner would be left with a
 * connection that looks ready and has no credential. Exactly one row must go.
 */
export const deleteModelConnectionByPlan = (db: DatabaseSync, planId: string): void => {
  const changes = Number(db.prepare("DELETE FROM model_connections WHERE plan_id = ?").run(planId).changes);
  if (changes !== 1) throw new Error(`connectd could not remove the unfinished model connection for this change (${changes} rows)`);
};

/**
 * Makes a connection ineligible, durably, before anything is removed.
 *
 * This is the step the rest of a disconnect resumes from. Once it lands, the
 * connection serves nothing: it leaves the projection, its catalogue rows stop
 * being listed, and no plan bound to the old state can be applied. The row takes
 * a new revision because the connection set changed, and it takes the plan that
 * ended it, so a lost response is answered from the database after a restart
 * rather than becoming a second effect.
 */
export const disconnectModelConnection = (db: DatabaseSync, row: { readonly connectionId: string; readonly revision: number; readonly planId: string; readonly planDigest: string }, at: string): void => {
  if (!Number.isSafeInteger(row.revision) || row.revision < 1) throw new Error("connectd refused a model connection revision outside the safe integer range");
  const changes = Number(db.prepare(
    `UPDATE model_connections SET lifecycle_state = 'disconnected', enabled = 0, revision = ?, plan_id = ?, plan_digest = ?, updated_at = ? WHERE connection_id = ? AND ${live}`,
  ).run(row.revision, row.planId, row.planDigest, at, row.connectionId).changes);
  if (changes !== 1) throw new Error("connectd could not end the model connection");
};

/** Sets or clears the connection's own proxy as a new revision, only if the row is still the one the owner confirmed. */
export const setModelConnectionProxy = (db: DatabaseSync, row: { readonly connectionId: string; readonly generation: number; readonly currentRevision: number; readonly revision: number; readonly proxy: string | undefined }, at: string): void => {
  const changes = Number(db.prepare(
    `UPDATE model_connections SET outbound_proxy = ?, revision = ?, updated_at = ? WHERE connection_id = ? AND generation = ? AND revision = ? AND ${live}`,
  ).run(row.proxy ?? null, row.revision, at, row.connectionId, row.generation, row.currentRevision).changes);
  if (changes !== 1) throw new Error("connectd could not change the connection's proxy");
};

/** Sets or clears the connection's rules as a new revision, only if the row is still the one the owner confirmed. */
export const setModelConnectionRules = (db: DatabaseSync, row: { readonly connectionId: string; readonly generation: number; readonly currentRevision: number; readonly revision: number; readonly rules: ModelConnectionRulesV1 | undefined }, at: string): void => {
  const changes = Number(db.prepare(
    `UPDATE model_connections SET connection_rules = ?, revision = ?, updated_at = ? WHERE connection_id = ? AND generation = ? AND revision = ? AND ${live}`,
  ).run(row.rules === undefined ? null : JSON.stringify(row.rules), row.revision, at, row.connectionId, row.generation, row.currentRevision).changes);
  if (changes !== 1) throw new Error("connectd could not change the connection's rules");
};

/** Selects one currently advertised model as the source's governed route. */
export const selectModelConnection = (db: DatabaseSync, row: { readonly connectionId: string; readonly generation: number; readonly currentRevision: number; readonly revision: number; readonly modelKey: string; readonly planId: string; readonly planDigest: string }, at: string): void => {
  if (!Number.isSafeInteger(row.currentRevision) || row.currentRevision < 1 || !Number.isSafeInteger(row.revision) || row.revision <= row.currentRevision) throw new Error("connectd refused a model connection revision outside the safe integer range");
  const changes = Number(db.prepare(
    "UPDATE model_connections SET model_key = ?, revision = ?, plan_id = ?, plan_digest = ?, updated_at = ? WHERE connection_id = ? AND generation = ? AND revision = ? AND lifecycle_state = 'connected' AND enabled = 1",
  ).run(row.modelKey, row.revision, row.planId, row.planDigest, at, row.connectionId, row.generation, row.currentRevision).changes);
  if (changes !== 1) throw new Error("connectd could not select the model connection");
};

/**
 * Records that a disconnected connection's credential is gone.
 *
 * The locator is what a purge that did not finish leaves behind, so clearing it
 * is how the daemon knows there is nothing left to remove. The table requires
 * the kind and the locator to agree, which makes those two facts one write.
 */
export const clearModelConnectionCredential = (db: DatabaseSync, connectionId: string, at: string): void => {
  db.prepare("UPDATE model_connections SET credential_kind = 'none', credential_locator = NULL, updated_at = ? WHERE connection_id = ? AND lifecycle_state = 'disconnected'").run(at, connectionId);
};

/** The disconnects that still name credential material. Recovery finishes these. */
export const listUnpurgedModelConnections = (db: DatabaseSync): readonly ModelConnectionRow[] =>
  (db.prepare(`SELECT ${selectColumns} FROM model_connections WHERE lifecycle_state = 'disconnected' AND credential_locator IS NOT NULL ORDER BY created_at, connection_id`).all() as unknown as RawRow[]).map(toRow);

const health = (row: Pick<ModelConnectionRow, "enabled" | "lifecycleState">): ConnectionHealthV1 => row.lifecycleState === "connected" ? row.enabled ? "ready" : "disabled" : row.lifecycleState;
const unavailable = <Value>(provenance: ConnectionFactV1<Value>["provenance"]): ConnectionFactV1<Value> => ({ status: "unavailable", reason: "not_stored", provenance });
/** When Connect last asked a connection's upstream and how that ended, by model or tool connection id. Read once per snapshot. */
export type ConnectionCheckRecord = { readonly at: string; readonly outcome?: "answered" | "no_answer" | "credential_rejected"; readonly renewalFailed?: true };
export const recordConnectionCheck = (db: DatabaseSync, connectionId: string, at: string, outcome: NonNullable<ConnectionCheckRecord["outcome"]>): void => {
  db.prepare("INSERT INTO connection_checks (connection_id, checked_at, outcome) VALUES (?, ?, ?) ON CONFLICT (connection_id) DO UPDATE SET checked_at = excluded.checked_at, outcome = excluded.outcome").run(connectionId, at, outcome);
};
// A sign in whose newest renewal failed and that nothing has renewed or signed in since.
const renewalFailedSql = "SELECT DISTINCT o.connection_id FROM oauth_operations o WHERE o.operation_kind = 'refresh' AND o.lifecycle_state IN ('failed', 'effect_unknown') AND o.connection_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM oauth_operations n WHERE n.connection_id = o.connection_id AND n.lifecycle_state = 'succeeded' AND n.created_at > o.created_at)";
export const connectionChecks = (db: DatabaseSync): ReadonlyMap<string, ConnectionCheckRecord> => {
  const renewalFailed = new Set((db.prepare(renewalFailedSql).all() as Array<{ connection_id: string }>).map((row) => row.connection_id));
  return new Map((db.prepare("SELECT connection_id, checked_at, outcome FROM connection_checks").all() as Array<{ connection_id: string; checked_at: string; outcome: ConnectionCheckRecord["outcome"] | null }>).map((row) => [row.connection_id, { at: row.checked_at, ...(row.outcome ? { outcome: row.outcome } : {}), ...(renewalFailed.has(row.connection_id) ? { renewalFailed: true as const } : {}) }]));
};
export const identityProjection = (lastChecked: string | undefined): ConnectionIdentityProjectionV1 => ({
  account: unavailable("canonical_connection_row"),
  workspace: unavailable("canonical_connection_row"),
  profile: unavailable("canonical_connection_row"),
  lastChecked: lastChecked === undefined ? unavailable("canonical_probe") : { status: "available", value: lastChecked, provenance: "canonical_probe" },
  scopes: unavailable("canonical_connection_row"),
});
const eligibility = (row: ModelConnectionRow): ModelEligibilityProjectionV1 => {
  if (row.eligibilityReason === undefined && row.eligibilityUntil === undefined) return { status: "eligible" };
  if (row.eligibilityReason !== undefined && row.eligibilityUntil !== undefined) return { status: "limited", reason: row.eligibilityReason, until: row.eligibilityUntil };
  return { status: "unavailable", reason: "malformed" };
};

export const listCatalogueModelsForConnection = (db: DatabaseSync, connectionId: string, generation: number): readonly CatalogueModelRow[] =>
  (db.prepare(
    `SELECT model_catalogue.connection_id, model_catalogue.connection_generation, model_catalogue.operation_key, model_catalogue.label, model_catalogue.description, ${isOnSql("model_catalogue")} AS model_on`
    + " FROM model_catalogue JOIN model_connections ON model_connections.connection_id = model_catalogue.connection_id"
    + " AND model_connections.generation = model_catalogue.connection_generation"
    + ` WHERE model_connections.${live} AND model_connections.connection_id = ? AND model_connections.generation = ?`
    + " ORDER BY model_catalogue.connection_id, model_catalogue.operation_key",
  ).all(connectionId, generation) as unknown as Array<{ connection_id: string; connection_generation: number; operation_key: string; label: string; description: string; model_on: number }>)
    .map((raw) => ({ connectionId: raw.connection_id, connectionGeneration: Number(raw.connection_generation), operationKey: raw.operation_key, label: raw.label, description: raw.description, enabled: raw.model_on === 1 }));

export const modelDetail = (row: ModelConnectionRow, catalogue: readonly CatalogueModelRow[], check?: ConnectionCheckRecord): ConnectionModelDetailProjectionV1 => ({
  endpoint: row.endpoint,
  credentialMethod: isOAuthAccountLabel(row.accountLabel) ? "oauth" : row.credentialKind,
  lifecycleState: row.lifecycleState,
  health: health(row),
  revision: row.revision,
  eligibility: eligibility(row),
  identity: identityProjection(check?.at),
  ...(check?.outcome === "no_answer" || check?.outcome === "credential_rejected" ? { lastCheckFailed: check.outcome } : {}),
  modelCount: catalogue.length,
  models: catalogue.map((model) => ({ operationKey: model.operationKey, label: model.label, description: model.description, provenance: "canonical_catalogue" as const, enabled: model.enabled !== false })),
  ...(row.subscriptionProfile === "generic_oauth" ? {} : { subscriptionProfile: row.subscriptionProfile }),
  ...(row.addedAt === undefined ? {} : { addedAt: row.addedAt }),
  ...(row.outboundProxy === undefined ? {} : { proxy: row.outboundProxy }),
  ...(row.rules === undefined ? {} : { rules: connectionRulesView(row.rules) }),
});

export const modelSummary = (row: ModelConnectionRow, detail?: ConnectionModelDetailProjectionV1): ConnectionModelSummaryV1 => ({
  connectionId: row.connectionId,
  authorityId: "local",
  provider: row.provider,
  label: row.label,
  ...(row.modelKey === undefined ? {} : { modelKey: row.modelKey }),
  enabled: row.enabled,
  generation: row.generation,
  reauthorizable: isOAuthAccountLabel(row.accountLabel),
  ...(detail === undefined ? {} : { detail }),
});

/** One model a connected upstream said it serves, at one generation of that connection. */
export interface CatalogueModelRow {
  readonly connectionId: string;
  readonly connectionGeneration: number;
  readonly operationKey: string;
  readonly label: string;
  readonly description: string;
  /** The owner's switch, read only where a list shows switched off models too. */
  readonly enabled?: boolean;
}

/**
 * Replaces everything this upstream serves.
 *
 * An upstream that dropped a model must stop offering it here, so the old rows
 * go before the new ones arrive rather than being merged with them.
 */
export const replaceCatalogueModels = (db: DatabaseSync, connectionId: string, models: readonly CatalogueModelRow[], at: string): void => {
  db.prepare("DELETE FROM model_catalogue WHERE connection_id = ?").run(connectionId);
  const insert = db.prepare(
    "INSERT INTO model_catalogue (connection_id, connection_generation, operation_key, label, description, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  );
  for (const model of models) insert.run(model.connectionId, model.connectionGeneration, model.operationKey, model.label, model.description, at);
};

/** Replaces one connected upstream's list and its revision atomically, never as a prefix. */
export const publishRefreshedModelCatalogue = (db: DatabaseSync, row: Pick<ModelConnectionRow, "connectionId" | "generation" | "revision">, models: readonly CatalogueModelRow[], at: string): void => {
  db.exec("BEGIN IMMEDIATE");
  try {
    const revision = nextAuthorityRevision(db);
    replaceCatalogueModels(db, row.connectionId, models, at);
    const changed = db.prepare("UPDATE model_connections SET revision = ?, updated_at = ? WHERE connection_id = ? AND generation = ? AND revision = ? AND lifecycle_state = 'connected' AND enabled = 1").run(revision, at, row.connectionId, row.generation, row.revision).changes;
    if (changed !== 1) throw new Error("connectd model connection changed during maintenance");
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
};

/** Everything every settled upstream serves, in one list, for the catalogue projection. */
export const listCatalogueModels = (db: DatabaseSync): readonly CatalogueModelRow[] =>
  (db.prepare(
    "SELECT model_catalogue.connection_id, model_catalogue.connection_generation, model_catalogue.operation_key, model_catalogue.label, model_catalogue.description"
    + " FROM model_catalogue JOIN model_connections ON model_connections.connection_id = model_catalogue.connection_id"
    + " AND model_connections.generation = model_catalogue.connection_generation"
    + ` WHERE model_connections.${live} AND model_connections.enabled = 1 AND model_connections.subscription_profile <> '${retiredPlan}' AND ${isOnSql("model_catalogue")}`
    + " ORDER BY model_catalogue.connection_id, model_catalogue.operation_key",
  ).all() as unknown as Array<{ connection_id: string; connection_generation: number; operation_key: string; label: string; description: string }>)
    .map((raw) => ({
      connectionId: raw.connection_id,
      connectionGeneration: Number(raw.connection_generation),
      operationKey: raw.operation_key,
      label: raw.label,
      description: raw.description,
    }));

export const catalogueModelSummary = (row: CatalogueModelRow): ResourceSummaryV1 => ({
  address: {
    schema: "ResourceAddressV1",
    authorityId: "local",
    connectionId: row.connectionId,
    connectionGeneration: row.connectionGeneration,
    resourceKind: "model",
    operationKey: row.operationKey,
  },
  label: row.label,
  description: row.description,
});
