import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { WebhookProvider } from "../../catalogue/webhook-signatures.js";
import { durableLifecycle, type Transitions } from "./durable-lifecycle.js";

/*
 * The one writer of webhook_routes. A route's hook at its provider moves
 * through setup_state with the row's other setup columns:
 * none (no connection), registering (a connection, no hook, no state: a set up
 * waits at the provider), registered, retrying with a hook (the address moved),
 * remaking (retrying with no hook: hooks the provider made may still send to the
 * address), and failed. Each write after a provider call is a compare and swap
 * on the route as it was read, so a lost write leaves the newer change in place.
 */
export type WebhookRoute = {
  readonly scheduleId: string; readonly routeId: string; readonly publicUrl: string; readonly provider: WebhookProvider;
  readonly setupConnection?: string; readonly setupTarget?: string; readonly setupHook?: string;
  readonly setupState?: "registered" | "retrying" | "failed"; readonly setupSaid?: string; readonly setupTries: number; readonly setupNextAt?: string;
};
type SetupState = NonNullable<WebhookRoute["setupState"]> | null;
type RouteRow = { schedule_id: string; route_id: string; public_url: string; provider: WebhookProvider; setup_connection: string | null; setup_target: string | null; setup_hook: string | null; setup_state: SetupState; setup_said: string | null; setup_tries: number; setup_next_at: string | null };
const routeOfRow = (row: RouteRow | undefined): WebhookRoute | undefined => row === undefined ? undefined : {
  scheduleId: row.schedule_id, routeId: row.route_id, publicUrl: row.public_url, provider: row.provider, setupTries: row.setup_tries,
  ...(row.setup_connection === null ? {} : { setupConnection: row.setup_connection }), ...(row.setup_target === null ? {} : { setupTarget: row.setup_target }),
  ...(row.setup_hook === null ? {} : { setupHook: row.setup_hook }), ...(row.setup_state === null ? {} : { setupState: row.setup_state }),
  ...(row.setup_said === null ? {} : { setupSaid: row.setup_said }), ...(row.setup_next_at === null ? {} : { setupNextAt: row.setup_next_at }),
};
export const routeOfSchedule = (database: DatabaseSync, scheduleId: string): WebhookRoute | undefined => routeOfRow(database.prepare("SELECT * FROM webhook_routes WHERE schedule_id = ?").get(scheduleId) as RouteRow | undefined);
export const routeById = (database: DatabaseSync, routeId: string): WebhookRoute | undefined => routeOfRow(database.prepare("SELECT * FROM webhook_routes WHERE route_id = ?").get(routeId) as RouteRow | undefined);
export const allRoutes = (database: DatabaseSync): WebhookRoute[] => (database.prepare("SELECT * FROM webhook_routes ORDER BY created_at").all() as RouteRow[]).map((row) => routeOfRow(row)!);

/** Keeps a new address only while its trigger is still a live one and has none yet. */
export const saveRoute = (database: DatabaseSync, scheduleId: string, routeId: string, publicUrl: string, provider: WebhookProvider): boolean =>
  database.prepare("INSERT INTO webhook_routes (schedule_id, route_id, public_url, provider, created_at) SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM schedules WHERE schedule_id = ? AND status NOT IN ('removed', 'declined')) ON CONFLICT DO NOTHING")
    .run(scheduleId, routeId, publicUrl, provider, new Date().toISOString(), scheduleId).changes === 1;
export const setRouteProvider = (database: DatabaseSync, scheduleId: string, routeId: string, provider: WebhookProvider): boolean =>
  database.prepare("UPDATE webhook_routes SET provider = ? WHERE schedule_id = ? AND route_id = ?").run(provider, scheduleId, routeId).changes === 1;
/** Forgets the route as it was read; a hook made for it since keeps the row until that hook is taken away. */
export const dropRoute = (database: DatabaseSync, route: WebhookRoute): boolean =>
  database.prepare("DELETE FROM webhook_routes WHERE schedule_id = ? AND route_id = ? AND setup_hook IS ?").run(route.scheduleId, route.routeId, route.setupHook ?? null).changes === 1;
/** After a new sign in, every route is made again: Enclavis sends a route's calls only to the sign in that made it. */
export const markRoutesRemake = (database: DatabaseSync): void => { database.prepare("UPDATE webhook_routes SET remake = 1").run(); };
export const routesToRemake = (database: DatabaseSync): { readonly scheduleId: string; readonly routeId: string; readonly tool: string; readonly provider: WebhookProvider }[] =>
  database.prepare("SELECT r.schedule_id AS scheduleId, r.route_id AS routeId, s.tool_name AS tool, r.provider AS provider FROM webhook_routes r JOIN schedules s USING (schedule_id) WHERE r.remake = 1 ORDER BY r.created_at").all() as never;

