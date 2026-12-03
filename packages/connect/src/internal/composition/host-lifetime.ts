type HostState = "starting" | "running" | "stopping" | "stopped";
type Stop = () => void | Promise<void>;

interface Part {
  readonly name: string;
  readonly stop: Stop;
  readonly retained: boolean;
}

export interface HostLifetime {
  /** Adds a started part. Parts stop in the reverse of the order they were added. */
  own(name: string, stop: Stop, retained?: boolean): void;
  started(): void;
  /**
   * Stops every part once, newest first, within one shared bound. A retained
   * part that fails stays owned with everything added before it, and the
   * error is thrown so a later stop retries from that part.
   */
  stop(): Promise<void>;
}

const stopBoundMs = 10_000;

const within = async (stop: Stop, deadline: number): Promise<void> => {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("did not stop in time")), Math.max(0, deadline - Date.now())); });
  try { await Promise.race([Promise.resolve().then(stop), late]); } finally { clearTimeout(timer); }
};

export const createHostLifetime = (): HostLifetime => {
  let state: HostState = "starting";
  const parts: Part[] = [];
  let stopping: Promise<void> | undefined;
  const stopParts = async (): Promise<void> => {
    const deadline = Date.now() + stopBoundMs;
    for (let part = parts.at(-1); part !== undefined; part = parts.at(-1)) {
      if (part.retained) { await part.stop(); parts.pop(); continue; }
      parts.pop();
      try { await within(part.stop, deadline); }
      catch (error) { console.error(JSON.stringify({ event: "host_part_stop_failed", part: part.name, message: error instanceof Error ? error.message : String(error) })); }
    }
    state = "stopped";
  };
  return {
    own: (name, stop, retained = false) => {
      if (state !== "starting") throw new Error(`Connect cannot add ${name} while it is ${state}`);
      parts.push({ name, stop, retained });
    },
    started: () => { if (state === "starting") state = "running"; },
    stop: () => {
      if (state === "stopped") return Promise.resolve();
      if (stopping !== undefined) return stopping;
      state = "stopping";
      const attempt = stopParts();
      stopping = attempt;
      void attempt.catch(() => { if (stopping === attempt) stopping = undefined; });
      return attempt;
    },
  };
};
