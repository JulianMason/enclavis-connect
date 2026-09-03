import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { ModelRouteTargetV1 } from "../../contracts/types.js";
import type { ModelRouteGenerationRow } from "../persistence/model-route-store.js";

type Row = Readonly<Record<string, SQLOutputValue>>;
const isRow = (value: Row | null | undefined): value is Row => value !== undefined && value !== null && Object.prototype.toString.call(value) === "[object Object]";
const targetIsEligible = (db: DatabaseSync, target: ModelRouteTargetV1): boolean => {
  const connection = db.prepare("SELECT model_key FROM model_connections WHERE connection_id = ? AND generation = ? AND lifecycle_state = 'connected' AND enabled = 1 AND (eligibility_until IS NULL OR eligibility_until <= strftime('%s','now') * 1000)").get(target.connectionId, target.connectionGeneration);
  if (!isRow(connection)) return false;
  const modelKey = connection.model_key;
  if (Object.prototype.toString.call(modelKey) === "[object String]" && String(modelKey) === target.upstreamModelId) return true;
  return isRow(db.prepare("SELECT operation_key FROM model_catalogue WHERE connection_id = ? AND connection_generation = ? AND operation_key = ?").get(target.connectionId, target.connectionGeneration, target.upstreamModelId));
};

/** Selects from an immutable route using durable invocation count, not a mutable cursor. */
export const selectModelRouteTarget = (db: DatabaseSync, route: ModelRouteGenerationRow, excludeInvocationId?: string): ModelRouteTargetV1 | undefined => {
  const eligible = route.targets.filter((target) => targetIsEligible(db, target));
  if (eligible.length === 0) return undefined;
  if (route.policy.strategy === "direct") return eligible[0];
  if (route.policy.strategy === "fill_first") {
    const priority = Math.min(...eligible.map((target) => target.priority ?? 0));
    return eligible.find((target) => (target.priority ?? 0) === priority);
  }
  const row = excludeInvocationId === undefined
    ? db.prepare("SELECT COUNT(*) AS count FROM invocations WHERE route_id = ? AND route_generation = ?").get(route.routeId, route.generation)
    : db.prepare("SELECT COUNT(*) AS count FROM invocations WHERE route_id = ? AND route_generation = ? AND invocation_id <> ?").get(route.routeId, route.generation, excludeInvocationId);
  const count = isRow(row) && Object.prototype.toString.call(row.count) === "[object Number]" ? Number(row.count) : 0;
  if (route.policy.strategy === "weighted_round_robin") {
    const total = eligible.reduce((sum, target) => sum + BigInt(target.weight ?? 1), 0n);
    let offset = BigInt(count) % total;
    for (const target of eligible) { offset -= BigInt(target.weight ?? 1); if (offset < 0n) return target; }
  }
  return eligible[count % eligible.length];
};
