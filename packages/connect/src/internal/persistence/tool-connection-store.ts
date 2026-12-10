import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { fieldExposure } from "../upstream/credential-egress.js";
import { nextAuthorityRevision } from "./authority-revision.js";
import type { ConnectionHealthV1, ResourceSummaryV1, ToolProtocolV1, ToolSourceDetailProjectionV1, ToolSourceSummaryV1 } from "../../contracts/types.js";
import type { ToolInvocationInputV1 } from "../agents/agent-adapter.js";
import { canaryCandidateDigest, classifyCanaryTool, type CanaryToolCandidate } from "../../agent-access/canary-tool.js";
import { AGENTCARD_CONTRACT_DIGEST, AGENTCARD_MCP_ENDPOINT } from "../protocols/agentcard.js";
import { describedWithServer } from "../protocols/openapi.js";
import { isClientCredentialsAccountLabel, isOAuthAccountLabel } from "../credentials/oauth-audience.js";
import { policyForToolRecipe } from "../catalogue/tool-policy.js";
import { identityProjection, type ConnectionCheckRecord } from "./model-connection-store.js";

/**
 * The typed reader and writer for `tool_connections` and `tool_catalogue`.
 *
 * The same rules as the model table: safe metadata only, an opaque credential
 * locator, and a staging row that is a write in progress rather than a
 * connection. The catalogue rows belong to one connection at one generation and
 * are replaced whole, because they are a copy of what the source said.
 */
export interface ToolConnectionRow {
  readonly connectionId: string;
  readonly protocol: ToolProtocolV1;
  readonly source: string;
  readonly label: string;
  readonly enabled: boolean;
  readonly generation: number;
  readonly revision: number;
  readonly lifecycleState: "staging" | "connected" | "disabled" | "verification_required" | "disconnected";
  readonly credentialKind: "api_key" | "none";
  readonly credentialLocator: string | undefined;
  readonly accountLabel: string | undefined;
  readonly planId: string;
  readonly planDigest: string;
  /** Exact Package authority for executable sources; legacy sources are unbound. */
  readonly packageId?: string;
  readonly packageRevision?: number;
  readonly trustGrantDigest?: string;
  /** The server an OpenAPI source's owner chose; absent, each operation's first. */
  readonly server?: string;
}

export interface CatalogueToolRow {
  readonly connectionId: string;
  readonly connectionGeneration: number;
  readonly source?: string;
  readonly operationKey: string;
  readonly label: string;
  readonly sourceLabel?: string;
  /** What the person told agents about the connection. */
  readonly sourceDescription?: string;
  readonly description: string;
  readonly inputSchema: string;
  /** Normalized secret-free transport recipe; old fixture callers may omit it. */
  readonly deliveryRecipe?: string;
  /** Immutable MCP App bundle offered alongside this operation, if any. */
  readonly appArtifactId?: string;
}

type SqliteRow = Readonly<Record<string, SQLOutputValue>>;
const isSqliteText = (value: SQLOutputValue | undefined): value is string =>
  value !== undefined && Object(value) !== value && String(value) === value;
const isSqliteSafeInteger = (value: SQLOutputValue | undefined): value is number =>
  value !== undefined && Object(value) !== value && Number(value) === value && Number.isSafeInteger(Number(value));
const rowText = (row: SqliteRow, key: string): string => {
  const value = row[key];
  if (!isSqliteText(value)) throw new Error(`tool connection row has no text ${key}`);
  return value;
};
const rowNumber = (row: SqliteRow, key: string): number => {
  const value = row[key];
  if (!isSqliteSafeInteger(value)) throw new Error(`tool connection row has no integer ${key}`);
  return value;
};
const rowOptionalText = (row: SqliteRow, key: string): string | undefined => {
  const value = row[key];
  if (value === null) return undefined;
  if (!isSqliteText(value)) throw new Error(`tool connection row has no optional text ${key}`);
  return value;
};
const protocol = (value: string): ToolProtocolV1 => {
  if (value === "mcp" || value === "openapi" || value === "graphql" || value === "discovery" || value === "website" || value === "custom" || value === "executable") return value;
  throw new Error("tool connection row has an invalid protocol");
};
const lifecycleState = (value: string): ToolConnectionRow["lifecycleState"] => {
  if (value === "staging" || value === "connected" || value === "disabled" || value === "verification_required" || value === "disconnected") return value;
  throw new Error("tool connection row has an invalid lifecycle state");
};
const credentialKind = (value: string): ToolConnectionRow["credentialKind"] => {
  if (value === "api_key" || value === "none") return value;
  throw new Error("tool connection row has an invalid credential kind");
};

