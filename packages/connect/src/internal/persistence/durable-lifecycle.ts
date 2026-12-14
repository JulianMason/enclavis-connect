import type { DatabaseSync, SQLInputValue } from "node:sqlite";

/** Every way a row's state may change, by who may cause it. */
export type Transitions<State extends string | null, Cause extends string> = Readonly<Record<Cause, readonly (readonly [State, State])[]>>;

/**
 * The one writer of a table's state column. Every write is a guarded compare and swap through
 * `move`, and only a move the owner's table declares runs. `moved` resolves when a row next moves.
 */
export const durableLifecycle = <State extends string | null, Cause extends string>(owner: { readonly table: string; readonly key: string; readonly state: string; readonly noun: string; readonly transitions: Transitions<State, Cause> }) => {
  const { table, key, state: column, noun, transitions } = owner;
  const waiting = new Map<string, Set<() => void>>();
  /** Moves the matching rows from one of `from` to `to`, and returns the keys that moved. `set` and `where` take `params` in that order. */
  const move = (db: DatabaseSync, cause: Cause, from: readonly State[], to: State, set: string, where: string, ...params: SQLInputValue[]): readonly string[] => {
    const declared = transitions[cause];
    if (from.length === 0 || !from.every((state) => declared.some(([was, next]) => was === state && next === to))) throw new Error(`connectd refused an undeclared ${cause} move of ${noun} to ${to}`);
    const named = from.filter((state) => state !== null);
    const match = `${column} IN (${named.map(() => "?").join(", ")})`;
    const guard = named.length === from.length ? match : named.length === 0 ? `${column} IS NULL` : `(${match} OR ${column} IS NULL)`;
    const rows = db.prepare(`UPDATE ${table} SET ${column} = ?${set === "" ? "" : `, ${set}`} WHERE (${where}) AND ${guard} RETURNING ${key}`).all(to, ...params, ...named);
    const keys = rows.map((row) => String(row[key]));
    for (const moved of keys) for (const wake of waiting.get(moved) ?? []) wake();
    return keys;
  };
  /** Resolve on a move, timeout or shutdown, releasing the waiter in all three cases. */
  const moved = (rowKey: string, ms: number, closing?: AbortSignal): Promise<void> => new Promise((resolve) => {
    if (closing?.aborted) return resolve();
    const waiters = waiting.get(rowKey) ?? new Set<() => void>();
    const done = (): void => { clearTimeout(timer); closing?.removeEventListener("abort", done); waiters.delete(done); if (waiters.size === 0) waiting.delete(rowKey); resolve(); };
    const timer = setTimeout(done, Math.max(0, ms));
    closing?.addEventListener("abort", done, { once: true });
    waiters.add(done); waiting.set(rowKey, waiters);
  });
  return { move, moved };
};
