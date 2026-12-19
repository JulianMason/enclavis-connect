import type { DatabaseSync } from "node:sqlite";
import { HARNESS_LEFT_TEXT, HARNESS_STOPPED_TEXT } from "../../contracts/operation-label.js";
import type { InvocationOutcomeV1 } from "../../contracts/types.js";
import { connectPaused, PAUSED_TEXT } from "../persistence/connect-hold-store.js";
import { answeredApproval, approvalLifetimeMs, refusePendingApprovals, stillRunning } from "../persistence/invocation-store.js";

export { HARNESS_STOPPED_TEXT };

export const UNANSWERED_TEXT = "Nobody answered this approval in Connect in time, so the call did not run.";

/**
 * How long one harness request waits for the owner before it answers that the
 * call still waits, so a harness that stops a tool call after 60 seconds asks
 * again with resume. Each answer lets a model end its turn, so a harness that
 * waits longer is held longer.
 */
export const HARNESS_HOLD_MS = 45_000;

/**
 * OpenCode 2 waits 12 hours on a tool call to a server in its config and 10
 * minutes on one it shares; OpenCode 1 waits 60 seconds from the last progress
 * message, which Connect sends every KEEPALIVE_MS while it holds the call.
 */
export const LONG_HOLD_MS = 9 * 60_000;
export const KEEPALIVE_MS = 20_000;

/**
 * How long a harness waits on one quiet tool call to Connect, where its own
 * code says so. Codex: DEFAULT_TOOL_TIMEOUT in codex-rs/codex-mcp/src/rmcp_client.rs,
 * and Connect writes no tool_timeout_sec. Grok: the tool_timeout_sec Connect writes.
 * Pi: Node fetch's headersTimeout in Connect's Pi extension.
 * Claude Code stops an HTTP tool call at 60 seconds, so it keeps HARNESS_HOLD_MS.
 */
const QUIET_CALL_MS: Readonly<Record<string, number>> = { codex: 300_000, "grok-build": 6_000_000, pi: 300_000 };

/**
 * How long one request holds a call that waits for the owner: as long as its
 * harness keeps waiting, less a margin, and never past the request's own time,
 * where the wait would be refused instead of handed back.
 */
export const holdMs = (agentId: string | undefined, keepsWaitingOnProgress: boolean, budgetMs: number): number =>
  Math.max(HARNESS_HOLD_MS, Math.min(LONG_HOLD_MS, budgetMs - 5_000, keepsWaitingOnProgress ? LONG_HOLD_MS : (QUIET_CALL_MS[agentId ?? ""] ?? 0) - 30_000));

/**
 * Holds a call that waits for the owner until they answer its card in
 * Connect. This side only reads the answer: nothing the caller sends can give
 * one. A call nobody answers within the caller's time is refused, as is one
 * whose caller left or that waits while Connect is paused. At holdUntil the
 * call is handed back still waiting, so the harness asks again with resume
 * instead of giving up on a request it thinks is stuck.
 */
export const waitForOwner = async (database: DatabaseSync, first: InvocationOutcomeV1, budgetMs: number | undefined, gone: () => boolean, stoppedByHarness: () => boolean = () => false, holdUntil = Number.POSITIVE_INFINITY): Promise<InvocationOutcomeV1> => {
  // An Enclavis approval is answered in Enclavis, and the harness asks for it there. A call the person
  // already allowed may still be running when its harness asks, so the wait goes on until it ends.
  const running = first.status === "effect_unknown" && stillRunning(database, first.invocationId);
  if (!running && (first.status !== "continuation" || first.continuationKind !== "approval" || first.authorityId === "enclavis")) return first;
  // The Trust page's "A waiting approval lasts" is the longest a call waits; Never waits for the answer or the caller's time.
  const lifetime = approvalLifetimeMs(database) ?? Number.POSITIVE_INFINITY;
  const deadline = Date.now() + Math.min(budgetMs ?? lifetime, lifetime);
  for (;;) {
    const answered = answeredApproval(database, first.invocationId);
    if (answered !== undefined) return answered;
    const ended = connectPaused(database) ? PAUSED_TEXT : stoppedByHarness() ? HARNESS_STOPPED_TEXT : gone() ? HARNESS_LEFT_TEXT : Date.now() >= deadline ? UNANSWERED_TEXT : undefined;
    if (ended !== undefined) refusePendingApprovals(database, ended, new Date().toISOString(), first.invocationId, ended === HARNESS_STOPPED_TEXT ? "cancelled" : "permission_denied");
    else if (Date.now() >= holdUntil) return first;
    // ponytail: reads the owner database every 250 ms per waiting call; a settle event per invocation if many calls wait at once.
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
};