const packageBinding = (row: SqliteRow): Pick<ToolConnectionRow, "packageId" | "packageRevision" | "trustGrantDigest"> => {
  const packageId = rowOptionalText(row, "package_id");
  const packageRevision = row["package_revision"] === null ? undefined : rowNumber(row, "package_revision");
  const trustGrantDigest = rowOptionalText(row, "trust_grant_digest");
  const present = packageId !== undefined || packageRevision !== undefined || trustGrantDigest !== undefined;
  if (present && (packageId === undefined || packageRevision === undefined || trustGrantDigest === undefined)) throw new Error("tool connection row has an incomplete Package binding");
  return packageId === undefined ? {} : { packageId, packageRevision, trustGrantDigest };
};

const toRow = (raw: SqliteRow): ToolConnectionRow => ({
  connectionId: rowText(raw, "connection_id"),
  protocol: protocol(rowText(raw, "protocol")),
  source: rowText(raw, "source"),
  label: rowText(raw, "label"),
  enabled: rowNumber(raw, "enabled") === 1,
  generation: rowNumber(raw, "generation"),
  revision: rowNumber(raw, "revision"),
  lifecycleState: lifecycleState(rowText(raw, "lifecycle_state")),
  credentialKind: credentialKind(rowText(raw, "credential_kind")),
  credentialLocator: rowOptionalText(raw, "credential_locator"),
  accountLabel: rowOptionalText(raw, "account_label"),
  planId: rowText(raw, "plan_id"),
  planDigest: rowText(raw, "plan_digest"),
  ...packageBinding(raw),
  ...(typeof raw.server === "string" ? { server: raw.server } : {}),
});

const catalogueRow = (raw: SqliteRow): CatalogueToolRow => ({
  connectionId: rowText(raw, "connection_id"),
  connectionGeneration: rowNumber(raw, "connection_generation"),
  source: rowOptionalText(raw, "source"),
  operationKey: rowText(raw, "operation_key"),
  label: rowText(raw, "label"),
  sourceLabel: rowText(raw, "source_label"),
  ...(typeof raw.source_description === "string" ? { sourceDescription: raw.source_description } : {}),
  description: describedWithServer(rowText(raw, "description"), rowText(raw, "operation_key"), rowText(raw, "delivery_recipe"), rowOptionalText(raw, "chosen_server")),
  inputSchema: rowText(raw, "input_schema"),
  deliveryRecipe: rowText(raw, "delivery_recipe"),
  appArtifactId: rowOptionalText(raw, "app_artifact_id"),
});

const candidatePriority = (value: number): CanaryToolCandidate["priority"] => {
  if (value === 1 || value === 2 || value === 3) return value;
  throw new Error("tool canary candidate has an invalid priority");
};

const candidateInput = (value: string): string => {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null || Array.isArray(parsed) || Object(parsed) !== parsed) throw new Error("not an object");
    return value;
  } catch { throw new Error("tool canary candidate has invalid input"); }
};

type CanaryBinding = Pick<ToolConnectionRow, "source" | "revision">;

