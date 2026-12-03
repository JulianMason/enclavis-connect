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

const routedCounts = new WeakMap<DatabaseSync, Map<string, number>>();
const routeKey = (route: ModelRouteGenerationRow): string => `${route.routeId}\u0000${route.generation}`;

/**
 * How many invocations this route generation has admitted. Counted from the table once per
 * start, then kept as admissions commit: the daemon's one connection is the only writer, and
 * only an admission gives an invocation its route.
 */
const routedCount = (db: DatabaseSync, route: ModelRouteGenerationRow): number => {
  let counts = routedCounts.get(db);
  if (counts === undefined) { counts = new Map(); routedCounts.set(db, counts); }
  const known = counts.get(routeKey(route));
  if (known !== undefined) return known;
  // SAFETY: SQLite COUNT(*) is an integer scalar; null remains invalid.
  const count = (db.prepare("SELECT COUNT(*) AS count FROM invocations WHERE route_id = ? AND route_generation = ?").get(route.routeId, route.generation) as { readonly count?: number | null } | undefined)?.count;
  if (count === undefined || count === null || !Number.isSafeInteger(count) || count < 0) throw new Error("connectd received an invalid model route invocation count");
  counts.set(routeKey(route), count);
  return count;
};

/** Called once an admission that gave an invocation this route has committed. */
export const noteModelRouteAdmission = (db: DatabaseSync, route: ModelRouteGenerationRow): void => {
  const counts = routedCounts.get(db);
  const known = counts?.get(routeKey(route));
  if (counts !== undefined && known !== undefined) counts.set(routeKey(route), known + 1);
};

/** Selects from an immutable route using durable invocation count, not a mutable cursor. A retry's own invocation is not counted. */
export const selectModelRouteTarget = (db: DatabaseSync, route: ModelRouteGenerationRow, isRetry: boolean, at: string, excludedTargets: ReadonlySet<string> | undefined, isEligible: (target: ModelRouteTargetV1, at: string) => boolean): ModelRouteTargetV1 | undefined => {
  const eligible = route.targets.filter((target) => !excludedTargets?.has(`${target.connectionId}\u0000${target.connectionGeneration}\u0000${target.upstreamModelId}`) && modelRouteTargetIsEligible(db, target, at, isEligible));
  if (eligible.length === 0) return undefined;
  if (route.policy.strategy === "direct") return eligible[0];
  if (route.policy.strategy === "fill_first") {
    const priority = Math.min(...eligible.map((target) => target.priority ?? 0));
    return eligible.find((target) => (target.priority ?? 0) === priority);
  }
  const count = routedCount(db, route) - (isRetry ? 1 : 0);
  if (route.policy.strategy === "weighted_round_robin") {
    const total = eligible.reduce((sum, target) => sum + BigInt(target.weight ?? 1), 0n);
    let offset = BigInt(count) % total;
    for (const target of eligible) { offset -= BigInt(target.weight ?? 1); if (offset < 0n) return target; }
  }
  return eligible[count % eligible.length];
};
