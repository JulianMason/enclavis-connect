import { createExpiringMap } from "./expiring-map.js";

/**
 * What a closed plan still answers. A plan that was withdrawn, expired, refused or failed keeps
 * its answer here, so a late confirmation is told why rather than treated as a plan never made.
 * Only the answer stays, never the plan or its files, and only for a while and only so many:
 * a stream of plans the owner never confirms cannot grow memory. Oldest go first.
 */
export const createPlanTombstones = <Answer>(lifetimeMs = 30 * 60_000, limit = 512, nowMs: () => number = Date.now, evicted?: (key: string, answer: Answer) => void) =>
  createExpiringMap<Answer>(lifetimeMs, limit, nowMs, evicted);
