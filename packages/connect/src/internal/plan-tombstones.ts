/**
 * What a closed plan still answers. A plan that was withdrawn, expired, refused or failed keeps
 * its answer here, so a late confirmation is told why rather than treated as a plan never made.
 * Only the answer stays, never the plan or its files, and only for a while and only so many:
 * a stream of plans the owner never confirms cannot grow memory. Oldest go first.
 */
export const createPlanTombstones = <Answer>(lifetimeMs = 30 * 60_000, limit = 512, nowMs: () => number = Date.now) => {
  const kept = new Map<string, { readonly answer: Answer; readonly untilMs: number }>();
  const prune = (): void => {
    const atMs = nowMs();
    for (const [key, entry] of kept) {
      if (entry.untilMs > atMs && kept.size <= limit) break;
      kept.delete(key);
    }
  };
  return {
    set: (key: string, answer: Answer): void => { kept.delete(key); kept.set(key, { answer, untilMs: nowMs() + lifetimeMs }); prune(); },
    get: (key: string): Answer | undefined => { prune(); return kept.get(key)?.answer; },
    delete: (key: string): void => { kept.delete(key); },
    get size(): number { prune(); return kept.size; },
  };
};
