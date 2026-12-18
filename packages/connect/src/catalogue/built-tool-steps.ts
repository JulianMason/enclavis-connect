import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { beginAttempt, markSending, nextTryAt, readStep, runStopped, savedReceipt, saveReceipt, saveNextTry, saveStep, stepSending } from "../internal/persistence/built-tool-step-store.js";

import { STOPPED_TEXT } from "../contracts/operation-label.js";

export { STOPPED_TEXT };
const maximumSleepMs = 7 * 24 * 60 * 60_000;
const backoffs = new Set(["constant", "linear", "exponential"]);
/** Wakes every wait of a run when the person stops it. */
const sleepers = new Map<string, Set<() => void>>();
const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);
const refusal = (message: string): Error => Object.assign(new Error(message), { name: "ConnectRefusal" });
const within = (value: unknown, fallback: number, maximum: number): number | undefined => value === undefined ? fallback : typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= maximum ? Math.floor(value) : undefined;

/** Ends a run's program when the person stops it, even in a loop that never calls Connect. */
const stoppers = new Map<string, AbortController>();

export const wakeRun = (invocationId: string): void => {
  stoppers.get(invocationId)?.abort(refusal(STOPPED_TEXT));
  for (const wake of [...sleepers.get(invocationId) ?? []]) wake();
};

