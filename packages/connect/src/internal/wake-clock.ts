/*
 * Tells each listener when this process wakes from a freeze: a cloud computer restored from its snapshot,
 * a Mac back from sleep, a stopped process. Timers stop across a freeze and no socket close reaches the
 * process, so a loop that checks its socket on a long tick learns of a dead socket only a tick later. A
 * restored guest may hold its monotonic clock and step only its wall clock, or move both, so one short tick
 * checks both clocks and calls a jump on either one a wake.
 */
const tickMs = 1_000;
const wakeAfterMs = 10_000;
const listeners = new Set<() => void>();
let tick: NodeJS.Timeout | undefined;

/** Calls listener after each wake, about a second after it. The returned function ends that. */
export const onWake = (listener: () => void): (() => void) => {
  listeners.add(listener);
  if (tick === undefined) {
    let wall = Date.now();
    let steady = performance.now();
    tick = setInterval(() => {
      const lost = Math.max(Date.now() - wall, performance.now() - steady) - tickMs;
      wall = Date.now();
      steady = performance.now();
      if (lost > wakeAfterMs) for (const each of [...listeners]) each();
    }, tickMs).unref();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) { clearInterval(tick); tick = undefined; }
  };
};
