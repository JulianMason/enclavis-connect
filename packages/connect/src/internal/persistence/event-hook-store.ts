import type { DatabaseSync } from "node:sqlite";
import { durableLifecycle, type Transitions } from "./durable-lifecycle.js";

/*
 * The one writer of event_hooks and event_deliveries. An address is on,
 * paused or removed; removing it fails what still waits to go there in the
 * same write. A delivery waits until a try settles it, and a try settles it
 * only while it still waits with the attempts the try read, so a removal
 * during a send keeps its ending. A delivery a stopped Connect left in flight
 * still waits, and is sent again with the same webhook-id.
 */
type HookState = "on" | "paused" | "removed";
const hookTransitions = {
  pause: [["on", "paused"], ["paused", "paused"]],
  resume: [["paused", "on"], ["on", "on"]],
  remove: [["on", "removed"], ["paused", "removed"]],
} as const satisfies Transitions<HookState, string>;
const hooks = durableLifecycle<HookState, keyof typeof hookTransitions>({ table: "event_hooks", key: "hook_id", state: "status", noun: "an event address", transitions: hookTransitions });

type DeliveryState = "waiting" | "delivered" | "failed";
const deliveryTransitions = {
  settle: [["waiting", "delivered"], ["waiting", "waiting"], ["waiting", "failed"]],
  end: [["waiting", "failed"]],
} as const satisfies Transitions<DeliveryState, string>;
const deliveries = durableLifecycle<DeliveryState, keyof typeof deliveryTransitions>({ table: "event_deliveries", key: "delivery_id", state: "status", noun: "an event delivery", transitions: deliveryTransitions });

/** A new address, on; a harness's subscription also names its harness and when it ends. */
export const addEventHook = (database: DatabaseSync, hookId: string, address: string, eventsJson: string, at: string, agentId: string | null = null, expiresAt: string | null = null): void => {
  database.prepare("INSERT INTO event_hooks (hook_id, address, events_json, status, created_at, updated_at, agent_id, expires_at) VALUES (?, ?, ?, 'on', ?, ?, ?, ?)").run(hookId, address, eventsJson, at, at, agentId, expiresAt);
};
export const renewSubscription = (database: DatabaseSync, hookId: string, expiresAt: string, at: string): void => {
  database.prepare("UPDATE event_hooks SET expires_at = ?, updated_at = ? WHERE hook_id = ?").run(expiresAt, at, hookId);
};
export const moveEventHook = (database: DatabaseSync, hookId: string, cause: "pause" | "resume", at: string): boolean =>
  hooks.move(database, cause, hookTransitions[cause].map(([from]) => from), cause === "pause" ? "paused" : "on", "updated_at = ?", "hook_id = ?", at, hookId).length === 1;
/** Removes the address and fails what still waits to go there; false when it was already removed. */
export const removeEventHook = (database: DatabaseSync, hookId: string, why: string, at: string): boolean => {
  database.exec("SAVEPOINT remove_event_hook");
  try {
    const removed = hooks.move(database, "remove", ["on", "paused"], "removed", "updated_at = ?", "hook_id = ?", at, hookId).length === 1;
    if (removed) deliveries.move(database, "end", ["waiting"], "failed", "error = ?, next_try_at = NULL, updated_at = ?", "hook_id = ?", why, at, hookId);
    database.exec("RELEASE remove_event_hook");
    return removed;
  } catch (error) { database.exec("ROLLBACK TO remove_event_hook"); database.exec("RELEASE remove_event_hook"); throw error; }
};

/** Queues one event for one address once; true when it is new. */
export const addDelivery = (database: DatabaseSync, hookId: string, eventId: string, name: string, body: string, at: string): boolean =>
  database.prepare("INSERT INTO event_deliveries (hook_id, event_id, name, body, status, attempts, next_try_at, response_status, error, created_at, updated_at) VALUES (?, ?, ?, ?, 'waiting', 0, ?, NULL, NULL, ?, ?) ON CONFLICT DO NOTHING").run(hookId, eventId, name, body, at, at, at).changes === 1;

/*
 * Deliveries leave waiting and never come back, and new ones take a higher id, so
 * the oldest waiting id is a floor below which nothing is due.
 * ponytail: a delivery that waits for a long time (a paused address) holds the floor down;
 * a partial index on next_try_at WHERE status = 'waiting' makes the due read cheap at any age.
 */
export const waitingFloor = (database: DatabaseSync, floor: number): number => {
  const first = database.prepare("SELECT delivery_id FROM event_deliveries WHERE delivery_id >= ? AND status = 'waiting' ORDER BY delivery_id LIMIT 1").get(floor) as { delivery_id: number } | undefined;
  return first?.delivery_id ?? (database.prepare("SELECT IFNULL(MAX(delivery_id), 0) + 1 AS next FROM event_deliveries").get() as { next: number }).next;
};
export type DueDelivery = { readonly delivery_id: number; readonly hook_id: string; readonly event_id: string; readonly body: string; readonly attempts: number; readonly address: string; readonly agent_id: string | null };
export const dueDeliveries = (database: DatabaseSync, floor: number, at: string): DueDelivery[] =>
  database.prepare("SELECT d.delivery_id, d.hook_id, d.event_id, d.body, d.attempts, h.address, h.agent_id FROM event_deliveries d JOIN event_hooks h ON h.hook_id = d.hook_id WHERE d.delivery_id >= ? AND d.status = 'waiting' AND h.status = 'on' AND (h.expires_at IS NULL OR h.expires_at > ?) AND d.next_try_at <= ? ORDER BY d.delivery_id LIMIT 20").all(floor, at, at) as DueDelivery[];
/** Settles the try of a delivery read with `attempts`; false when something else settled or ended it first. */
export const settleDelivery = (database: DatabaseSync, delivery: DueDelivery, to: DeliveryState, responseStatus: number | null, error: string | null, nextTryAt: string | null, at: string): boolean =>
  deliveries.move(database, "settle", ["waiting"], to, "attempts = ?, response_status = ?, error = ?, next_try_at = ?, updated_at = ?", "delivery_id = ? AND attempts = ?", delivery.attempts + 1, responseStatus, error, nextTryAt, at, delivery.delivery_id, delivery.attempts).length === 1;
