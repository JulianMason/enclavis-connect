import type { DatabaseSync } from "node:sqlite";

const defaultRouteId = "default";
const policy = JSON.stringify({ schema: "DefaultModelRoutePolicyV1", strategy: "owner_selected" });

export interface DefaultModelRoute {
  readonly connectionId: string;
  readonly connectionGeneration: number;
  readonly modelKey: string;
}

interface RouteRow {
  readonly model_id: string;
  readonly targets_json: string;
}

const readTarget = (row: RouteRow): DefaultModelRoute | undefined => {
  try {
    const targets: unknown = JSON.parse(row.targets_json);
    if (!Array.isArray(targets) || targets.length !== 1) return undefined;
    const target = targets[0];
    if (typeof target !== "object" || target === null || Array.isArray(target)) return undefined;
    const value = target as Record<string, unknown>;
    const connectionGeneration = value.connectionGeneration;
    if (typeof value.connectionId !== "string" || typeof connectionGeneration !== "number" || !Number.isSafeInteger(connectionGeneration) || connectionGeneration < 1 || typeof value.modelKey !== "string" || value.modelKey !== row.model_id) return undefined;
    return { connectionId: value.connectionId, connectionGeneration, modelKey: value.modelKey };
  } catch {
    return undefined;
  }
};

/** The latest default route is the owner's current global model choice. */
export const readDefaultModelRoute = (database: DatabaseSync): DefaultModelRoute | undefined => {
  const row = database.prepare(
    "SELECT model_id, targets_json FROM model_route_generations WHERE route_id = ? ORDER BY generation DESC LIMIT 1",
  ).get(defaultRouteId) as RouteRow | undefined;
  return row === undefined ? undefined : readTarget(row);
};

/**
 * A route is append-only: older generations stay as evidence for work that
 * started under them, while readers use the latest owner-reviewed choice.
 */
export const writeDefaultModelRoute = (database: DatabaseSync, route: DefaultModelRoute & { readonly revision: number; readonly planId: string; readonly planDigest: string }, at: string): void => {
  const prior = Number((database.prepare(
    "SELECT COALESCE(MAX(generation), 0) AS generation FROM model_route_generations WHERE route_id = ?",
  ).get(defaultRouteId) as { generation?: number }).generation ?? 0);
  if (!Number.isSafeInteger(prior) || prior < 0 || !Number.isSafeInteger(route.revision) || route.revision < 1) throw new Error("connectd could not allocate the selected model route");
  const generation = prior + 1;
  if (!Number.isSafeInteger(generation)) throw new Error("connectd could not allocate the selected model route");
  const targets = JSON.stringify([{ connectionId: route.connectionId, connectionGeneration: route.connectionGeneration, modelKey: route.modelKey }]);
  database.prepare(
    "INSERT INTO model_route_generations (route_id, generation, revision, label, model_id, targets_json, policy_json, lifecycle_state, plan_id, plan_digest, created_at) VALUES (?, ?, ?, 'Default model', ?, ?, ?, 'active', ?, ?, ?)",
  ).run(defaultRouteId, generation, route.revision, route.modelKey, targets, policy, route.planId, route.planDigest, at);
};
