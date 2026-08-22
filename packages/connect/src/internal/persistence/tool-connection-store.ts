import type { DatabaseSync } from "node:sqlite";
import type { ResourceSummaryV1, ToolProtocolV1, ToolSourceSummaryV1 } from "../../contracts/types.js";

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
}

export interface CatalogueToolRow {
  readonly connectionId: string;
  readonly connectionGeneration: number;
  readonly operationKey: string;
  readonly label: string;
  readonly description: string;
  readonly inputSchema: string;
  /** Normalized secret-free transport recipe; old fixture callers may omit it. */
  readonly deliveryRecipe?: string;
  /** Immutable MCP App bundle offered alongside this operation, if any. */
  readonly appArtifactId?: string;
}

interface RawRow {
  readonly connection_id: string;
  readonly protocol: string;
  readonly source: string;
  readonly label: string;
  readonly enabled: number;
  readonly generation: number;
  readonly revision: number;
  readonly lifecycle_state: string;
  readonly credential_kind: string;
  readonly credential_locator: string | null;
  readonly account_label: string | null;
  readonly plan_id: string;
  readonly plan_digest: string;
}

const toRow = (raw: RawRow): ToolConnectionRow => ({
  connectionId: raw.connection_id,
  protocol: raw.protocol as ToolProtocolV1,
  source: raw.source,
  label: raw.label,
  enabled: raw.enabled === 1,
  generation: Number(raw.generation),
  revision: Number(raw.revision),
  lifecycleState: raw.lifecycle_state as ToolConnectionRow["lifecycleState"],
  credentialKind: raw.credential_kind as ToolConnectionRow["credentialKind"],
  credentialLocator: raw.credential_locator ?? undefined,
  accountLabel: raw.account_label ?? undefined,
  planId: raw.plan_id,
  planDigest: raw.plan_digest,
});

const selectColumns = "connection_id, protocol, source, label, enabled, generation, revision, lifecycle_state, credential_kind, credential_locator, account_label, plan_id, plan_digest";

/** The rows that are connections. The model table's `live` predicate, for the same reasons. */
const live = "lifecycle_state NOT IN ('staging', 'disconnected')";

export const listToolConnections = (db: DatabaseSync): readonly ToolConnectionRow[] =>
  (db.prepare(`SELECT ${selectColumns} FROM tool_connections WHERE ${live} ORDER BY revision, connection_id`).all() as unknown as RawRow[]).map(toRow);

export const listStagedToolConnections = (db: DatabaseSync): readonly ToolConnectionRow[] =>
  (db.prepare(`SELECT ${selectColumns} FROM tool_connections WHERE lifecycle_state = 'staging' ORDER BY created_at, connection_id`).all() as unknown as RawRow[]).map(toRow);

export const findToolConnectionByPlan = (db: DatabaseSync, planId: string): ToolConnectionRow | undefined => {
  const raw = db.prepare(`SELECT ${selectColumns} FROM tool_connections WHERE plan_id = ?`).get(planId) as unknown as RawRow | undefined;
  return raw === undefined ? undefined : toRow(raw);
};

