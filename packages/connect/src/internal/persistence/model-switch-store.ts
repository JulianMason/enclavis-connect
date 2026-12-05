import type { DatabaseSync } from "node:sqlite";
import type { ModelRouteGenerationRow } from "./model-route-store.js";
import { listCurrentModelRoutes, readDefaultModelRoute, validateModelRouteDefinition } from "./model-route-store.js";
import { nextAuthorityRevision } from "./authority-revision.js";

/**
 * The owner's switch on each model a connection lists.
 *
 * Only a model switched off has a row, keyed by connection and model rather
 * than by catalogue generation, so the five minute refresh that rewrites the
 * catalogue leaves every switch where the owner put it and a newly listed
 * model starts on. Removing the connection removes its rows.
 */
/* A provider the owner removed is off for its undo window, though nothing of it is gone yet. */
export const isOnSql = (alias: string): string =>
  `NOT EXISTS (SELECT 1 FROM models_switched_off WHERE models_switched_off.connection_id = ${alias}.connection_id AND models_switched_off.operation_key = ${alias}.operation_key)`
  + ` AND NOT EXISTS (SELECT 1 FROM held_removals WHERE held_removals.kind = 'provider' AND held_removals.item_id = ${alias}.connection_id)`;

export const modelIsOn = (db: DatabaseSync, connectionId: string, operationKey: string): boolean =>
  db.prepare("SELECT 1 AS off FROM models_switched_off WHERE connection_id = ? AND operation_key = ? UNION ALL SELECT 1 AS off FROM held_removals WHERE kind = 'provider' AND item_id = ?").get(connectionId, operationKey, connectionId) === undefined;

export const forgetModelSwitches = (db: DatabaseSync, connectionId: string): void => {
  db.prepare("DELETE FROM models_switched_off WHERE connection_id = ?").run(connectionId);
};

export interface ModelSwitchV1 { readonly connectionId: string; readonly operationKey?: string; readonly enabled: boolean }

