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
 * after a newer one withdraws its own plan. The latest place held stays per session and subject
 * after its plan closes, so a late older plan cannot take over either. Both that place and the
 * mark of a withdrawn plan are kept only a while, so many sessions and plans cannot grow memory.
 */
export const createPlanSupersede = (open: (planId: string) => boolean, withdraw: (planId: string) => void) => {
  let asked = 0;
  const held = new Map<string, string>();
  const latestAsk = createPlanTombstones<number>(30 * 60_000, 4096);
  const withdrawn = createPlanTombstones<true>();
  const settle = (planId: string): void => { withdrawn.set(planId, true); withdraw(planId); };
  const claim = () => {
    const ask = ++asked;
    return (session: string | undefined, subject: readonly unknown[], planId: string): void => {
      for (const [key, plan] of held) if (!open(plan)) held.delete(key);
      if (session === undefined || !open(planId)) return;
      const key = JSON.stringify([session, ...subject]);
      if ((latestAsk.get(key) ?? 0) > ask) return settle(planId);
      const older = held.get(key);
      latestAsk.set(key, ask);
      held.set(key, planId);
      if (older !== undefined && older !== planId) settle(older);
    };
  };
  return { claim, withdrew: (planId: string): boolean => withdrawn.get(planId) === true };
};
