export interface DaemonHostV1 {
  readonly control: { readonly socketPath: string };
  close(): Promise<void>;
}

export interface RetainedStartupCleanupV1 extends Error {
  readonly startupError: Error;
  retryCleanup(): Promise<void>;
}

export interface DaemonRunnerOptionsV1 {
  readonly args: readonly string[];
  readonly runLifecycle: (args: readonly string[]) => Promise<boolean>;
  readonly start: () => Promise<DaemonHostV1>;
  readonly isRetainedStartupCleanup: (error: Error) => error is RetainedStartupCleanupV1;
  readonly report: (message: string, error?: Error) => void;
  readonly ready: (message: string) => void;
  readonly setExitCode: (code: number) => void;
  readonly wait: (milliseconds: number) => Promise<void>;
  readonly signals: { on(signal: "SIGINT" | "SIGTERM", listener: () => void): void; off(signal: "SIGINT" | "SIGTERM", listener: () => void): void };
  readonly createStop: (host: DaemonHostV1) => (signal: string) => Promise<void>;
}

const retryDelayMs = 250;

/**
 * Runs the daemon process without ever dropping ownership of a Package child.
 * A failed startup is reported as a failure, but its retained cleanup owner is
 * deliberately supervised until the child has actually stopped.
 */
export const runDaemon = async (options: DaemonRunnerOptionsV1): Promise<void> => {
  if (await options.runLifecycle(options.args)) return;
  let retainedCleanup: RetainedStartupCleanupV1 | undefined;
  let retaining: Promise<void> | undefined;
  let stop: ((signal: string) => Promise<void>) | undefined;
  let pendingSignal: "SIGINT" | "SIGTERM" | undefined;
  const superviseRetainedCleanup = (failure: RetainedStartupCleanupV1): Promise<void> => {
    if (retaining !== undefined) return retaining;
    retainedCleanup = failure;
    options.report("connectd did not start; retaining Package-host cleanup ownership", failure.startupError);
    retaining = (async (): Promise<void> => {
      for (;;) {
        try {
          await failure.retryCleanup();
          options.report("connectd startup cleanup completed; exiting without serving");
          options.setExitCode(1);
          return;
        } catch (cleanupError) {
          options.report("connectd startup cleanup is still pending; retrying while retaining ownership", cleanupError instanceof Error ? cleanupError : new Error("connectd startup cleanup rejected with a non-Error value"));
          await options.wait(retryDelayMs);
        }
      }
    })();
    return retaining;
  };
  const requestSignal = (signal: "SIGINT" | "SIGTERM"): void => {
    if (retainedCleanup !== undefined) {
      void superviseRetainedCleanup(retainedCleanup);
      return;
    }
    if (stop !== undefined) {
      void Promise.resolve().then(() => stop?.(signal)).catch((error) => {
        options.report("connectd stop failed; send the signal again to retry", error instanceof Error ? error : new Error("connectd stop rejected with a non-Error value"));
      });
      return;
    }
    pendingSignal = signal;
  };
  const onSigint = (): void => { requestSignal("SIGINT"); };
  const onSigterm = (): void => { requestSignal("SIGTERM"); };
  const unregisterSignals = (): void => {
    options.signals.off("SIGINT", onSigint);
    options.signals.off("SIGTERM", onSigterm);
  };
  // Register before startup so the default signal action cannot discard a
  // Package child while composition is deciding how to retain its owner.
  options.signals.on("SIGINT", onSigint);
  options.signals.on("SIGTERM", onSigterm);
  let host: DaemonHostV1;
  try {
    host = await options.start();
  } catch (error) {
    const startupError = error instanceof Error ? error : new Error("connectd startup failed with a non-Error rejection");
    if (!options.isRetainedStartupCleanup(startupError)) {
      unregisterSignals();
      throw startupError;
    }
    try {
      await superviseRetainedCleanup(startupError);
    } finally {
      unregisterSignals();
    }
    return;
  }

  options.ready(`connectd ready transport=unix-domain socket=${host.control.socketPath}`);
  stop = options.createStop(host);
  if (pendingSignal !== undefined) requestSignal(pendingSignal);
};
