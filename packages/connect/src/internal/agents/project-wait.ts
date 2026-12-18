import type { DatabaseSync } from "node:sqlite";

type Wait = { project: string; key: string; run: string; check: () => void; cancel: () => void };
const pending = new WeakMap<DatabaseSync, Set<Wait>>();

export function projectChanged(db: DatabaseSync, project: string) {
  for (const wait of pending.get(db) ?? []) if (wait.project === project) wait.check();
}

export function cancelProjectWaits(db: DatabaseSync, field: "run" | "key", value: string) {
  for (const wait of pending.get(db) ?? []) if (wait[field] === value) wait.cancel();
}

type Result = { label: string; data?: object; error?: string };
const refused = { label: "Project wait ended.", error: "Project wait ended." };

// Subscribe and read in the same turn. Wakeups carry no content or authority.
export function waitForProject(db: DatabaseSync, project: string, key: string, run: string, ms: number,
  signal: AbortSignal, read: (timeout: boolean) => Result | undefined): Promise<Result> {
  const waits = pending.get(db) ?? new Set<Wait>();
  if (signal.aborted || waits.size >= 64 || [...waits].filter(w => w.run === run).length >= 2) return Promise.resolve(refused);
  pending.set(db, waits);
  return new Promise(resolve => {
    const end = (result: Result) => {
      if (!waits.delete(wait)) return;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      resolve(result);
    };
    const cancel = () => end(refused);
    const check = (timeout = false) => {
      try {
        const result = read(timeout);
        if (result) end(result);
        else if (timeout) cancel();
      } catch { cancel(); }
    };
    const wait = { project, key, run, check, cancel };
    const timer = setTimeout(() => check(true), ms);
    timer.unref();
    waits.add(wait);
    signal.addEventListener("abort", cancel, { once: true });
    check();
  });
}
