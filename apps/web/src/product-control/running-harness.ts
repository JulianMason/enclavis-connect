/* ============ a harness that was running when its pass changed ============

   A Repair that keeps the pass needs nothing more. Any other change that gives
   an attached harness a new pass leaves a copy that was already open holding
   the old one, so the owner restarts it. Connect never restarts a harness
   itself. */

const record = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null ? value as Record<string, unknown> : {};

/** What the owner does after the change, or nothing when the running harness keeps working. */
export const restartWords = (name: string, result: unknown): string | undefined => {
  const value = record(result);
  if (value.runningHarness !== "restart_required") return undefined;
  return value.backgroundServerStopped === true
    ? `Restart ${name} to finish. Connect stopped ${name}'s shared background server, so the next ${name} window uses the new pass. Restart any ${name} window that is already open.`
    : `Restart ${name} to finish.`;
};
