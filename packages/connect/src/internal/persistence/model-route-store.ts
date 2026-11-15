import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { ModelRouteFailoverV1, ModelRoutePolicyV1, ModelRouteTargetV1, ModelRouteV1 } from "../../contracts/types.js";

export interface ModelRouteGenerationRow extends ModelRouteV1 {
  readonly revision: number;
  readonly planId: string;
  readonly planDigest: string;
}
type Row = Readonly<Record<string, SQLOutputValue>>;
const isRow = (value: Row | null | undefined): value is Row => value !== undefined && value !== null && Object.prototype.toString.call(value) === "[object Object]";
const readText = (row: Row, name: string): string => { const value = stringValue(row[name]); if (value === undefined) throw new Error(`model route row has invalid ${name}`); return value; };
const readInteger = (row: Row, name: string): number => { const value = integerValue(row[name]); if (value === undefined) throw new Error(`model route row has invalid ${name}`); return value; };
type JsonRecord = { readonly [key: string]: Json | undefined };
type Json = string | number | boolean | null | readonly Json[] | JsonRecord;
type Value = Json | SQLOutputValue;
const object = (value: Json | undefined): value is JsonRecord => Object.prototype.toString.call(value) === "[object Object]";
const stringValue = (value: Value | undefined): string | undefined => Object.prototype.toString.call(value) === "[object String]" && String(value).length > 0 ? String(value) : undefined;
const integerValue = (value: Value | undefined): number | undefined => Object.prototype.toString.call(value) === "[object Number]" && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
const parseJson = (value: string): Json | undefined => {
  try {
    // SAFETY: JSON.parse is immediately constrained to the closed Json grammar below.
    const parsed = JSON.parse(value) as Json;
    const tag = Object.prototype.toString.call(parsed);
    if (parsed === null || tag === "[object String]" || tag === "[object Number]" || tag === "[object Boolean]") return parsed;
    if (Array.isArray(parsed)) return parsed.every((item) => parseJson(JSON.stringify(item)) !== undefined) ? parsed : undefined;
    return object(parsed) && Object.values(parsed).every((item) => item === undefined || parseJson(JSON.stringify(item)) !== undefined) ? parsed : undefined;
  } catch { return undefined; }
};
const readJson = (row: Row, name: string): Json => { const raw = stringValue(row[name]); const parsed = raw === undefined ? undefined : parseJson(raw); if (parsed === undefined) throw new Error(`model route row has invalid ${name}`); return parsed; };
const weightOk = (value: number | undefined): boolean => value === undefined || Number.isSafeInteger(value) && value >= 1 && value <= 1_000_000;
const priorityOk = (value: number | undefined): boolean => value === undefined || Number.isSafeInteger(value) && value >= 0;
const routeStrategy = (value: string | undefined): ModelRoutePolicyV1["strategy"] | undefined => value === "direct" || value === "round_robin" || value === "weighted_round_robin" || value === "fill_first" ? value : undefined;
const substitution = (value: string | undefined): ModelRoutePolicyV1["substitution"] | undefined => value === "exact_model" || value === "explicit" ? value : undefined;
export const validateModelRouteTarget = (target: ModelRouteTargetV1): boolean => target.schema === "ModelRouteTargetV1" && target.connectionId.length > 0 && target.connectionId.length <= 128 && target.connectionId.trim() === target.connectionId && Number.isSafeInteger(target.connectionGeneration) && target.connectionGeneration >= 1 && target.upstreamModelId.length > 0 && target.upstreamModelId.length <= 256 && target.label.length > 0 && target.label.length <= 128 && weightOk(target.weight) && priorityOk(target.priority);
export const failoverStatuses: readonly number[] = [408, 429, 500, 502, 503, 504, 529];
const validFailover = (failover: ModelRouteFailoverV1): boolean => failover.statuses.length > 0 && new Set(failover.statuses).size === failover.statuses.length && failover.statuses.every((status) => failoverStatuses.includes(status)) && (failover.cooldownSeconds === undefined || Number.isSafeInteger(failover.cooldownSeconds) && failover.cooldownSeconds >= 1 && failover.cooldownSeconds <= 3600);
/** Reads a failover rule from untrusted input; undefined when it is not one. */
export const parseModelRouteFailover = (value: unknown): ModelRouteFailoverV1 | undefined => {
  if (Object.prototype.toString.call(value) !== "[object Object]") return undefined;
  const { statuses, cooldownSeconds, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || !Array.isArray(statuses) || !statuses.every((status) => Number.isSafeInteger(status)) || cooldownSeconds !== undefined && !Number.isSafeInteger(cooldownSeconds)) return undefined;
  const failover: ModelRouteFailoverV1 = cooldownSeconds === undefined ? { statuses: [...statuses as number[]] } : { statuses: [...statuses as number[]], cooldownSeconds: cooldownSeconds as number };
  return validFailover(failover) ? failover : undefined;
};
export const validateModelRoutePolicy = (policy: ModelRoutePolicyV1): boolean => policy.schema === "ModelRoutePolicyV1" && ["direct", "round_robin", "weighted_round_robin", "fill_first"].includes(policy.strategy) && Number.isSafeInteger(policy.maxPhysicalAttempts) && policy.maxPhysicalAttempts >= 1 && policy.maxPhysicalAttempts <= 16 && ["exact_model", "explicit"].includes(policy.substitution) && (policy.affinity === undefined || Number.isSafeInteger(policy.affinity.ttlSeconds) && policy.affinity.ttlSeconds >= 1 && policy.affinity.ttlSeconds <= 86400) && (policy.failover === undefined || validFailover(policy.failover));
export const validateModelRouteDefinition = (modelId: string, targets: readonly ModelRouteTargetV1[], policy: ModelRoutePolicyV1): boolean => {
  if (modelId.length === 0 || modelId.length > 256 || targets.length === 0 || targets.length > 64 || !validateModelRoutePolicy(policy) || !targets.every(validateModelRouteTarget)) return false;
  const unique = new Set(targets.map((target) => `${target.connectionId}\u0000${target.connectionGeneration}\u0000${target.upstreamModelId}`));
  return unique.size === targets.length && (policy.strategy !== "direct" || targets.length === 1) && (policy.strategy !== "weighted_round_robin" || targets.every((target) => target.weight !== undefined)) && (policy.strategy !== "fill_first" || targets.every((target) => target.priority !== undefined)) && (policy.substitution !== "exact_model" || targets.every((target) => target.upstreamModelId === targets[0]?.upstreamModelId));
};
const targetFrom = (value: Json): ModelRouteTargetV1 => {
  if (!object(value)) throw new Error("model route has invalid target");
  const connectionId = stringValue(value.connectionId); const connectionGeneration = integerValue(value.connectionGeneration); const upstreamModelId = stringValue(value.upstreamModelId); const label = stringValue(value.label);
  const weight = value.weight === undefined ? undefined : integerValue(value.weight); const priority = value.priority === undefined ? undefined : integerValue(value.priority);
  if (stringValue(value.schema) !== "ModelRouteTargetV1" || connectionId === undefined || connectionGeneration === undefined || upstreamModelId === undefined || label === undefined || value.weight !== undefined && weight === undefined || value.priority !== undefined && priority === undefined) throw new Error("model route has invalid target");
  let target: ModelRouteTargetV1 = { schema: "ModelRouteTargetV1", connectionId, connectionGeneration, upstreamModelId, label };
  if (weight !== undefined) target = { ...target, weight };
  if (priority !== undefined) target = { ...target, priority };
  if (!validateModelRouteTarget(target)) throw new Error("model route has invalid target");
  return target;
};
const policyFrom = (value: Json): ModelRoutePolicyV1 => {
  if (!object(value)) throw new Error("model route has invalid policy");
  const strategy = routeStrategy(stringValue(value.strategy)); const maxPhysicalAttempts = integerValue(value.maxPhysicalAttempts); const selectedSubstitution = substitution(stringValue(value.substitution)); const affinity = value.affinity;
  if (stringValue(value.schema) !== "ModelRoutePolicyV1" || strategy === undefined || maxPhysicalAttempts === undefined || selectedSubstitution === undefined) throw new Error("model route has invalid policy");
  let result: ModelRoutePolicyV1 = { schema: "ModelRoutePolicyV1", strategy, maxPhysicalAttempts, substitution: selectedSubstitution };
  if (affinity !== undefined) {
    if (!object(affinity) || (affinity.enabled !== true && affinity.enabled !== false) || integerValue(affinity.ttlSeconds) === undefined) throw new Error("model route has invalid affinity");
    result = { ...result, affinity: { enabled: affinity.enabled, ttlSeconds: integerValue(affinity.ttlSeconds)! } };
  }
  if (value.failover !== undefined) {
    const failover = parseModelRouteFailover(value.failover);
    if (failover === undefined) throw new Error("model route has invalid failover");
    result = { ...result, failover };
  }
  if (!validateModelRoutePolicy(result)) throw new Error("model route has invalid policy");
  return result;
};
const hasExactly = (value: JsonRecord, names: readonly string[]): boolean => {
  const keys = Object.keys(value);
  return keys.length === names.length && names.every((name) => Object.prototype.hasOwnProperty.call(value, name));
};
const legacyDefault = (raw: Row, targetsValue: Json, policyValue: Json): { readonly targets: readonly ModelRouteTargetV1[]; readonly policy: ModelRoutePolicyV1 } | undefined => {
  if (readText(raw, "route_id") !== "default" || !object(policyValue) || stringValue(policyValue.schema) !== "DefaultModelRoutePolicyV1" || stringValue(policyValue.strategy) !== "owner_selected" || !hasExactly(policyValue, ["schema", "strategy"])) return undefined;
  if (!Array.isArray(targetsValue) || targetsValue.length !== 1 || !object(targetsValue[0]) || !hasExactly(targetsValue[0], ["connectionId", "connectionGeneration", "modelKey"])) throw new Error("model route has invalid legacy default target");
  const value = targetsValue[0];
  const connectionId = stringValue(value.connectionId); const connectionGeneration = integerValue(value.connectionGeneration); const modelKey = stringValue(value.modelKey); const modelId = readText(raw, "model_id");
  if (connectionId === undefined || connectionGeneration === undefined || connectionGeneration < 1 || modelKey === undefined || modelKey !== modelId) throw new Error("model route has invalid legacy default target");
  const target: ModelRouteTargetV1 = { schema: "ModelRouteTargetV1", connectionId, connectionGeneration, upstreamModelId: modelKey, label: "Default model" };
  const policy: ModelRoutePolicyV1 = { schema: "ModelRoutePolicyV1", strategy: "direct", maxPhysicalAttempts: 1, substitution: "exact_model" };
  if (!validateModelRouteDefinition(modelId, [target], policy)) throw new Error("model route has invalid legacy default target");
  return { targets: [target], policy };
};
const columns = "route_id, generation, revision, label, model_id, targets_json, policy_json, lifecycle_state, plan_id, plan_digest, created_at";
const fromRow = (raw: Row): ModelRouteGenerationRow => {
  const lifecycleState = readText(raw, "lifecycle_state"); const targetsValue = readJson(raw, "targets_json"); const policyValue = readJson(raw, "policy_json"); const legacy = legacyDefault(raw, targetsValue, policyValue); const normalTargets = legacy === undefined ? Array.isArray(targetsValue) ? targetsValue.map(targetFrom) : undefined : undefined; const targets = legacy?.targets ?? normalTargets;
  if (targets === undefined) throw new Error("model route row has invalid state");
  const policy = legacy?.policy ?? policyFrom(policyValue);
  if (lifecycleState !== "active" && lifecycleState !== "tombstoned") throw new Error("model route row has invalid state");
  const result: ModelRouteGenerationRow = { schema: "ModelRouteV1", routeId: readText(raw, "route_id"), generation: readInteger(raw, "generation"), revision: readInteger(raw, "revision"), label: readText(raw, "label"), modelId: readText(raw, "model_id"), targets, policy, lifecycleState, planId: readText(raw, "plan_id"), planDigest: readText(raw, "plan_digest") };
  if (!validateModelRouteDefinition(result.modelId, result.targets, result.policy)) throw new Error("model route row has invalid definition");
  return result;
};
export const listModelRouteGenerations = (db: DatabaseSync): readonly ModelRouteGenerationRow[] => db.prepare(`SELECT ${columns} FROM model_route_generations ORDER BY route_id, generation`).all().map((row) => fromRow(row));
export const listCurrentModelRoutes = (db: DatabaseSync): readonly ModelRouteGenerationRow[] => { const latest = new Map<string, ModelRouteGenerationRow>(); for (const row of listModelRouteGenerations(db)) latest.set(row.routeId, row); return [...latest.values()].filter((row) => row.lifecycleState === "active"); };
const find = (db: DatabaseSync, clause: string, ...args: readonly (string | number)[]): ModelRouteGenerationRow | undefined => { const raw = db.prepare(`SELECT ${columns} FROM model_route_generations WHERE ${clause}`).get(...args); return isRow(raw) ? fromRow(raw) : undefined; };
export const findModelRouteGeneration = (db: DatabaseSync, routeId: string, generation: number): ModelRouteGenerationRow | undefined => find(db, "route_id = ? AND generation = ?", routeId, generation);
export const findCurrentModelRoute = (db: DatabaseSync, routeId: string): ModelRouteGenerationRow | undefined => { const route = find(db, "route_id = ? ORDER BY generation DESC LIMIT 1", routeId); return route?.lifecycleState === "active" ? route : undefined; };
export const findLatestModelRoute = (db: DatabaseSync, routeId: string): ModelRouteGenerationRow | undefined => find(db, "route_id = ? ORDER BY generation DESC LIMIT 1", routeId);
export const findModelRouteByPlan = (db: DatabaseSync, planId: string): ModelRouteGenerationRow | undefined => find(db, "plan_id = ?", planId);
/** The generation a route for this model may write next, or undefined when the route was removed, names another model, or another route already serves the model. */
export const nextModelRouteGeneration = (db: DatabaseSync, routeId: string, modelId: string): number | undefined => {
  const prior = findLatestModelRoute(db, routeId);
  if (prior?.lifecycleState === "tombstoned" || prior !== undefined && prior.modelId !== modelId || listCurrentModelRoutes(db).some((route) => route.routeId !== routeId && route.modelId === modelId)) return undefined;
  return (prior?.generation ?? 0) + 1;
};
export const insertModelRouteGeneration = (db: DatabaseSync, row: Omit<ModelRouteGenerationRow, "lifecycleState"> & { readonly lifecycleState?: "active" | "tombstoned" }, at: string): void => {
  if (!Number.isSafeInteger(row.generation) || row.generation < 1 || !Number.isSafeInteger(row.revision) || row.revision < 1 || row.lifecycleState === "active" && !validateModelRouteDefinition(row.modelId, row.targets, row.policy)) throw new Error("connectd refused an invalid model route");
  db.prepare(`INSERT INTO model_route_generations (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(row.routeId, row.generation, row.revision, row.label, row.modelId, JSON.stringify(row.targets), JSON.stringify(row.policy), row.lifecycleState ?? "active", row.planId, row.planDigest, at);
};

export interface DefaultModelRoute { readonly connectionId: string; readonly connectionGeneration: number; readonly modelKey: string }
export const readDefaultModelRoute = (db: DatabaseSync): DefaultModelRoute | undefined => {
  const route = listCurrentModelRoutes(db).find((candidate) => candidate.routeId === "default" && candidate.policy.strategy === "direct" && candidate.targets.length === 1);
  const target = route?.targets[0];
  return route === undefined || target === undefined ? undefined : { connectionId: target.connectionId, connectionGeneration: target.connectionGeneration, modelKey: target.upstreamModelId };
};
export const writeDefaultModelRoute = (db: DatabaseSync, route: DefaultModelRoute & { readonly revision: number; readonly planId: string; readonly planDigest: string }, at: string): void => {
  const prior = listModelRouteGenerations(db).filter((candidate) => candidate.routeId === "default").at(-1);
  insertModelRouteGeneration(db, { schema: "ModelRouteV1", routeId: "default", generation: (prior?.generation ?? 0) + 1, revision: route.revision, label: "Default model", modelId: route.modelKey, targets: [{ schema: "ModelRouteTargetV1", connectionId: route.connectionId, connectionGeneration: route.connectionGeneration, upstreamModelId: route.modelKey, label: "Default model" }], policy: { schema: "ModelRoutePolicyV1", strategy: "direct", maxPhysicalAttempts: 1, substitution: "exact_model" }, planId: route.planId, planDigest: route.planDigest }, at);
};
