/**
 * A map whose entries leave after a while and of which only so many stay. Each entry can have its
 * own lifetime. When the map is full, the oldest entry goes first, so a stream of entries nobody
 * reads again cannot grow memory. `evicted` hears of each entry that left by age or by the limit.
 */
export const createExpiringMap = <Value>(lifetimeMs: number, limit: number, nowMs: () => number = Date.now, evicted?: (key: string, value: Value) => void) => {
  const kept = new Map<string, { readonly value: Value; readonly untilMs: number }>();
  const prune = (): void => {
    const atMs = nowMs();
    for (const [key, entry] of kept) if (entry.untilMs <= atMs) { kept.delete(key); evicted?.(key, entry.value); }
    for (const [key, entry] of kept) {
      if (kept.size <= limit) break;
      kept.delete(key);
      evicted?.(key, entry.value);
    }
  };
  const live = (key: string): { readonly value: Value } | undefined => {
    const entry = kept.get(key);
    if (entry === undefined || entry.untilMs > nowMs()) return entry;
    kept.delete(key);
    evicted?.(key, entry.value);
    return undefined;
  };
  return {
    set: (key: string, value: Value, forMs = lifetimeMs): void => { kept.delete(key); kept.set(key, { value, untilMs: nowMs() + forMs }); prune(); },
    get: (key: string): Value | undefined => live(key)?.value,
    has: (key: string): boolean => live(key) !== undefined,
    delete: (key: string): void => { kept.delete(key); },
    prune,
    get size(): number { prune(); return kept.size; },
  };
};
