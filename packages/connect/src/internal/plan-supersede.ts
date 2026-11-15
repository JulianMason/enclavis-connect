/**
 * A plan is answered only on the sheet that asked for it last. An owner session's newer ask for
 * the same subject withdraws its older open plan, so a replaced or closed sheet cannot be
 * confirmed later. The owner says which plans are still open, and `withdraw` settles one the
 * way the owner settles a plan that expired.
 */
export const createPlanSupersede = (open: (planId: string) => boolean, withdraw: (planId: string) => void) => {
  const latest = new Map<string, string>();
  return (session: string | undefined, subject: readonly unknown[], planId: string): void => {
    for (const [key, held] of latest) if (!open(held)) latest.delete(key);
    if (session === undefined) return;
    const key = JSON.stringify([session, ...subject]);
    const older = latest.get(key);
    latest.set(key, planId);
    if (older !== undefined && older !== planId && open(older)) withdraw(older);
  };
};
