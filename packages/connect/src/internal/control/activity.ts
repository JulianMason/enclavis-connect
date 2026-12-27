import type { DatabaseSync } from "node:sqlite";

/**
 * Whether Connect has live work now, how many runner WebSockets devices hold open, when work last
 * started or ended, and the next scheduled check. An open WebSocket is a tab, not work: it never
 * makes Connect busy or moves lastActivityAt, so an idle tab lets the computer idle.
 */
export interface ConnectActivityV1 { readonly busy: boolean; readonly open: number; readonly lastActivityAt: string | null; readonly nextDueAt: string | null }

/** The runner bridge's open WebSockets, and a room wake turn per agent, as their owners report them. */
interface Live {
  readonly runner?: { readonly open: number };
  readonly agents?: readonly { readonly running: boolean; readonly lastWake?: { readonly startedAt: string; readonly endedAt?: string } }[];
}

const newest = (times: readonly (string | null | undefined)[]): string | null => {
  const at = Math.max(...times.map((time) => time == null ? Number.NaN : Date.parse(time)).filter(Number.isFinite));
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
};

/**
 * Read from the records Connect already keeps: the invocation ledger (model and tool calls), the
 * schedule runs and next times, the room wake turns and the runner bridge's socket count.
 */
export const connectActivity = (database: DatabaseSync, live: Live): ConnectActivityV1 => {
  const calls = database.prepare("SELECT max(updated_at) AS at, coalesce(sum(lifecycle_state IN ('accepted', 'dispatching')), 0) AS live FROM invocations").get() as { at: string | null; live: number };
  const runs = database.prepare("SELECT max(coalesce(finished_at, started_at)) AS at, coalesce(sum(result = 'running'), 0) AS live FROM schedule_runs").get() as { at: string | null; live: number };
  const due = database.prepare("SELECT min(next_at) AS at FROM schedules WHERE status = 'live' AND next_at IS NOT NULL").get() as { at: string | null };
  const agents = live.agents ?? [];
  return {
    busy: calls.live > 0 || runs.live > 0 || agents.some((agent) => agent.running),
    open: live.runner?.open ?? 0,
    lastActivityAt: newest([calls.at, runs.at, ...agents.flatMap((agent) => [agent.lastWake?.startedAt, agent.lastWake?.endedAt])]),
    nextDueAt: newest([due.at]),
  };
};
