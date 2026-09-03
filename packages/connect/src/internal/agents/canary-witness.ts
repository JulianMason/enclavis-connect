/**
 * What connectd itself saw an agent do.
 *
 * An attachment is only real if the agent's own binary reached this daemon. An
 * adapter saying its canary worked is the adapter's word for it, and the words
 * a command prints can be produced without one call arriving here. So the
 * endpoint records what actually arrived and on which pass, and the attachment
 * transition reads that instead of believing a transcript.
 *
 * A call counts only for the exact model or tool the plan named. An agent that
 * reached this daemon for something else has not proved the configuration the
 * owner approved.
 *
 * Only passes something is watching are recorded, and only a few at a time, so
 * ordinary agent traffic leaves nothing behind here.
 */
export type WitnessedCallV1 = "model" | "tool";

/** The endpoint's side: it reports, and knows nothing about why. */
export interface EndpointWitness {
  saw(token: string | undefined, kind: WitnessedCallV1, operationKey: string): void;
}

export interface CanaryWitness extends EndpointWitness {
  /**
   * Starts a fresh window on this pass.
   *
   * Anything seen on it before is forgotten, so one canary can never be proved
   * by a call another canary made.
   */
  watch(token: string): void;
  isWatched(token: string): boolean;
  /** True when a call of this kind, for this exact name, arrived in the open window. */
  sawCall(token: string, kind: WitnessedCallV1, operationKey: string): boolean;
  forget(token: string): void;
}

const mostWatchedAtOnce = 8;
/**
 * Enough for a whole tool catalogue.
 *
 * One listing carries every tool the owner has connected, and the tool the
 * canary is looking for must be among them, so a handful of marks is not
 * enough. Anything past this is traffic, not a canary.
 */
const mostCallsPerWindow = 512;

export const createCanaryWitness = (): CanaryWitness => {
  const watched = new Map<string, Set<string>>();
  const mark = (kind: WitnessedCallV1, operationKey: string): string => `${kind}:${operationKey}`;
  return {
    watch: (token) => {
      // One transition watches one pass. More than a handful here would mean
      // something is not forgetting, so the oldest goes rather than growing.
      while (watched.size >= mostWatchedAtOnce) {
        const oldest = watched.keys().next();
        if (oldest.done === true) break;
        watched.delete(oldest.value);
      }
      watched.set(token, new Set<string>());
    },
    isWatched: (token) => watched.has(token),
    saw: (token, kind, operationKey) => {
      if (token === undefined) return;
      const window = watched.get(token);
      if (window === undefined || window.size >= mostCallsPerWindow) return;
      window.add(mark(kind, operationKey));
    },
    sawCall: (token, kind, operationKey) => watched.get(token)?.has(mark(kind, operationKey)) === true,
    forget: (token) => { watched.delete(token); },
  };
};