export const insertStagedToolConnection = (db: DatabaseSync, row: ToolConnectionRow, at: string): void => {
  if (!Number.isSafeInteger(row.generation) || row.generation < 1) throw new Error("connectd refused a tool source generation outside the safe integer range");
  if (!Number.isSafeInteger(row.revision) || row.revision < 1) throw new Error("connectd refused a tool source revision outside the safe integer range");
  db.prepare(
    "INSERT INTO tool_connections (connection_id, authority_id, protocol, source, label, enabled, generation, revision, lifecycle_state, credential_kind, credential_locator, account_label, plan_id, plan_digest, created_at, updated_at)"
    + " VALUES (?, 'local', ?, ?, ?, ?, ?, ?, 'staging', ?, ?, ?, ?, ?, ?, ?)",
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
export const replaceCatalogueTools = (db: DatabaseSync, connectionId: string, tools: readonly CatalogueToolRow[], at: string): void => {
  db.prepare("DELETE FROM tool_catalogue WHERE connection_id = ?").run(connectionId);
  const insert = db.prepare(
    "INSERT INTO tool_catalogue (connection_id, connection_generation, operation_key, label, description, input_schema, delivery_recipe, created_at, app_artifact_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  for (const tool of tools) insert.run(tool.connectionId, tool.connectionGeneration, tool.operationKey, tool.label, tool.description, tool.inputSchema, tool.deliveryRecipe ?? JSON.stringify({ schema: "McpDeliveryV1", operationKey: tool.operationKey }), at, tool.appArtifactId ?? null);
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
export const publishRefreshedToolSource = (db: DatabaseSync, row: Pick<ToolConnectionRow, "connectionId" | "generation" | "revision">, tools: readonly Omit<CatalogueToolRow, "connectionId" | "connectionGeneration">[], revision: number, at: string): void => {
  db.exec("BEGIN IMMEDIATE");
  try {
    replaceCatalogueTools(db, row.connectionId, tools.map((tool) => ({ ...tool, connectionId: row.connectionId, connectionGeneration: row.generation })), at);
    const changed = db.prepare("UPDATE tool_connections SET lifecycle_state = 'connected', revision = ?, updated_at = ? WHERE connection_id = ? AND generation = ? AND revision = ? AND lifecycle_state IN ('connected', 'verification_required')").run(revision, at, row.connectionId, row.generation, row.revision).changes;
    if (changed !== 1) throw new Error("connectd source changed during maintenance");
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
};

/** Everything every settled source offers, in one list, for the catalogue projection. */
export const listCatalogueTools = (db: DatabaseSync): readonly CatalogueToolRow[] =>
  (db.prepare(
    "SELECT tool_catalogue.connection_id, tool_catalogue.connection_generation, tool_catalogue.operation_key, tool_catalogue.label, tool_catalogue.description, tool_catalogue.input_schema, tool_catalogue.delivery_recipe, tool_catalogue.app_artifact_id"
    + " FROM tool_catalogue JOIN tool_connections ON tool_connections.connection_id = tool_catalogue.connection_id"
    + " AND tool_connections.generation = tool_catalogue.connection_generation"
    + ` WHERE tool_connections.${live} AND tool_connections.enabled = 1`
    + " ORDER BY tool_catalogue.connection_id, tool_catalogue.operation_key",
  ).all() as unknown as Array<{ connection_id: string; connection_generation: number; operation_key: string; label: string; description: string; input_schema: string; delivery_recipe: string; app_artifact_id: string | null }>)
    .map((raw) => ({
      connectionId: raw.connection_id,
      connectionGeneration: Number(raw.connection_generation),
      operationKey: raw.operation_key,
      label: raw.label,
      description: raw.description,
      inputSchema: raw.input_schema,
      deliveryRecipe: raw.delivery_recipe,
      appArtifactId: raw.app_artifact_id ?? undefined,
    }));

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
  db.prepare("UPDATE tool_connections SET credential_kind = 'none', credential_locator = NULL, updated_at = ? WHERE connection_id = ? AND lifecycle_state = 'disconnected'").run(at, connectionId);
};

/** The disconnects that still name credential material. Recovery finishes these. */
export const listUnpurgedToolConnections = (db: DatabaseSync): readonly ToolConnectionRow[] =>
  (db.prepare(`SELECT ${selectColumns} FROM tool_connections WHERE lifecycle_state = 'disconnected' AND credential_locator IS NOT NULL ORDER BY created_at, connection_id`).all() as unknown as RawRow[]).map(toRow);

export const toolSourceSummary = (row: ToolConnectionRow): ToolSourceSummaryV1 => ({
  connectionId: row.connectionId,
  authorityId: "local",
  protocol: row.protocol,
  label: row.label,
  enabled: row.enabled,
  generation: row.generation,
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
  description: row.description,
});
