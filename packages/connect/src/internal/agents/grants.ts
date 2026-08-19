import { randomBytes } from "node:crypto";

/**
 * The short lived credential an agent uses to reach this daemon.
 *
 * An attached agent never holds an upstream key. It holds one of these instead.
 * A grant lives five minutes, exists only in this process, and every one of them
 * ends when connectd stops. An agent that keeps working asks for another.
 */
export const grantLifetimeMs = 5 * 60_000;
const maximumLiveGrants = 256;

export interface IssuedGrant {
  readonly token: string;
  readonly expires_at: string;
}

export interface GrantRegister {
  issue(): IssuedGrant;
  /** True while this token is one this daemon issued and has not expired. */
  holds(token: string | undefined): boolean;
  /** How much longer this token may be used, in milliseconds. Zero when it may not. */
  remainingMs(token: string | undefined): number;
  /** Ends this one grant, for work that is over and must not be continued. */
  revoke(token: string): void;
  /** Ends every live grant at once, so nothing new starts while the daemon closes. */
  revokeAll(): void;
  live(): number;
}

/**
 * Lifetime is measured on a clock that only counts forward.
 *
 * The wall clock can be moved, by the owner or by time synchronisation, and a
 * grant whose end is a wall clock reading would live longer the moment the
 * clock stepped back. The steady clock cannot be set, so five minutes stays
 * five minutes. The wall clock is used for one thing only: printing the time a
 * person reads.
 */
export const createGrantRegister = (elapsed: () => number = () => performance.now(), stamp: () => number = Date.now): GrantRegister => {
  // Insertion order is expiry order, because every grant lives the same length
  // of time. That is what makes the oldest one the first one here.
  const grants = new Map<string, number>();
  const sweep = (): void => {
    const at = elapsed();
    for (const [token, endsAt] of grants) if (endsAt <= at) grants.delete(token);
  };
  const left = (token: string | undefined): number => {
    if (token === undefined) return 0;
    const endsAt = grants.get(token);
    if (endsAt === undefined) return 0;
    const remaining = endsAt - elapsed();
    // An expired grant is removed on sight, so a stolen one cannot be replayed
    // later against a daemon that simply never swept.
    if (remaining <= 0) { grants.delete(token); return 0; }
    return remaining;
  };
  return {
    issue: () => {
      sweep();
      // A helper an agent calls in a loop must not become a way to fill this
      // process. The oldest grant goes first, so the newest one still works.
      while (grants.size >= maximumLiveGrants) {
        const oldest = grants.keys().next();
        if (oldest.done === true) break;
        grants.delete(oldest.value);
      }
      const token = randomBytes(32).toString("base64url");
      grants.set(token, elapsed() + grantLifetimeMs);
      return { token, expires_at: new Date(stamp() + grantLifetimeMs).toISOString() };
    },
    holds: (token) => left(token) > 0,
    revoke: (token) => { grants.delete(token); },
    revokeAll: () => grants.clear(),
    remainingMs: left,
    live: () => { sweep(); return grants.size; },
  };
};
