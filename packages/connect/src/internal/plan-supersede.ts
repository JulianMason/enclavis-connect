/**
 * A plan is answered only on the sheet that asked for it last. An owner session's newer ask for
 * the same subject withdraws its older open plan, so a replaced or closed sheet cannot be
 * confirmed later. The subject is the identity the plan proposes, such as a slug, a package or
 * an address; a plan with none withdraws nothing. The owner says which plans are still open,
 * and a newer plan withdraws only once it is itself valid and open, so a refused ask leaves the
 * older sheet as it was. `withdraw` settles one the way the owner settles a plan that expired,
 * and `withdrew` tells an owner that keeps nothing for a settled plan that this one was withdrawn.
 */
export const createPlanSupersede = (open: (planId: string) => boolean, withdraw: (planId: string) => void) => {
  const latest = new Map<string, string>();
  const withdrawn = new Set<string>();
  const supersede = (session: string | undefined, subject: readonly unknown[] | undefined, planId: string): void => {
    for (const [key, held] of latest) if (!open(held)) latest.delete(key);
    if (session === undefined || subject === undefined || !open(planId)) return;
    const key = JSON.stringify([session, ...subject]);
    const older = latest.get(key);
    latest.set(key, planId);
    if (older !== undefined && older !== planId && open(older)) { withdrawn.add(older); withdraw(older); }
  };
  return Object.assign(supersede, { withdrew: (planId: string): boolean => withdrawn.has(planId) });
};
