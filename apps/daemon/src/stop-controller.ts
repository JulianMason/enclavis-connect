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
