import { createPlanTombstones } from "./plan-tombstones.js";

/**
 * A plan is answered only on the sheet that asked for it last. An owner session's newer ask for
 * the same subject withdraws its older open plan, so a replaced or closed sheet cannot be
 * confirmed later. The subject is the identity the plan proposes, such as a slug, a package or
 * an address, read off the validated plan. The owner says which plans are still open,
 * and a newer plan withdraws only once it is itself valid and open, so a refused ask leaves the
 * older sheet as it was. `withdraw` settles one the way the owner settles a plan that expired,
 * and `withdrew` tells an owner that keeps nothing for a settled plan that this one was withdrawn.
 *
 * Newer means asked later, not finished later. A prepare takes its place with `claim` as it
 * starts and holds its plan through the function `claim` returns. A slow older ask that finishes
 * after a newer one withdraws its own plan. An open plan keeps its place beside it for as long as
 * it is open. Once it closes, the place stays per session and subject, so a late older plan cannot
 * take over either. Both that closed place and the mark of a withdrawn plan are kept only a while,
 * so many sessions and plans cannot grow memory. A slow ask that finds no place to compare, after a
 * newer place was let go, expires, and the owner plans again.
 */
export const createPlanSupersede = (open: (planId: string) => boolean, withdraw: (planId: string) => void) => {
  let asked = 0;
  // The newest ask whose closed place was let go. An ask at or below it with no place left to compare cannot show it is newest.
  let forgottenAsk = 0;
  const held = new Map<string, { readonly planId: string; readonly ask: number }>();
  const latestAsk = createPlanTombstones<number>(30 * 60_000, 4096, undefined, (_key, ask) => { forgottenAsk = Math.max(forgottenAsk, ask); });
  const withdrawn = createPlanTombstones<true>();
  const settle = (planId: string): void => { withdrawn.set(planId, true); withdraw(planId); };
  // Every prepare moves the places of closed plans out, so `held` keeps only open plans, each until its own expiry.
  const sweep = (): void => { for (const [key, place] of held) if (!open(place.planId)) { held.delete(key); latestAsk.set(key, place.ask); } };
  const claim = () => {
    sweep();
    const ask = ++asked;
    return (session: string | undefined, subject: readonly unknown[], planId: string): void => {
      sweep();
      if (session === undefined || !open(planId)) return;
      const key = JSON.stringify([session, ...subject]);
      const older = held.get(key);
      const newest = older?.ask ?? latestAsk.get(key);
      if ((newest ?? 0) > ask) return settle(planId);
      if (newest === undefined && ask <= forgottenAsk) return withdraw(planId);
      latestAsk.delete(key);
      held.set(key, { planId, ask });
      if (older !== undefined && older.planId !== planId) settle(older.planId);
    };
  };
  return { claim, withdrew: (planId: string): boolean => withdrawn.get(planId) === true };
};