const writeCanaryCandidate = (db: DatabaseSync, tool: CatalogueToolRow, binding: CanaryBinding): void => {
  const boundTool = { ...tool, source: binding.source, sourceRevision: binding.revision };
  const candidate = classifyCanaryTool(boundTool);
  if (candidate === undefined) return;
  db.prepare(
    "INSERT INTO tool_canary_candidates (connection_id, connection_generation, operation_key, source, source_revision, candidate_priority, input_json, retry_safe, candidate_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(tool.connectionId, tool.connectionGeneration, tool.operationKey, binding.source, binding.revision, candidate.priority, JSON.stringify(candidate.input), candidate.retrySafe ? 1 : 0, canaryCandidateDigest(boundTool));
};

const baseSelectColumns = "connection_id, protocol, source, label, enabled, generation, revision, lifecycle_state, credential_kind, credential_locator, account_label, plan_id, plan_digest";
const hasPackageBindingColumns = (db: DatabaseSync): boolean =>
  // SAFETY: PRAGMA table_info returns rows with the documented `name` field.
  (db.prepare("PRAGMA table_info(tool_connections)").all() as Array<{ name?: string }>).some((column) => column.name === "package_id");
const selectColumns = (db: DatabaseSync): string => {
  // SAFETY: PRAGMA table_info returns rows with the documented `name` field.
  const names = new Set((db.prepare("PRAGMA table_info(tool_connections)").all() as Array<{ name?: string }>).map((column) => column.name));
  return `${baseSelectColumns}${names.has("package_id") ? ", package_id, package_revision, trust_grant_digest" : ""}${names.has("server") ? ", server" : ""}`;
};

/** Sets or clears an OpenAPI source's chosen server as a new revision, only if the row is still the one the owner confirmed. */
export const setToolConnectionServer = (db: DatabaseSync, row: { readonly connectionId: string; readonly generation: number; readonly currentRevision: number; readonly revision: number; readonly server: string | undefined }, at: string): void => {
  const changes = Number(db.prepare(
    `UPDATE tool_connections SET server = ?, revision = ?, updated_at = ? WHERE connection_id = ? AND generation = ? AND revision = ? AND ${live}`,
  ).run(row.server ?? null, row.revision, at, row.connectionId, row.generation, row.currentRevision).changes);
  if (changes !== 1) throw new Error("connectd could not change the connection's server");
};

/** The rows that are connections. The model table's `live` predicate, for the same reasons. */
const live = "lifecycle_state NOT IN ('staging', 'disconnected')";

export const listToolConnections = (db: DatabaseSync): readonly ToolConnectionRow[] =>
  db.prepare(`SELECT ${selectColumns(db)} FROM tool_connections WHERE ${live} ORDER BY revision, connection_id`).all().map(toRow);

/**
 * Finds an executable source by its durable Package authority, not by the
 * user-facing source alias or its current lifecycle state.  Package removal
 * must see verification_required, disconnected, and staged rows too: those
 * rows still retain the binding until their own recovery/cleanup settles.
 */
export const hasBoundExecutableToolConnection = (db: DatabaseSync, binding: { readonly packageId: string; readonly packageRevision: number; readonly trustGrantDigest: string }): boolean =>
  hasPackageBindingColumns(db) && db.prepare("SELECT 1 FROM tool_connections WHERE protocol = 'executable' AND package_id = ? AND package_revision = ? AND trust_grant_digest = ? LIMIT 1").get(binding.packageId, binding.packageRevision, binding.trustGrantDigest) !== undefined;

/**
 * Retires every Connection admitted by one executable Package registration.
 * The host supplies only the immutable binding; Connections owns the row and
 * catalogue lifecycle, so a child failure cannot leave a ready source behind.
 */
export const markExecutableIntegrationsUnavailable = (db: DatabaseSync, binding: { readonly packageId: string; readonly packageRevision: number; readonly trustGrantDigest: string }, at: string): void => {
  if (!hasPackageBindingColumns(db)) return;
  db.prepare("UPDATE tool_connections SET lifecycle_state = 'verification_required', updated_at = ? WHERE protocol = 'executable' AND package_id = ? AND package_revision = ? AND trust_grant_digest = ? AND lifecycle_state IN ('connected', 'verification_required')").run(at, binding.packageId, binding.packageRevision, binding.trustGrantDigest);
};

export const listStagedToolConnections = (db: DatabaseSync): readonly ToolConnectionRow[] =>
  db.prepare(`SELECT ${selectColumns(db)} FROM tool_connections WHERE lifecycle_state = 'staging' ORDER BY created_at, connection_id`).all().map(toRow);

export const findToolConnectionByPlan = (db: DatabaseSync, planId: string): ToolConnectionRow | undefined => {
  const raw = db.prepare(`SELECT ${selectColumns(db)} FROM tool_connections WHERE plan_id = ?`).get(planId);
  return raw === undefined ? undefined : toRow(raw);
};

export const insertStagedToolConnection = (db: DatabaseSync, row: ToolConnectionRow, at: string): void => {
  if (!Number.isSafeInteger(row.generation) || row.generation < 1) throw new Error("connectd refused a tool source generation outside the safe integer range");
  if (!Number.isSafeInteger(row.revision) || row.revision < 1) throw new Error("connectd refused a tool source revision outside the safe integer range");
  const bound = row.packageId !== undefined && row.packageRevision !== undefined && row.trustGrantDigest !== undefined;
  if (row.protocol !== "executable" && (row.packageId !== undefined || row.packageRevision !== undefined || row.trustGrantDigest !== undefined)) throw new Error("legacy tool sources cannot carry a Package binding");
  if (row.protocol === "executable" && !bound) throw new Error("executable tool sources require an exact Package binding");
  if (!hasPackageBindingColumns(db)) {
    if (row.protocol === "executable") throw new Error("connectd executable sources require the C2 Package binding schema");
    db.prepare(
      "INSERT INTO tool_connections (connection_id, authority_id, protocol, source, label, enabled, generation, revision, lifecycle_state, credential_kind, credential_locator, account_label, plan_id, plan_digest, created_at, updated_at)"
      + " VALUES (?, 'local', ?, ?, ?, ?, ?, ?, 'staging', ?, ?, ?, ?, ?, ?, ?)",
    ).run(row.connectionId, row.protocol, row.source, row.label, row.enabled ? 1 : 0, row.generation, row.revision, row.credentialKind, row.credentialLocator ?? null, row.accountLabel ?? null, row.planId, row.planDigest, at, at);
    return;
  }
  db.prepare(
    "INSERT INTO tool_connections (connection_id, authority_id, protocol, source, label, enabled, generation, revision, lifecycle_state, credential_kind, credential_locator, account_label, plan_id, plan_digest, package_id, package_revision, trust_grant_digest, created_at, updated_at)"
    + " VALUES (?, 'local', ?, ?, ?, ?, ?, ?, 'staging', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    row.connectionId,
    row.protocol,
    row.source,
    row.label,
    row.enabled ? 1 : 0,
    row.generation,
    row.revision,
    row.credentialKind,
    row.credentialLocator ?? null,
    row.accountLabel ?? null,
    row.planId,
    row.planDigest,
    row.packageId ?? null,
    row.packageRevision ?? null,
    row.trustGrantDigest ?? null,
    at,
    at,
  );
};

export const settleStagedToolConnection = (db: DatabaseSync, connectionId: string, at: string): void => {
  const changes = db.prepare("UPDATE tool_connections SET lifecycle_state = 'connected', updated_at = ? WHERE connection_id = ? AND lifecycle_state = 'staging'").run(at, connectionId).changes;
  if (Number(changes) !== 1) throw new Error("connectd could not settle the staged tool source");
};

export const deleteStagedToolConnection = (db: DatabaseSync, connectionId: string): void => {
  db.prepare("DELETE FROM tool_connections WHERE connection_id = ? AND lifecycle_state = 'staging'").run(connectionId);
};

export const deleteToolConnectionByPlan = (db: DatabaseSync, planId: string): void => {
  const changes = Number(db.prepare("DELETE FROM tool_connections WHERE plan_id = ?").run(planId).changes);
  if (changes !== 1) throw new Error(`connectd could not remove the unfinished tool source for this change (${changes} rows)`);
};

/**
 * Replaces everything this connection offers.
 *
 * A source that stopped offering a tool must stop offering it here, so the old
 * rows go before the new ones arrive rather than being merged with them.
 */
export const replaceCatalogueTools = (db: DatabaseSync, connectionId: string, tools: readonly CatalogueToolRow[], at: string, publishedRevision?: number): void => {
  const connection = db.prepare("SELECT source, revision FROM tool_connections WHERE connection_id = ?").get(connectionId);
  if (connection === undefined) throw new Error("connectd could not bind the tool catalogue to its source");
  const binding: CanaryBinding = { source: rowText(connection, "source"), revision: publishedRevision ?? rowNumber(connection, "revision") };
  db.prepare("DELETE FROM tool_catalogue WHERE connection_id = ?").run(connectionId);
  const insert = db.prepare(
    "INSERT INTO tool_catalogue (connection_id, connection_generation, operation_key, label, description, input_schema, delivery_recipe, created_at, app_artifact_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  for (const tool of tools) {
    const stored = { ...tool, deliveryRecipe: tool.deliveryRecipe ?? JSON.stringify({ schema: "McpDeliveryRecipeV1", operationKey: tool.operationKey }) };
    insert.run(stored.connectionId, stored.connectionGeneration, stored.operationKey, stored.label, stored.description, stored.inputSchema, stored.deliveryRecipe, at, stored.appArtifactId ?? null);
    writeCanaryCandidate(db, stored, binding);
  }
};

/** Rebuilds the durable projection while migrating an existing catalogue. */
export const rebuildCanaryCandidateProjection = (db: DatabaseSync): void => {
  db.prepare("DELETE FROM tool_canary_candidates").run();
  const bindings = new Map(listToolConnections(db).map((connection) => [`${connection.connectionId}\u0000${connection.generation}`, connection]));
  for (const tool of listCatalogueTools(db, false)) {
    const binding = bindings.get(`${tool.connectionId}\u0000${tool.connectionGeneration}`);
    if (binding !== undefined) writeCanaryCandidate(db, tool, binding);
  }
};

/**
 * Moves one connection from source `from` to `to` in place, as an edit of its
 * address does, so its id, credential and grants stay. False when it no longer
 * names `from`. The caller reads its tools again.
 */
export const replaceToolConnectionSource = (db: DatabaseSync, connectionId: string, from: string, to: string, at: string): boolean => {
  db.exec("BEGIN IMMEDIATE");
  try {
    const changed = Number(db.prepare(`UPDATE tool_connections SET source = ?, revision = ?, updated_at = ? WHERE connection_id = ? AND source = ? AND ${live}`).run(to, nextAuthorityRevision(db), at, connectionId, from).changes) === 1;
    // The attach check tool is bound to the address it was read from, so it moves with it.
    if (changed) rebuildCanaryCandidateProjection(db);
    db.exec("COMMIT");
    return changed;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* no transaction remains to roll back */ }
    throw error;
  }
};

