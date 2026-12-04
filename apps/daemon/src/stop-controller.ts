import { execFileSync } from "node:child_process";

export interface DaemonStopControllerOptions {
  readonly close: () => Promise<void>;
  readonly stopped: (signal: string) => void;
  readonly exit: (code: number) => void;
}

/** Coalesces concurrent signals, but forgets a failed stop so supervision can retry it. */
export const createDaemonStopController = ({ close, stopped, exit }: DaemonStopControllerOptions): ((signal: string) => Promise<void>) => {
  let stopping: Promise<void> | undefined;
  return (signal: string): Promise<void> => {
    if (stopping !== undefined) return stopping;
    const attempt = close().then(() => {
      stopped(signal);
      exit(0);
    });
    stopping = attempt;
    void attempt.catch(() => {
      if (stopping === attempt) stopping = undefined;
    });
    return attempt;
  };
};

/**
 * Ends what this daemon started in its own process group, as launchd does when the job exits, so a version check
 * a stop left behind cannot hold the group past the stop. It acts only when the daemon leads its group.
 */
export const endOwnProcessGroup = (): void => {
  try {
    const rows = execFileSync("/bin/ps", ["-axo", "pid=,pgid="], { encoding: "utf8", timeout: 1_000 }).trim().split("\n").map((line) => line.trim().split(/\s+/).map(Number));
    if (!rows.some(([pid, group]) => pid === process.pid && group === process.pid)) return;
    for (const [pid, group] of rows) if (group === process.pid && pid !== process.pid) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  } catch { /* launchd ends the group when the job exits */ }
};
