import { AsyncLocalStorage } from "node:async_hooks";

/** One upstream request a call made: when it went, when it ended, and how. */
export interface UpstreamMark { readonly startMs: number; endMs?: number; status?: number; code?: string; phase?: string }

/** The moments of one call that the ledger row does not keep, held only while the call runs. */
export interface CallMarks { readonly begunMs: number; askedMs?: number; answeredMs?: number; dispatchedMs?: number; readonly upstream: UpstreamMark[] }

const LIMIT = 2048;
let on = false;
const calls = new Map<string, CallMarks>();
const current = new AsyncLocalStorage<string>();

/** Turned on only while an export address is set, so a Connect with none keeps nothing. */
export const traceCalls = (enabled: boolean): void => { on = enabled; if (!enabled) calls.clear(); };

/** Notes a stage of a call as the ledger records it. */
export const traceMark = (invocationId: string, stage: "begun" | "asked" | "answered" | "dispatched"): void => {
  if (!on) return;
  const now = Date.now();
  if (stage === "begun") {
    if (calls.has(invocationId)) return;
    if (calls.size >= LIMIT) calls.delete(calls.keys().next().value!);
    calls.set(invocationId, { begunMs: now, upstream: [] });
    return;
  }
  const marks = calls.get(invocationId);
  if (marks === undefined) return;
  if (stage === "asked") marks.askedMs ??= now;
  else if (stage === "answered") marks.answeredMs ??= now;
  else marks.dispatchedMs ??= now;
};

/** Runs the upstream part of a call so each request it sends is counted against it. */
export const withCall = <T>(invocationId: string, run: () => Promise<T>): Promise<T> => on ? current.run(invocationId, run) : run();

/** Starts an upstream mark for the call this request belongs to; the returned function ends it. */
export const upstreamMark = (): ((end: { status?: number; code?: string; phase?: string }) => void) | undefined => {
  const id = on ? current.getStore() : undefined;
  const marks = id === undefined ? undefined : calls.get(id);
  if (marks === undefined) return undefined;
  const mark: UpstreamMark = { startMs: Date.now() };
  marks.upstream.push(mark);
  return (end) => { if (mark.endMs === undefined) Object.assign(mark, { endMs: Date.now() }, end); };
};

/** The calls still being followed, for the exporter's sweep. */
export const tracedCalls = (): ReadonlyMap<string, CallMarks> => calls;
export const forgetCall = (invocationId: string): void => { calls.delete(invocationId); };