/** Marks a source unavailable without discarding the last complete catalogue. */
export const markToolSourceUnavailable = (db: DatabaseSync, row: Pick<ToolConnectionRow, "connectionId" | "generation" | "revision">, at: string): void => {
  db.prepare("UPDATE tool_connections SET lifecycle_state = 'verification_required', updated_at = ? WHERE connection_id = ? AND generation = ? AND revision = ? AND lifecycle_state IN ('connected', 'verification_required')").run(at, row.connectionId, row.generation, row.revision);
};

/** Makes an unchanged complete source callable again without inventing a revision. */
export const restoreToolSource = (db: DatabaseSync, row: Pick<ToolConnectionRow, "connectionId" | "generation" | "revision">, at: string): void => {
  db.prepare("UPDATE tool_connections SET lifecycle_state = 'connected', updated_at = ? WHERE connection_id = ? AND generation = ? AND revision = ? AND lifecycle_state = 'verification_required'").run(at, row.connectionId, row.generation, row.revision);
};

/** Replaces one source catalogue and its revision atomically, never as a prefix. */
export const publishRefreshedToolSource = (db: DatabaseSync, row: Pick<ToolConnectionRow, "connectionId" | "generation" | "revision">, tools: readonly Omit<CatalogueToolRow, "connectionId" | "connectionGeneration">[], at: string): void => {
  db.exec("BEGIN IMMEDIATE");
  try {
    const revision = nextAuthorityRevision(db);
    replaceCatalogueTools(db, row.connectionId, tools.map((tool) => ({ ...tool, connectionId: row.connectionId, connectionGeneration: row.generation })), at, revision);
    const changed = db.prepare("UPDATE tool_connections SET lifecycle_state = 'connected', revision = ?, updated_at = ? WHERE connection_id = ? AND generation = ? AND revision = ? AND lifecycle_state IN ('connected', 'verification_required')").run(revision, at, row.connectionId, row.generation, row.revision).changes;
    if (changed !== 1) throw new Error("connectd source changed during maintenance");
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
};

/** Everything every settled source offers, in one list, for the catalogue projection. A migration before schema v85 reads it without the person's notes or the server the owner chose. `withOff` keeps the sources the owner turned off. */
export const listCatalogueTools = (db: DatabaseSync, withNotes = true, withOff = false): readonly CatalogueToolRow[] =>
  db.prepare(
    `SELECT tool_catalogue.connection_id, tool_catalogue.connection_generation, tool_connections.source, tool_connections.label AS source_label, ${withNotes ? "connection_notes.description" : "NULL"} AS source_description, ${withNotes ? "tool_connections.server" : "NULL"} AS chosen_server, tool_catalogue.operation_key, tool_catalogue.label, tool_catalogue.description, tool_catalogue.input_schema, tool_catalogue.delivery_recipe, tool_catalogue.app_artifact_id`
    + " FROM tool_catalogue JOIN tool_connections ON tool_connections.connection_id = tool_catalogue.connection_id"
    + " AND tool_connections.generation = tool_catalogue.connection_generation"
    + (withNotes ? " LEFT JOIN connection_notes ON connection_notes.connection_id = tool_connections.connection_id" : "")
    + ` WHERE tool_connections.${live}${withOff ? "" : " AND tool_connections.enabled = 1"}`
    + " ORDER BY tool_catalogue.connection_id, tool_catalogue.operation_key",
  ).all().map(catalogueRow);

/** Reads exactly one indexed candidate, rechecking its source row before use. */
export const findCanaryTool = (db: DatabaseSync): { readonly tool: CatalogueToolRow; readonly input: ToolInvocationInputV1; readonly retrySafe: boolean } | undefined => {
  // The candidate digest was taken over the stored description, so the canary reads it unchanged.
  const raw = db.prepare(
    "SELECT tool_catalogue.connection_id, tool_catalogue.connection_generation, tool_connections.source, tool_connections.revision AS connection_revision, tool_connections.label AS source_label, tool_catalogue.operation_key, tool_catalogue.label, tool_catalogue.description, tool_catalogue.input_schema, tool_catalogue.delivery_recipe, tool_catalogue.app_artifact_id, NULL AS chosen_server, tool_canary_candidates.source AS candidate_source, tool_canary_candidates.source_revision AS candidate_source_revision, tool_canary_candidates.candidate_priority, tool_canary_candidates.input_json, tool_canary_candidates.retry_safe, tool_canary_candidates.candidate_digest"
    + " FROM tool_canary_candidates JOIN tool_catalogue ON tool_catalogue.connection_id = tool_canary_candidates.connection_id"
    + " AND tool_catalogue.connection_generation = tool_canary_candidates.connection_generation AND tool_catalogue.operation_key = tool_canary_candidates.operation_key"
    + " JOIN tool_connections ON tool_connections.connection_id = tool_catalogue.connection_id AND tool_connections.generation = tool_catalogue.connection_generation"
    + ` WHERE tool_connections.${live} AND tool_connections.enabled = 1`
    + " ORDER BY tool_canary_candidates.candidate_priority, tool_canary_candidates.connection_id, tool_canary_candidates.connection_generation, tool_canary_candidates.operation_key LIMIT 1",
  ).get();
  if (raw === undefined) return undefined;
  try {
    const tool = catalogueRow(raw);
    const candidate = classifyCanaryTool(tool);
    const candidateSource = rowText(raw, "candidate_source");
    const candidateRevision = rowNumber(raw, "candidate_source_revision");
    if (candidate === undefined || candidateSource !== tool.source || candidateRevision !== rowNumber(raw, "connection_revision")
      || candidate.priority !== candidatePriority(rowNumber(raw, "candidate_priority"))
      || candidate.retrySafe !== (rowNumber(raw, "retry_safe") === 1)
      || JSON.stringify(candidate.input) !== candidateInput(rowText(raw, "input_json"))
      || canaryCandidateDigest({ ...tool, sourceRevision: candidateRevision }) !== rowText(raw, "candidate_digest")) return undefined;
    return { tool, input: candidate.input, retrySafe: candidate.retrySafe };
  } catch { return undefined; }
};

/** Makes a tool source ineligible, durably, before anything is removed. The model table's twin. */
export const disconnectToolConnection = (db: DatabaseSync, row: { readonly connectionId: string; readonly revision: number; readonly planId: string; readonly planDigest: string }, at: string): void => {
  if (!Number.isSafeInteger(row.revision) || row.revision < 1) throw new Error("connectd refused a tool source revision outside the safe integer range");
  const changes = Number(db.prepare(
    `UPDATE tool_connections SET lifecycle_state = 'disconnected', enabled = 0, revision = ?, plan_id = ?, plan_digest = ?, updated_at = ? WHERE connection_id = ? AND ${live}`,
  ).run(row.revision, row.planId, row.planDigest, at, row.connectionId).changes);
  if (changes !== 1) throw new Error("connectd could not end the tool source connection");
};

/** Records that a disconnected source's credential is gone. The model table's twin. */
export const clearToolConnectionCredential = (db: DatabaseSync, connectionId: string, at: string): void => {
  // A completed disconnect has released the Package reference as well as its
  // credential. Until this write succeeds, the disconnected row deliberately
  // keeps the binding so Package disable/update/uninstall remains blocked.
  db.prepare("UPDATE tool_connections SET credential_kind = 'none', credential_locator = NULL, package_id = NULL, package_revision = NULL, trust_grant_digest = NULL, updated_at = ? WHERE connection_id = ? AND lifecycle_state = 'disconnected'").run(at, connectionId);
};

/** The disconnects that still name credential material. Recovery finishes these. */
export const listUnpurgedToolConnections = (db: DatabaseSync): readonly ToolConnectionRow[] =>
  db.prepare(`SELECT ${selectColumns(db)} FROM tool_connections WHERE lifecycle_state = 'disconnected' AND credential_locator IS NOT NULL ORDER BY created_at, connection_id`).all().map(toRow);

const health = (row: Pick<ToolConnectionRow, "enabled" | "lifecycleState">): ConnectionHealthV1 => row.lifecycleState === "connected" ? row.enabled ? "ready" : "disabled" : row.lifecycleState;

export const listCatalogueToolsForConnection = (db: DatabaseSync, connectionId: string, generation: number): readonly CatalogueToolRow[] =>
  db.prepare(
    "SELECT tool_catalogue.connection_id, tool_catalogue.connection_generation, tool_connections.source, tool_connections.label AS source_label, tool_connections.server AS chosen_server, tool_catalogue.operation_key, tool_catalogue.label, tool_catalogue.description, tool_catalogue.input_schema, tool_catalogue.delivery_recipe, tool_catalogue.app_artifact_id"
    + " FROM tool_catalogue JOIN tool_connections ON tool_connections.connection_id = tool_catalogue.connection_id"
    + " AND tool_connections.generation = tool_catalogue.connection_generation"
    + ` WHERE tool_connections.${live} AND tool_connections.connection_id = ? AND tool_connections.generation = ?`
    + " ORDER BY tool_catalogue.connection_id, tool_catalogue.operation_key",
  ).all(connectionId, generation).map(catalogueRow);

/** The name of the one sealed sign in field a key or OAuth connection holds. */
export const connectionSecretField = (row: ToolConnectionRow): string => !isOAuthAccountLabel(row.accountLabel) ? "api_key" : "access_token";

export const toolSourceDetail = (row: ToolConnectionRow, catalogue: readonly CatalogueToolRow[], check?: ConnectionCheckRecord): ToolSourceDetailProjectionV1 => ({
  source: row.source,
  credentialMethod: row.source === AGENTCARD_MCP_ENDPOINT ? "agentcard_user_token" : isClientCredentialsAccountLabel(row.accountLabel) ? "client_credentials" : isOAuthAccountLabel(row.accountLabel) ? "oauth" : row.credentialKind,
  ...(row.credentialKind === "api_key" ? { credentialFields: [{ name: connectionSecretField(row), exposure: fieldExposure(connectionSecretField(row), []) }] } : {}),
  lifecycleState: row.lifecycleState,
  health: health(row),
  revision: row.revision,
  identity: identityProjection(check?.at),
  ...(check?.outcome === "no_answer" || check?.outcome === "credential_rejected" ? { lastCheckFailed: check.outcome } : {}),
  ...(check?.renewalFailed ? { renewalFailed: true as const } : {}),
  operationCount: catalogue.length,
  operations: catalogue.map((tool) => ({ operationKey: tool.operationKey, label: tool.label, description: tool.description, provenance: "canonical_catalogue" as const, sourceMinimum: policyForToolRecipe(tool.deliveryRecipe) })),
});

export const toolSourceSummary = (row: ToolConnectionRow, detail?: ToolSourceDetailProjectionV1): ToolSourceSummaryV1 => ({
  connectionId: row.connectionId,
  authorityId: "local",
  protocol: row.protocol,
  label: row.label,
  enabled: row.enabled,
  generation: row.generation,
  ...(row.source === AGENTCARD_MCP_ENDPOINT ? { hostedProvider: { kind: "agentcard" as const, contractDigest: AGENTCARD_CONTRACT_DIGEST, purchaseStatus: "setup_required" as const } } : {}),
  ...(detail === undefined ? {} : { detail }),
});

export const catalogueToolSummary = (row: CatalogueToolRow): ResourceSummaryV1 => ({
  address: {
    schema: "ResourceAddressV1",
    authorityId: "local",
    connectionId: row.connectionId,
    connectionGeneration: row.connectionGeneration,
    resourceKind: "tool",
    operationKey: row.operationKey,
  },
  label: row.label,
  sourceLabel: row.sourceLabel,
  ...(row.sourceDescription === undefined ? {} : { sourceDescription: row.sourceDescription }),
  description: row.description,
});

/**
 * The person renames a connection and tells agents what it is for. Its tools
 * take the new name in their paths at once; the address stays the same, so a
 * call already bound to it still runs.
 */
export const renameToolConnection = (db: DatabaseSync, connectionId: string, label: string, description: string, at: string): string | undefined => {
  const name = label.trim();
  const note = description.trim();
  const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (name.length === 0 || name.length > 128 || slug(name) === "") return "Give it a name with a letter or a number.";
  if (note.length > 300) return "Keep the line for agents under 300 characters.";
  const rows = listToolConnections(db).filter((row) => row.lifecycleState !== "disconnected");
  const target = rows.find((row) => row.connectionId === connectionId);
  if (target === undefined) return "This connection changed. Look again.";
  if (rows.some((row) => row.connectionId !== connectionId && slug(row.label) === slug(name))) return "Another connection has that name. Choose a different one.";
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("UPDATE tool_connections SET label = ?, updated_at = ? WHERE connection_id = ?").run(name, at, connectionId);
    if (note === "") db.prepare("DELETE FROM connection_notes WHERE connection_id = ?").run(connectionId);
    else db.prepare("INSERT INTO connection_notes (connection_id, description, updated_at) VALUES (?, ?, ?) ON CONFLICT (connection_id) DO UPDATE SET description = excluded.description, updated_at = excluded.updated_at").run(connectionId, note, at);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  return undefined;
};

/** What the person told agents about each connection. */
export const connectionNotes = (db: DatabaseSync): readonly { readonly connectionId: string; readonly description: string }[] =>
  (db.prepare("SELECT connection_id, description FROM connection_notes ORDER BY connection_id").all() as { connection_id: string; description: string }[]).map((row) => ({ connectionId: row.connection_id, description: row.description }));
