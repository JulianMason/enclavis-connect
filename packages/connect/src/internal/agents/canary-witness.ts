/**
 * What connectd itself saw an agent do.
 *
 * An attachment is only real if the agent's own binary reached this daemon. An
 * adapter saying its canary worked is the adapter's word for it, and the words
 * a command prints can be produced without one call arriving here. So the
 * endpoint records what actually arrived and on which pass, and the attachment
 * transition reads that instead of believing a transcript.
 *
 * Only passes something is watching are recorded, and only a few at a time, so
 * ordinary agent traffic leaves nothing behind here.
 */
export type WitnessedCallV1 = "model" | "tool";

/** The endpoint's side: it reports, and knows nothing about why. */
export interface EndpointWitness {
  saw(token: string | undefined, kind: WitnessedCallV1): void;
}

export interface CanaryWitness extends EndpointWitness {
  watch(token: string): void;
  /** True when a call of this kind arrived on this exact pass. */
  sawCall(token: string, kind: WitnessedCallV1): boolean;
  forget(token: string): void;
}

const mostWatchedAtOnce = 8;

export const createCanaryWitness = (): CanaryWitness => {
  const watched = new Map<string, Set<WitnessedCallV1>>();
  return {
    watch: (token) => {
      // One transition watches one pass. More than a handful here would mean
      // something is not forgetting, so the oldest goes rather than growing.
      while (watched.size >= mostWatchedAtOnce) {
        const oldest = watched.keys().next();
        if (oldest.done === true) break;
        watched.delete(oldest.value);
      }
      watched.set(token, new Set<WitnessedCallV1>());
    },
    saw: (token, kind) => { if (token !== undefined) watched.get(token)?.add(kind); },
    sawCall: (token, kind) => watched.get(token)?.has(kind) === true,
    forget: (token) => { watched.delete(token); },
  };
};
