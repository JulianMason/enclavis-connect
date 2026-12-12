import type { DatabaseSync } from "node:sqlite";
import { isDestructiveToolRecipe, type ToolPolicy } from "../internal/catalogue/tool-policy.js";
import { trustAmount, trustOn, type TrustPlace } from "../internal/trust/trust-settings.js";
import { enclavisChatAgentId } from "../internal/agents/enclavis-chat-caller.js";

/**
 * The source minimum after the person's trust choices. A call that changes
 * something asks only when they want it to: deletes by one switch, other
 * changes by another, and a scheduled run by its own. A Toolkit rule that
 * asks still asks, since it is resolved after this, and so does an input
 * rule that asks. Enclavis chat calls from
 * the cloud, so a change from it always asks, whatever these switches say.
 * The one global switch lets every other call through.
 */
export const trustedSourcePolicy = (database: DatabaseSync, source: ToolPolicy, recipe: string | undefined, place: TrustPlace, inputAllowed = false): ToolPolicy => {
  if (source !== "require_approval" || place.agentId === enclavisChatAgentId) return source;
  if (trustOn(database, "allow_all")) return "allow";
  // The owner's allow rule on this input stands for "do not ask" on this change. A delete still asks.
  if (inputAllowed && !isDestructiveToolRecipe(recipe)) return "allow";
  if (place.scheduleId !== undefined && !trustOn(database, "ask_scheduled_runs", place)) return "allow";
  return trustOn(database, isDestructiveToolRecipe(recipe) ? "ask_deletes" : "ask_changes", place) ? source : "allow";
};

/**
 * Whether this harness works through code mode only: the person chose it, and
 * code mode may make changes, since a harness whose programs may only read
 * must still reach the changes it may make directly.
 */
export const codeSurfaceOn = (database: DatabaseSync, place: TrustPlace): boolean =>
  trustOn(database, "code_surface", place) && trustOn(database, "code_mode_changes", place);

/** Why a program may not make this change, when the person lets code mode only read. */
export const codeModeRefusal = (database: DatabaseSync, place: TrustPlace, reads: boolean): string | undefined =>
  reads || trustOn(database, "code_mode_changes", place) ? undefined : "code_mode_reads_only: the person lets code mode only read. Call this tool directly instead.";

const running = new Map<string, number>();

/** Why this harness may not start one more call now, when the person set a limit and it has reached it. */
export const runningLimitRefusal = (database: DatabaseSync, place: TrustPlace, attachmentId: string): string | undefined => {
  const limit = trustAmount(database, "running_call_limit", place);
  const count = running.get(place.agentId ?? attachmentId) ?? 0;
  return limit === undefined || count < limit ? undefined : `running_limit: this harness already has ${count} calls running, the most the person allows. Wait for one to finish, then try again.`;
};

/** Counts one running call of this harness while it runs. */
export const counted = async <T>(place: TrustPlace, attachmentId: string, run: () => Promise<T>): Promise<T> => {
  const key = place.agentId ?? attachmentId;
  running.set(key, (running.get(key) ?? 0) + 1);
  try { return await run(); } finally {
    const left = (running.get(key) ?? 1) - 1;
    if (left === 0) running.delete(key); else running.set(key, left);
  }
};
