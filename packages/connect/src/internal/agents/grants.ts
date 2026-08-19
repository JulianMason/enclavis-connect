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
  live(): number;
}

export const createGrantRegister = (now: () => number = Date.now): GrantRegister => {
  // Insertion order is expiry order, because every grant lives the same length
  // of time. That is what makes the oldest one the first one here.
  const grants = new Map<string, number>();
  const sweep = (): void => {
    const at = now();
    for (const [token, expiresAt] of grants) if (expiresAt <= at) grants.delete(token);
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
      const expiresAt = now() + grantLifetimeMs;
      grants.set(token, expiresAt);
      return { token, expires_at: new Date(expiresAt).toISOString() };
    },
    holds: (token) => {
      if (token === undefined) return false;
      const expiresAt = grants.get(token);
      if (expiresAt === undefined) return false;
      // An expired grant is removed on sight, so a stolen one cannot be replayed
      // later against a daemon that simply never swept.
      if (expiresAt <= now()) { grants.delete(token); return false; }
      return true;
    },
    live: () => { sweep(); return grants.size; },
  };
};
