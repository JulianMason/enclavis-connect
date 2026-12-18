import { spawn } from "node:child_process";
import { isSea } from "node:sea";

/** One private group per scheduled turn. The group leader watches our IPC link even
 * when Connect dies without running its shutdown handlers (daemon/bootstrap.ts). */
export interface ScheduledTurn {
  readonly signal: AbortSignal;
  readonly canStart: () => boolean;
  readonly onDispatch: () => void;
  readonly onStart: (group: number, pid: number) => void;
}

export const scheduledTurn = (turn: ScheduledTurn, file: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, interactive = false) => {
  const entry = isSea() ? [] : ["--disable-sigusr1", process.argv[1]!];
  const child = spawn(process.execPath, [...entry, "schedule-wake"], {
    cwd, env: {}, detached: true, stdio: [interactive ? "pipe" : "ignore", "pipe", interactive ? "inherit" : "pipe", "ipc"],
  });
  let result: number | null = null;
  let dispatched = false;
  let receivedExit = false;
  const stop = (): void => {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
    try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
  };
  turn.signal.addEventListener("abort", stop, { once: true });
  child.on("error", stop);
  child.on("message", message => {
    if (message === "ready" && !dispatched) {
      try {
        if (turn.signal.aborted || !turn.canStart()) return stop();
        // Once released to the launcher, loss of the reply cannot prove it did nothing.
        dispatched = true;
        turn.onDispatch();
        child.send({ file, args, env });
      } catch { stop(); }
    } else if (message && typeof message === "object") {
      if ("pid" in message && typeof message.pid === "number") turn.onStart(child.pid!, message.pid);
      if ("code" in message) {
        receivedExit = true;
        if (typeof message.code === "number") result = message.code;
      }
    }
  });
  // If the launcher itself dies, an orphaned harness can keep the pipes open.
  // Clean up at leader exit, never from a delayed timer or a persisted pid.
  child.once("exit", () => {
    if (dispatched && !receivedExit && child.pid !== undefined) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* The group already exited. */ }
    }
  });
  child.once("close", () => turn.signal.removeEventListener("abort", stop));
  if (turn.signal.aborted) stop();
  return { child, stop, result: () => result };
};
