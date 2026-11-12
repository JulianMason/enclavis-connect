import type { DatabaseSync } from "node:sqlite";
import type { ModelRouteTargetV1 } from "../../contracts/types.js";
import type { ModelRouteGenerationRow } from "../persistence/model-route-store.js";
import { modelIsOn } from "../persistence/model-switch-store.js";

export const modelRouteTargetIsEligible = (db: DatabaseSync, target: ModelRouteTargetV1, at: string, isEligible: (target: ModelRouteTargetV1, at: string) => boolean): boolean => {
  const connection = db.prepare("SELECT model_key FROM model_connections WHERE connection_id = ? AND generation = ? AND lifecycle_state = 'connected' AND enabled = 1").get(target.connectionId, target.connectionGeneration);
  if (connection === undefined) return false;
  const modelMatches = connection.model_key === target.upstreamModelId;
  const catalogueMatches = db.prepare("SELECT operation_key FROM model_catalogue WHERE connection_id = ? AND connection_generation = ? AND operation_key = ?").get(target.connectionId, target.connectionGeneration, target.upstreamModelId) !== undefined;
  return (modelMatches || catalogueMatches) && modelIsOn(db, target.connectionId, target.upstreamModelId) && isEligible(target, at);
};

/** Selects from an immutable route using durable invocation count, not a mutable cursor. */
export const selectModelRouteTarget = (db: DatabaseSync, route: ModelRouteGenerationRow, excludeInvocationId: string | undefined, at: string, excludedTargets: ReadonlySet<string> | undefined, isEligible: (target: ModelRouteTargetV1, at: string) => boolean): ModelRouteTargetV1 | undefined => {
  const eligible = route.targets.filter((target) => !excludedTargets?.has(`${target.connectionId}\u0000${target.connectionGeneration}\u0000${target.upstreamModelId}`) && modelRouteTargetIsEligible(db, target, at, isEligible));
  if (eligible.length === 0) return undefined;
  if (route.policy.strategy === "direct") return eligible[0];
  if (route.policy.strategy === "fill_first") {
    const priority = Math.min(...eligible.map((target) => target.priority ?? 0));
    return eligible.find((target) => (target.priority ?? 0) === priority);
  }
  const row = excludeInvocationId === undefined
    ? db.prepare("SELECT COUNT(*) AS count FROM invocations WHERE route_id = ? AND route_generation = ?").get(route.routeId, route.generation)
    : db.prepare("SELECT COUNT(*) AS count FROM invocations WHERE route_id = ? AND route_generation = ? AND invocation_id <> ?").get(route.routeId, route.generation, excludeInvocationId);
  // SAFETY: SQLite COUNT(*) is an integer scalar; null remains invalid.
  const count = (row as { readonly count?: number | null } | undefined)?.count;
  if (count === undefined || count === null || !Number.isSafeInteger(count) || count < 0) throw new Error("connectd received an invalid model route invocation count");
  if (route.policy.strategy === "weighted_round_robin") {
    const total = eligible.reduce((sum, target) => sum + BigInt(target.weight ?? 1), 0n);
    let offset = BigInt(count) % total;
    for (const target of eligible) { offset -= BigInt(target.weight ?? 1); if (offset < 0n) return target; }
  }
  return eligible[count % eligible.length];
};