/** A built tool's longest run when it uses steps: a week of sleep and a day for the rest. */
export const STEP_RUN_MS = maximumSleepMs + 24 * 60 * 60_000;
export const usesSteps = (source: string): boolean => /catalogue\s*\.\s*(step|sleep|sleepUntil)\s*\(/.test(source);

/** One HTTP change, the same on every run: stand ins differ per run, so they do not count. */
export const changeFingerprint = (method: string, url: string, body: unknown): string =>
  createHash("sha256").update(`${method}\n${url}\n${typeof body === "string" ? body : ""}`.replace(/exsec2_[0-9a-f]{64}_/g, "*")).digest("hex");

/**
 * The host half of catalogue.step, catalogue.sleep and the per step fetch.
 * Each try of a step holds a token. A try that ran out of time loses its
 * token, so a change it tries to send late is refused.
 */
export const builtToolSteps = (database: DatabaseSync, invocationId: string, closing?: AbortSignal) => {
  const tries = new Map<string, { readonly name: string; open: boolean; changes: number; pending?: boolean; wake?: () => void }>();
  let sent = 0;
  const stopper = new AbortController();
  const signal = closing ? AbortSignal.any([closing, stopper.signal]) : stopper.signal;
  let closed = false;
  stoppers.set(invocationId, stopper);
  if (runStopped(database, invocationId)) stopper.abort(refusal(STOPPED_TEXT));
  const notStopped = (): void => { if (signal.aborted || !database.isOpen || runStopped(database, invocationId)) throw refusal(STOPPED_TEXT); };
  const nap = (ms: number, onWake?: (wake: () => void) => void): Promise<void> => new Promise((resolve) => {
    const group = sleepers.get(invocationId) ?? new Set<() => void>();
    sleepers.set(invocationId, group);
    const wake = (): void => { clearTimeout(timer); group.delete(wake); if (group.size === 0) sleepers.delete(invocationId); resolve(); };
    const timer = setTimeout(wake, Math.max(0, ms));
    timer.unref();
    group.add(wake);
    onWake?.(wake);
  });
  const named = (request: unknown): string => {
    const name = isObject(request) && typeof request.name === "string" && request.name.length > 0 && request.name.length <= 200 ? request.name : undefined;
    if (name === undefined) throw refusal("A step needs a name of 1 to 200 characters: catalogue.step(name, async (step) => ...).");
    return name;
  };
  const liveTry = (token: unknown) => {
    const held = typeof token === "string" ? tries.get(token) : undefined;
    if (held === undefined || !held.open) throw refusal("This try of the step has ended, so it cannot send or save anything.");
    return held;
  };
  const end = (token: string): void => { const held = tries.get(token); if (held !== undefined) { held.open = false; held.wake?.(); } };
  return {
    get sent(): number { return sent; },
    /** Aborted when the person stops the run. */
    signal,
    /** True while some try of a step is still going; a change then must go through that step. */
    get open(): boolean { return [...tries.values()].some((held) => held.open); },
    step: async (request: unknown): Promise<unknown> => {
      const name = named(request);
      const record = request as Readonly<Record<string, unknown>>;
      if ("value" in record) {
        const token = String(record.token);
        notStopped();
        const held = liveTry(token);
        if (held.name !== name || held.pending || stepSending(database, invocationId, name)) throw refusal("A step cannot finish with an unconfirmed change.");
        const why = saveStep(database, invocationId, name, record.value);
        if (why !== undefined) throw refusal(why);
        end(token);
        return { saved: true };
      }
      notStopped();
      let saved: ReturnType<typeof readStep>;
      try { saved = readStep(database, invocationId, name); } catch (error) { throw refusal(error instanceof Error ? error.message : String(error)); }
      if (saved.done) return { done: true, value: saved.value };
      const options = isObject(record.options) ? record.options : {};
      const retries = isObject(options.retries) ? options.retries : {};
      const limit = within(retries.limit, 0, 10);
      const delay = within(retries.delay, 1_000, 60 * 60_000);
      const backoff = retries.backoff ?? "exponential";
      const timeout = within(options.timeout, 10 * 60_000, 24 * 60 * 60_000);
      if (limit === undefined || delay === undefined || typeof backoff !== "string" || !backoffs.has(backoff) || timeout === undefined || timeout < 1) {
        throw refusal("Step options are { retries?: { limit: 0 to 10, delay: ms up to an hour, backoff: \"constant\", \"linear\" or \"exponential\" }, timeout?: ms up to a day }.");
      }
      return { done: false, limit, delay, backoff, timeout };
    },
    attempt: async (request: unknown): Promise<unknown> => {
      const name = named(request);
      const record = request as Readonly<Record<string, unknown>>;
      if (typeof record.token === "string") {
        end(record.token);
        const sending = stepSending(database, invocationId, name);
        return { retry: !sending && !runStopped(database, invocationId) };
      }
      notStopped();
      // A wait between tries that a restart cut short goes on until its saved time.
      const due = nextTryAt(database, invocationId, name);
      if (due !== undefined && due > Date.now()) { await nap(due - Date.now()); notStopped(); }
      if ([...tries.values()].some(held => held.open && held.name === name)) throw refusal("This step is already running.");
      const attempt = beginAttempt(database, invocationId, name);
      if (typeof attempt === "string") throw refusal(attempt);
      const token = randomUUID();
      tries.set(token, { name, open: true, changes: 0 });
      return { token, attempt };
    },
    /** With a token, waits until the try ends or the time runs out; without one, waits between tries. */
    wait: async (request: unknown): Promise<unknown> => {
      notStopped();
      const record = isObject(request) ? request : {};
      const ms = within(record.ms, 0, 24 * 60 * 60_000);
      if (ms === undefined) throw refusal("wait needs ms up to a day.");
      const held = typeof record.token === "string" ? tries.get(record.token) : undefined;
      if (held !== undefined) { if (held.open) await nap(ms, (wake) => { held.wake = wake; }); return { ended: !held.open }; }
      if (typeof record.name === "string") saveNextTry(database, invocationId, record.name, Date.now() + ms);
      await nap(ms);
      notStopped();
      return { waited: ms };
    },
    sleep: async (request: unknown): Promise<unknown> => {
      const name = named(request);
      const record = request as Readonly<Record<string, unknown>>;
      notStopped();
      const saved = readStep(database, invocationId, name);
      if (stepSending(database, invocationId, name) || [...tries.values()].some(held => held.open && held.name === name)) throw refusal("This name belongs to an unfinished step.");
      let wakeAt = saved.done && isObject(saved.value) && typeof saved.value.wakeAt === "number" ? saved.value.wakeAt : undefined;
      if (wakeAt === undefined) {
        wakeAt = typeof record.until === "number" ? record.until : typeof record.ms === "number" ? Date.now() + record.ms : Number.NaN;
        if (!Number.isFinite(wakeAt) || wakeAt - Date.now() > maximumSleepMs) throw refusal("catalogue.sleep(name, ms) and catalogue.sleepUntil(name, time) wait at most 7 days.");
        saveStep(database, invocationId, name, { wakeAt });
      }
      await nap(wakeAt - Date.now());
      notStopped();
      return null;
    },
    /** Sends one change for a try of a step, or gives back the answer an earlier try or run got for the same change. */
    send: async (token: unknown, fingerprint: string, go: (admit: () => void) => Promise<unknown>): Promise<unknown> => {
      const held = liveTry(token);
      notStopped();
      if (held.pending) throw refusal("Wait for the previous change in this step to finish before sending another.");
      const saved = savedReceipt(database, invocationId, held.name, held.changes, fingerprint);
      if (typeof saved === "string") throw refusal(saved);
      if (saved !== undefined) { held.changes += 1; sent += 1; return saved.answer; }
      held.pending = true;
      try {
        const answer = await go(() => {
          notStopped();
          liveTry(token);
          markSending(database, invocationId, held.name);
          sent += 1;
        });
        // Stop prevents new sends, but cannot invalidate the receipt of a sent change.
        if (closed || !database.isOpen) throw refusal(STOPPED_TEXT);
        saveReceipt(database, invocationId, held.name, fingerprint, answer);
        if (stepSending(database, invocationId, held.name)) throw refusal("Connect could not save the answer to this change. It will not send it again.");
        held.changes += 1;
        return answer;
      } finally { held.pending = false; }
    },
    checkTry: (token: unknown): void => { liveTry(token); notStopped(); },
    notStopped,
    close: (): void => {
      closed = true;
      stopper.abort(refusal(STOPPED_TEXT)); // Pending lookups must not send after the runner exits.
      if (stoppers.get(invocationId) === stopper) stoppers.delete(invocationId);
      for (const token of tries.keys()) end(token);
      wakeRun(invocationId);
    },
  };
};
