/** A recurring background job. The clock runs it every everyMs and never starts a run while the job's previous run is still going. */
export interface BackgroundJob {
  /** The event a failed run logs, as { event, message }. */
  readonly name: string;
  readonly everyMs: number;
  /** Also runs once when registered. */
  readonly now?: boolean;
  /** A failed run logs nothing. */
  readonly quiet?: boolean;
  readonly run: () => void | Promise<void>;
  /** Ends the job's own work in flight; the clock's stop waits for it. */
  readonly stop?: () => unknown;
}

export interface BackgroundClock {
  every(job: BackgroundJob): void;
  /** Arms no more runs, then waits for each job's stop. */
  stop(): Promise<void>;
}

export const createBackgroundClock = (): BackgroundClock => {
  const timers: Array<ReturnType<typeof setInterval>> = [];
  const stops: Array<() => unknown> = [];
  let stopped = false;
  return {
    every: (job) => {
      if (stopped) return;
      let running: Promise<void> | undefined;
      const failed = (error: unknown): void => {
        if (job.quiet !== true) console.error(JSON.stringify({ event: job.name, message: error instanceof Error ? error.message : String(error) }));
      };
      const run = (): void => {
        if (running !== undefined) return;
        try {
          const ran = job.run();
          if (ran instanceof Promise) running = ran.catch(failed).finally(() => { running = undefined; });
        } catch (error) { failed(error); }
      };
      if (job.now === true) run();
      timers.push(setInterval(run, job.everyMs).unref());
      if (job.stop !== undefined) stops.push(job.stop);
    },
    stop: async () => {
      stopped = true;
      for (const timer of timers) clearInterval(timer);
      await Promise.all(stops.map((stop) => stop()));
    },
  };
};
