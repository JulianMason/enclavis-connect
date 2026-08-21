import type { CanaryOutcomeV1 } from "../internal/persistence/attachment-store.js";

/** Retry a canary once only when its normalized delivery recipe proves a read. */
export const proveToolCanary = async (prove: () => Promise<CanaryOutcomeV1>, retrySafe: boolean): Promise<CanaryOutcomeV1> => {
  const first = await prove();
  return first === "pass" || !retrySafe ? first : prove();
};
