import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

type Listener = (revision: number) => void;
type Registry = { revision: number; queued: boolean; readonly listeners: Set<Listener> };

/**
 * Tells a page when a Package state or Skill projection record changed, so it
 * reads the new truth then rather than asking again on a timer. Several writes in one turn of
 * the event loop make one notice. A notice carries no content: the page reads
 * the product state as usual. The count starts again when the daemon starts,
 * so each start has its own name and a page that saw another start reads at once.
 */
const boot = randomBytes(12).toString("base64url");
const registries = new WeakMap<DatabaseSync, Registry>();
const registryOf = (db: DatabaseSync): Registry => {
  let registry = registries.get(db);
  if (registry === undefined) { registry = { revision: 0, queued: false, listeners: new Set() }; registries.set(db, registry); }
  return registry;
};

export const projectionChanged = (db: DatabaseSync): void => {
  const registry = registryOf(db);
  registry.revision += 1;
  if (registry.queued) return;
  registry.queued = true;
  setImmediate(() => {
    registry.queued = false;
    for (const listener of registry.listeners) { try { listener(registry.revision); } catch { /* one listener cannot stop the others */ } }
  });
};

export type ProductChangeV1 = { readonly schema: "ProductChangeV1"; readonly boot: string; readonly revision: number; readonly changed: boolean };
export type ProductChangeAfterV1 = { readonly boot: string; readonly revision: number };

/** How long one ask is held. Under the window's thirty second wait for a query. */
const holdMs = 25_000;
/** Pages waiting at once. One more is answered at once, unchanged, and asks again later. */
const maxWaiting = 16;

/**
 * Answers when the records changed after what the page last saw, or after a
 * while with nothing changed. A page with no mark, or a mark from another
 * start, or one behind, is answered at once.
 */
export const awaitProjectionChange = (db: DatabaseSync, after: ProductChangeAfterV1 | undefined): Promise<ProductChangeV1> => {
  const registry = registryOf(db);
  const answer = (changed: boolean): ProductChangeV1 => ({ schema: "ProductChangeV1", boot, revision: registry.revision, changed });
  if (after === undefined || after.boot !== boot || after.revision !== registry.revision) return Promise.resolve(answer(after !== undefined));
  if (registry.listeners.size >= maxWaiting) return Promise.resolve(answer(false));
  return new Promise((resolve) => {
    const settle = (changed: boolean): void => { clearTimeout(timer); registry.listeners.delete(listener); resolve(answer(changed)); };
    const listener: Listener = () => settle(true);
    const timer = setTimeout(() => settle(false), holdMs);
    timer.unref();
    registry.listeners.add(listener);
  });
};
