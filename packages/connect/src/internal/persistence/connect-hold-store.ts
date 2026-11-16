import type { DatabaseSync } from "node:sqlite";
import type { HeldRemovalKindV1, HeldRemovalV1 } from "../../contracts/types.js";

/** The words every call refused while the owner has Connect paused carries. */
export const PAUSED_TEXT = "Connect is paused.";

export const connectPaused = (db: DatabaseSync): boolean =>
  (db.prepare("SELECT paused FROM connect_pause WHERE singleton = 1").get() as { paused?: number } | undefined)?.paused === 1;

export const setConnectPaused = (db: DatabaseSync, paused: boolean, at: string): void => {
  db.prepare("INSERT INTO connect_pause (singleton, paused, changed_at) VALUES (1, ?, ?) ON CONFLICT (singleton) DO UPDATE SET paused = excluded.paused, changed_at = excluded.changed_at").run(paused ? 1 : 0, at);
};

/** What the owner removed and can still undo. The removal itself runs once the window ends. */
export type HeldRemovalRow = HeldRemovalV1 & { readonly actionId: string; readonly input: Record<string, unknown> };

type Raw = { hold_id: string; kind: HeldRemovalKindV1; item_id: string; label: string; input_json: string; held_at: string; purge_at: string };
const row = (raw: Raw): HeldRemovalRow => {
  const stored = JSON.parse(raw.input_json) as { actionId: string; input: Record<string, unknown> };
  return { holdId: raw.hold_id, kind: raw.kind, itemId: raw.item_id, label: raw.label, heldAt: raw.held_at, purgeAt: raw.purge_at, actionId: stored.actionId, input: stored.input };
};

export const listHeldRemovals = (db: DatabaseSync): readonly HeldRemovalRow[] =>
  (db.prepare("SELECT hold_id, kind, item_id, label, input_json, held_at, purge_at FROM held_removals ORDER BY held_at").all() as Raw[]).map(row);

export const isHeld = (db: DatabaseSync, kind: HeldRemovalKindV1, itemId: string): boolean =>
  db.prepare("SELECT 1 AS held FROM held_removals WHERE kind = ? AND item_id = ?").get(kind, itemId) !== undefined;

/** One hold per item: holding it again keeps the first window. */
export const holdRemoval = (db: DatabaseSync, held: HeldRemovalRow): HeldRemovalRow => {
  db.prepare("INSERT INTO held_removals (hold_id, kind, item_id, label, input_json, held_at, purge_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (kind, item_id) DO NOTHING")
    .run(held.holdId, held.kind, held.itemId, held.label, JSON.stringify({ actionId: held.actionId, input: held.input }), held.heldAt, held.purgeAt);
  return row(db.prepare("SELECT hold_id, kind, item_id, label, input_json, held_at, purge_at FROM held_removals WHERE kind = ? AND item_id = ?").get(held.kind, held.itemId) as Raw);
};

/** True when this call took the hold away, so only one of undo and purge wins. */
export const releaseHold = (db: DatabaseSync, holdId: string): boolean =>
  Number(db.prepare("DELETE FROM held_removals WHERE hold_id = ?").run(holdId).changes) === 1;

/** The name an item was removed under while its Undo waits, so a call to it can say so. */
export const heldLabel = (db: DatabaseSync, kinds: readonly HeldRemovalKindV1[], itemId: string): string | undefined =>
  (db.prepare(`SELECT label FROM held_removals WHERE item_id = ? AND kind IN (${kinds.map(() => "?").join(", ")}) LIMIT 1`).get(itemId, ...kinds) as { label?: string } | undefined)?.label;