/** A plain words answer for a model switch the owner asked for; one model, or every model of one connection. */
export const switchModels = (db: DatabaseSync, asked: ModelSwitchV1, at: string): { readonly status: number; readonly body: string } => {
  const live = db.prepare("SELECT generation FROM model_connections WHERE connection_id = ? AND lifecycle_state NOT IN ('staging', 'disconnected')").get(asked.connectionId) as { generation?: number } | undefined;
  if (live?.generation === undefined) return { status: 404, body: JSON.stringify({ error: "not_found" }) };
  const listed = (db.prepare("SELECT operation_key FROM model_catalogue WHERE connection_id = ? AND connection_generation = ?").all(asked.connectionId, live.generation) as Array<{ operation_key: string }>).map((row) => row.operation_key);
  const keys = asked.operationKey === undefined ? listed : listed.filter((key) => key === asked.operationKey);
  if (keys.length === 0) return { status: 404, body: JSON.stringify({ error: "not_found" }) };
  db.exec("BEGIN IMMEDIATE");
  try {
    const write = asked.enabled
      ? db.prepare("DELETE FROM models_switched_off WHERE connection_id = ? AND operation_key = ?")
      : db.prepare("INSERT INTO models_switched_off (connection_id, operation_key, switched_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING");
    for (const key of keys) asked.enabled ? write.run(asked.connectionId, key) : write.run(asked.connectionId, key, at);
    // Readers of the catalogue see it move, and a plan read before the switch is stale.
    db.prepare("UPDATE model_connections SET revision = ?, updated_at = ? WHERE connection_id = ?").run(nextAuthorityRevision(db), at, asked.connectionId);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  return { status: 200, body: JSON.stringify({ schema: "ModelSwitchResultV1", connectionId: asked.connectionId, enabled: asked.enabled, changed: keys.length }) };
};

/**
 * Every model a connection lists is callable while it is on. A model with no
 * route of its own is sent straight to a connection that lists it, the
 * default model's connection first. The route is worked out the same way at
 * the door and at admission, so both read one answer.
 */
export const catalogueRouteId = "connect:catalogue";
const catalogueRoute = (db: DatabaseSync, modelId: string): ModelRouteGenerationRow | undefined => {
  const preferred = readDefaultModelRoute(db)?.connectionId;
  const rows = (db.prepare(
    "SELECT model_catalogue.connection_id, model_catalogue.connection_generation, model_connections.revision FROM model_catalogue JOIN model_connections"
    + " ON model_connections.connection_id = model_catalogue.connection_id AND model_connections.generation = model_catalogue.connection_generation"
    + ` WHERE model_connections.lifecycle_state = 'connected' AND model_connections.enabled = 1 AND model_catalogue.operation_key = ? AND ${isOnSql("model_catalogue")}`
    + " ORDER BY model_catalogue.connection_id",
  ).all(modelId) as Array<{ connection_id: string; connection_generation: number; revision: number }>)
    .sort((a, b) => Number(b.connection_id === preferred) - Number(a.connection_id === preferred));
  // Only connections that can answer now are listed before the cut to 64, so
  // ones waiting on the owner never push a usable one off the end. The first
  // takes the call; one the provider limited or refused passes it to the next,
  // up to the most attempts a route may hold. Each may also pass it to its
  // connection's quota fallback model, so each counts twice.
  const targets = rows.slice(0, 64).map((row, priority) => ({ schema: "ModelRouteTargetV1" as const, connectionId: row.connection_id, connectionGeneration: Number(row.connection_generation), upstreamModelId: modelId, label: modelId.slice(0, 128), priority }));
  const policy = { schema: "ModelRoutePolicyV1" as const, strategy: "fill_first" as const, maxPhysicalAttempts: Math.max(1, Math.min(targets.length * 2, 16)), substitution: "exact_model" as const };
  if (targets.length === 0 || !validateModelRouteDefinition(modelId, targets, policy)) return undefined;
  return { schema: "ModelRouteV1", routeId: catalogueRouteId, generation: 1, revision: Math.max(1, ...rows.map((row) => Number(row.revision))), label: modelId.slice(0, 128), modelId, targets, policy, lifecycleState: "active", planId: catalogueRouteId, planDigest: "0".repeat(64) };
};

/** True when Connect lists this model and the owner switched off every copy of it. */
const switchedOff = (db: DatabaseSync, modelId: string): boolean =>
  db.prepare(`SELECT 1 AS listed FROM model_catalogue JOIN model_connections ON model_connections.connection_id = model_catalogue.connection_id AND model_connections.generation = model_catalogue.connection_generation WHERE model_connections.lifecycle_state = 'connected' AND model_connections.enabled = 1 AND model_catalogue.operation_key = ?`).get(modelId) !== undefined
  && catalogueRoute(db, modelId) === undefined;

/**
 * The route a call to this model takes, or "off" when the owner switched it off.
 * A route the owner named comes first. The old default route is only the way
 * to a model no connection lists, since every listed model now has its own way.
 * A named route is read before the catalogue's switch, since it may send this
 * name to another model that is on. One whose every copy is switched off gives
 * way to a connection that still has the model on, or is off itself. The old
 * default route obeys the same switch, whatever state its connection is in.
 */
export const modelRouteFor = (db: DatabaseSync, modelId: string): ModelRouteGenerationRow | "off" | undefined => {
  const named = listCurrentModelRoutes(db).filter((route) => route.modelId === modelId);
  const own = named.find((route) => route.routeId !== "default");
  if (own === undefined && switchedOff(db, modelId)) return "off";
  const route = own ?? catalogueRoute(db, modelId) ?? named[0];
  if (route === undefined || route.routeId === catalogueRouteId) return route;
  return route.targets.some((target) => modelIsOn(db, target.connectionId, target.upstreamModelId)) ? route : catalogueRoute(db, modelId) ?? "off";
};

/** The same route again, by the id the door gave it. */
export const currentModelRoute = (db: DatabaseSync, routeId: string, modelId: string): ModelRouteGenerationRow | undefined => {
  const named = listCurrentModelRoutes(db).find((route) => route.routeId === routeId);
  if (named !== undefined && named.modelId === modelId) return named;
  return routeId === catalogueRouteId ? catalogueRoute(db, modelId) : named;
};

export const modelSwitchedOffText = "This model is turned off in Connect, so the call was not sent. Turn it on in Models, or use another model.";