const transitions = {
  begin: [[null, null], ["retrying", null], ["failed", null]],
  register: [[null, "registered"], ["retrying", "registered"]],
  check: [["registered", "registered"]],
  lose: [["registered", "retrying"], ["retrying", "retrying"]],
  retry: [["retrying", "retrying"], ["retrying", "failed"]],
  clear: [[null, null], ["registered", null], ["retrying", null], ["failed", null]],
  move: [["registered", "retrying"], ["retrying", "retrying"], ["failed", "retrying"]],
  recover: [[null, "retrying"]],
} as const satisfies Transitions<SetupState, string>;
export type SetupCause = keyof typeof transitions;
const lifecycle = durableLifecycle<SetupState, SetupCause>({ table: "webhook_routes", key: "schedule_id", state: "setup_state", noun: "a webhook hook", transitions });

type SetupFields = { readonly connection?: string | null; readonly target?: string | null; readonly hook?: string | null; readonly said?: string | null; readonly tries?: number; readonly next?: number | null };
const COLUMNS: Readonly<Record<keyof SetupFields, string>> = { connection: "setup_connection", target: "setup_target", hook: "setup_hook", said: "setup_said", tries: "setup_tries", next: "setup_next_at" };
export const CLEARED: SetupFields = { connection: null, target: null, hook: null, said: null, tries: 0, next: null };
const same = "schedule_id = ? AND public_url = ? AND setup_hook IS ? AND setup_connection IS ? AND setup_target IS ? AND setup_tries = ?";
const sameParams = (route: WebhookRoute): SQLInputValue[] => [route.scheduleId, route.publicUrl, route.setupHook ?? null, route.setupConnection ?? null, route.setupTarget ?? null, route.setupTries];

/** Whether the route's setup is still as it was read. */
export const setupHeld = (database: DatabaseSync, route: WebhookRoute): boolean =>
  database.prepare(`SELECT 1 FROM webhook_routes WHERE ${same} AND setup_state IS ?`).get(...sameParams(route), route.setupState ?? null) !== undefined;
/** Moves the route's setup from the state it was read in, only if nothing changed since. */
export const moveSetup = (database: DatabaseSync, route: WebhookRoute, cause: SetupCause, to: SetupState, fields: SetupFields = {}): boolean => {
  const given = (Object.keys(COLUMNS) as (keyof SetupFields)[]).filter((name) => fields[name] !== undefined);
  const value = (name: keyof SetupFields): SQLInputValue => {
    const field = fields[name]!;
    return name === "next" && typeof field === "number" ? new Date(field).toISOString() : name === "said" && typeof field === "string" ? field.slice(0, 600) : field;
  };
  return lifecycle.move(database, cause, [route.setupState ?? null], to, given.map((name) => `${COLUMNS[name]} = ?`).join(", "), same, ...given.map(value), ...sameParams(route)).length === 1;
};

/** A set up a stopped Connect left waiting at the provider is finished by the next check, which first takes away what the provider made for the address. */
export const recoverSetups = (database: DatabaseSync): void => {
  lifecycle.move(database, "recover", [null], "retrying", "setup_next_at = NULL", "setup_connection IS NOT NULL AND setup_hook IS NULL");
};

/** The new address replaces the one read; a hook registered at the provider is registered again for it. */
export const movedRoute = (database: DatabaseSync, scheduleId: string, fromRouteId: string, routeId: string, publicUrl: string): boolean => {
  const at = new Date().toISOString();
  database.exec("SAVEPOINT moved_route");
  try {
    const hooked = lifecycle.move(database, "move", ["registered", "retrying", "failed"], "retrying", "route_id = ?, public_url = ?, remake = 0, setup_tries = 0, setup_next_at = ?", "schedule_id = ? AND route_id = ? AND setup_hook IS NOT NULL", routeId, publicUrl, at, scheduleId, fromRouteId).length;
    const plain = database.prepare("UPDATE webhook_routes SET route_id = ?, public_url = ?, remake = 0, setup_tries = 0 WHERE schedule_id = ? AND route_id = ? AND setup_hook IS NULL").run(routeId, publicUrl, scheduleId, fromRouteId).changes;
    database.exec("RELEASE moved_route");
    return hooked + Number(plain) === 1;
  } catch (error) { database.exec("ROLLBACK TO moved_route"); database.exec("RELEASE moved_route"); throw error; }
};
