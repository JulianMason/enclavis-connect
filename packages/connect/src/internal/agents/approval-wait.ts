import type { DatabaseSync } from "node:sqlite";
import { HARNESS_STOPPED_TEXT } from "../../contracts/operation-label.js";
import type { InvocationOutcomeV1 } from "../../contracts/types.js";
import { connectPaused, PAUSED_TEXT } from "../persistence/connect-hold-store.js";
import { answeredApproval, refusePendingApprovals } from "../persistence/invocation-store.js";

export { HARNESS_STOPPED_TEXT };

const maximumWaitMs = 10 * 60_000;
export const UNANSWERED_TEXT = "Nobody answered this approval in Connect in time, so the call did not run.";
const ABANDONED_TEXT = "The harness stopped waiting for this approval, so the call did not run.";

/**
 * Holds a call that waits for the owner until they answer its card in
 * Connect. This side only reads the answer: nothing the caller sends can give
 * one. A call nobody answers within the caller's time is refused, as is one
 * whose caller left or that waits while Connect is paused.
 */
export const waitForOwner = async (database: DatabaseSync, first: InvocationOutcomeV1, budgetMs: number | undefined, gone: () => boolean, stoppedByHarness: () => boolean = () => false): Promise<InvocationOutcomeV1> => {
  // An Enclavis approval is answered in Enclavis, and the harness asks for it there.
  if (first.status !== "continuation" || first.continuationKind !== "approval" || first.authorityId === "enclavis") return first;
  const deadline = Date.now() + Math.min(budgetMs ?? maximumWaitMs, maximumWaitMs);
  for (;;) {
    const answered = answeredApproval(database, first.invocationId);
    if (answered !== undefined) return answered;
    const ended = connectPaused(database) ? PAUSED_TEXT : stoppedByHarness() ? HARNESS_STOPPED_TEXT : gone() ? ABANDONED_TEXT : Date.now() >= deadline ? UNANSWERED_TEXT : undefined;
    if (ended !== undefined) refusePendingApprovals(database, ended, new Date().toISOString(), first.invocationId, ended === HARNESS_STOPPED_TEXT ? "cancelled" : "permission_denied");
    // ponytail: reads the owner database every 250 ms per waiting call; a settle event per invocation if many calls wait at once.
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
};
