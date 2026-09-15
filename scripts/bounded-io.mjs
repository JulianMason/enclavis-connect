import { spawn } from "node:child_process";
import { realpathSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";

const ownedChild = Symbol("enclavis-connect-owned-child");
const valueTag = (value) => Object.prototype.toString.call(value);
const isRecord = (value) => valueTag(value) === "[object Object]";
const isString = (value) => valueTag(value) === "[object String]";
const functionTags = new Set(["[object Function]", "[object AsyncFunction]", "[object GeneratorFunction]", "[object AsyncGeneratorFunction]"]);
const isFunction = (value) => functionTags.has(valueTag(value));

export class BoundedOperationError extends Error {
  constructor(label, timeoutMs, cause) {
    super(`${label} timed out after ${timeoutMs}ms`, { cause });
    this.name = "BoundedOperationError";
    this.code = "ERR_BOUNDED_TIMEOUT";
    this.label = label;
    this.timeoutMs = timeoutMs;
  }
}

const asError = (value) => value instanceof Error ? value : new Error(String(value));

export const settlementHealthy = (settlement) => settlement?.reason === undefined
  && settlement?.failures?.length === 0
  && settlement?.quiescent === true;

const abortError = (label, reason) => {
  const error = reason instanceof Error ? reason : new Error(`${label} was cancelled`);
  if (error.code === undefined) error.code = "ERR_BOUNDED_CANCELLED";
  if (error.label === undefined) error.label = label;
  return error;
};

const positiveInteger = (value, label) => {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${label} requires a positive safe integer`);
  return value;
};

export const absoluteDeadline = (value, fallbackMs, label = "lifecycle") => {
  const candidate = value === undefined ? Date.now() + positiveInteger(fallbackMs, `${label} fallback deadline`) : Number(value);
  if (!Number.isSafeInteger(candidate) || candidate <= Date.now()) throw new RangeError(`${label} requires a future absolute deadline`);
  return candidate;
};

export const layeredDeadline = (inherited, fallbackMs, cleanupMs, label = "lifecycle") => {
  const cleanup = positiveInteger(cleanupMs, `${label} cleanup allowance`);
  const enclosing = absoluteDeadline(inherited, positiveInteger(fallbackMs, `${label} fallback budget`) + cleanup, label);
  const work = enclosing - cleanup;
  if (!Number.isSafeInteger(work) || work <= Date.now()) throw new RangeError(`${label} has no time left after its cleanup allowance`);
  return work;
};

const budgetField = (value, label) => {
  if (!Number.isSafeInteger(value)) throw new RangeError(`${label} requires an absolute safe-integer deadline`);
  return value;
};

/**
 * One typed deadline hierarchy for a supervised child.  The child may work
 * until workDeadlineMs, settle gracefully until settlementDeadlineMs, and is
 * allowed to escalate only before the enclosing terminal deadline.  Keeping
 * all four absolute values together prevents wrappers from silently replacing
 * a child's settlement allowance with their own generic grace period.
 */
export const createSettlementBudget = ({ label = "lifecycle", workDeadlineMs, settlementDeadlineMs, hardEscalationDeadlineMs, terminalDeadlineMs, cleanupMs, hardMs, terminalMs } = {}) => {
  const name = isString(label) && label.length > 0 ? label : "lifecycle";
  const work = budgetField(Number(workDeadlineMs), `${name} work deadline`);
  const settlement = budgetField(Number(settlementDeadlineMs), `${name} settlement deadline`);
  const hard = budgetField(Number(hardEscalationDeadlineMs), `${name} hard-escalation deadline`);
  const terminal = budgetField(Number(terminalDeadlineMs), `${name} terminal deadline`);
  if (!(work < settlement && settlement < hard && hard < terminal)) throw new RangeError(`${name} requires work < settlement < hard escalation < terminal deadlines`);
  if (work <= Date.now()) throw new RangeError(`${name} work deadline has expired`);
  const allowance = cleanupMs === undefined ? settlement - work : positiveInteger(Number(cleanupMs), `${name} cleanup allowance`);
  const hardAllowance = hardMs === undefined ? hard - settlement : positiveInteger(Number(hardMs), `${name} hard-escalation allowance`);
  const terminalAllowance = terminalMs === undefined ? terminal - hard : positiveInteger(Number(terminalMs), `${name} terminal allowance`);
  return Object.freeze({ label: name, workDeadlineMs: work, settlementDeadlineMs: settlement, hardEscalationDeadlineMs: hard, terminalDeadlineMs: terminal, cleanupMs: allowance, hardMs: hardAllowance, terminalMs: terminalAllowance });
};

const asBudget = (value, label = "lifecycle") => {
  if (value?.budget !== undefined) return createSettlementBudget(value.budget);
  if (value?.workDeadlineMs !== undefined) return createSettlementBudget({ ...value, label: value.label ?? label });
  throw new TypeError(`${label} requires a settlement budget`);
};

const defaultMargins = (cleanupMs) => {
  const margin = Math.max(1, Math.floor(cleanupMs / 4));
  return { hardMs: margin, terminalMs: margin };
};

export const rootSettlementBudget = ({ label = "lifecycle", timeoutMs, cleanupMs = 5_000 } = {}) => {
  const work = Date.now() + positiveInteger(Number(timeoutMs), `${label} work budget`);
  const cleanup = positiveInteger(Number(cleanupMs), `${label} cleanup allowance`);
  const { hardMs, terminalMs } = defaultMargins(cleanup);
  return createSettlementBudget({ label, workDeadlineMs: work, settlementDeadlineMs: work + cleanup, hardEscalationDeadlineMs: work + cleanup + hardMs, terminalDeadlineMs: work + cleanup + hardMs + terminalMs, cleanupMs: cleanup, hardMs, terminalMs });
};

/** Derive a strictly nested child budget before the child is spawned. */
export const childSettlementBudget = (parent, { label = "child lifecycle", workMs, cleanupMs, hardMs, terminalMs } = {}) => {
  const enclosing = asBudget(parent, label);
  const now = Date.now();
  const parentSlack = enclosing.hardEscalationDeadlineMs - enclosing.workDeadlineMs;
  const childCleanup = positiveInteger(Number(cleanupMs ?? Math.max(1, Math.floor(enclosing.cleanupMs * 0.75))), `${label} cleanup allowance`);
  const childHard = positiveInteger(Number(hardMs ?? Math.max(1, Math.floor(enclosing.hardMs / 2))), `${label} hard-escalation allowance`);
  const childTerminal = positiveInteger(Number(terminalMs ?? Math.max(1, Math.floor(enclosing.terminalMs / 2))), `${label} terminal allowance`);
  const requiredTail = childCleanup + childHard + childTerminal + 1;
  if (requiredTail >= parentSlack) throw new RangeError(`${label} cannot fit inside its parent's hard-escalation deadline`);
  const requestedWork = workMs === undefined ? enclosing.workDeadlineMs - now : positiveInteger(Number(workMs), `${label} work budget`);
  const latestWork = enclosing.hardEscalationDeadlineMs - requiredTail;
  const work = Math.min(now + requestedWork, enclosing.workDeadlineMs - 1, latestWork);
  if (!Number.isSafeInteger(work) || work <= now) throw new RangeError(`${label} has no time left before its settlement hierarchy`);
  const settlement = work + childCleanup;
  const hard = settlement + childHard;
  const terminal = hard + childTerminal;
  if (!(settlement < enclosing.hardEscalationDeadlineMs && hard < terminal && terminal < enclosing.hardEscalationDeadlineMs)) throw new RangeError(`${label} does not fit inside its parent settlement hierarchy`);
  return createSettlementBudget({ label, workDeadlineMs: work, settlementDeadlineMs: settlement, hardEscalationDeadlineMs: hard, terminalDeadlineMs: terminal, cleanupMs: childCleanup, hardMs: childHard, terminalMs: childTerminal });
};

export const settlementBudgetFromEnvironment = (environment = process.env, { label = "lifecycle", fallbackMs = 30 * 60 * 1_000, cleanupMs = 10_000 } = {}) => {
  const work = environment.C2_LIVE_DEADLINE_MS === undefined ? Date.now() + positiveInteger(fallbackMs, `${label} fallback budget`) : Number(environment.C2_LIVE_DEADLINE_MS);
  const cleanup = positiveInteger(Number(environment.C2_LIVE_CLEANUP_MS ?? cleanupMs), `${label} cleanup allowance`);
  const defaults = defaultMargins(cleanup);
  return createSettlementBudget({
    label,
    workDeadlineMs: work,
    settlementDeadlineMs: Number(environment.C2_LIVE_SETTLEMENT_DEADLINE_MS ?? work + cleanup),
    hardEscalationDeadlineMs: Number(environment.C2_LIVE_HARD_ESCALATION_DEADLINE_MS ?? work + cleanup + defaults.hardMs),
    terminalDeadlineMs: Number(environment.C2_LIVE_TERMINAL_DEADLINE_MS ?? work + cleanup + defaults.hardMs + defaults.terminalMs),
    cleanupMs: cleanup,
  });
};
/**
 * One owner for a smoke's work deadline, cancellation and disposable resources.
 * Registrations are released in reverse acquisition order so children quiesce
 * before their parent resources. A failed disposer never prevents later
 * disposers from running; the terminal promise is shared by every caller.
 */
export const createLifecycleScope = (options, legacyDeadlineMs, legacyOptions = {}) => {
  const config = isRecord(options) ? options : { ...legacyOptions, label: options, deadlineMs: legacyDeadlineMs };
  const label = isString(config.label) && config.label.length > 0 ? config.label : "lifecycle scope";
  const suppliedBudget = config.settlementBudget ?? config.budget;
  const deadlineMs = positiveInteger(Number(suppliedBudget?.workDeadlineMs ?? config.workDeadlineMs ?? config.deadlineMs), `${label} absolute work deadline`);
  if (deadlineMs <= Date.now()) throw new RangeError(`${label} absolute work deadline has expired`);
  const durationMs = deadlineMs - Date.now();
  const cleanupMs = positiveInteger(Number(suppliedBudget?.cleanupMs ?? config.cleanupMs ?? 5_000), `${label} cleanup allowance`);
  const scopeBudget = suppliedBudget === undefined
    ? createSettlementBudget({
      label,
      workDeadlineMs: deadlineMs,
      settlementDeadlineMs: Number(config.settlementDeadlineMs ?? config.settlementDeadline ?? deadlineMs + cleanupMs),
      hardEscalationDeadlineMs: Number(config.hardEscalationDeadlineMs ?? config.hardDeadline ?? deadlineMs + cleanupMs + defaultMargins(cleanupMs).hardMs),
      terminalDeadlineMs: Number(config.terminalDeadlineMs ?? config.terminalDeadline ?? deadlineMs + cleanupMs + defaultMargins(cleanupMs).hardMs + defaultMargins(cleanupMs).terminalMs),
      cleanupMs,
    })
    : createSettlementBudget({ ...suppliedBudget, label });
  const settlementDeadlineMs = scopeBudget.settlementDeadlineMs;
  const hardEscalationDeadlineMs = scopeBudget.hardEscalationDeadlineMs;
  const terminalDeadlineMs = scopeBudget.terminalDeadlineMs;
  const controller = new AbortController();
  const registrations = [];
  let terminalPromise;
  let terminalReason;
  let disposed = false;
  let deadlineTimer;
  const signalHandlers = new Map();

  const remainingMs = () => Math.max(0, deadlineMs - Date.now());
  const throwIfCancelled = () => {
    if (controller.signal.aborted) throw abortError(label, controller.signal.reason);
    if (remainingMs() <= 0) throw new BoundedOperationError(label, durationMs);
  };
  const disposeEntry = (entry, reason, cleanupDeadline = terminalDeadlineMs) => {
    if (!entry.active) return entry.settled;
    entry.active = false;
    entry.finished = false;
    entry.settled = Promise.resolve().then(() => entry.disposer({ reason, signal: controller.signal, deadlineMs, cleanupDeadlineMs: cleanupDeadline })).then((value) => {
      if (value?.escalated === true) throw new Error(`${entry.label} cleanup required SIGKILL`, { cause: value });
      return value;
    }).catch((error) => {
      entry.error = asError(error);
      return undefined;
    }).finally(() => { entry.finished = true; });
    return entry.settled;
  };
  const awaitEntry = async (entry, reason, cleanupDeadline) => {
    const remaining = cleanupDeadline - Date.now();
    if (remaining <= 0) {
      disposeEntry(entry, reason, cleanupDeadline);
      entry.error = new Error(`${entry.label} release exceeded the cleanup allowance`);
      return;
    }
    let timer;
    await Promise.race([
      disposeEntry(entry, reason, cleanupDeadline),
      new Promise((resolve) => { timer = setTimeout(resolve, remaining); timer.unref?.(); }),
    ]);
    clearTimeout(timer);
    if (!entry.finished) { entry.active = false; entry.error ??= new Error(`${entry.label} release exceeded the cleanup allowance`); }
  };
  const register = (entryLabel, disposer) => {
    if (!isString(entryLabel) || entryLabel.length === 0 || !isFunction(disposer)) throw new TypeError(`${label} resource registration is invalid`);
    const entry = { label: entryLabel, disposer, active: true, settled: Promise.resolve(), finished: false, error: undefined };
    const handle = {
      label: entryLabel,
      get active() { return entry.active; },
      get cancelled() { return !entry.active && controller.signal.aborted; },
      get error() { return entry.error; },
      get settled() { return entry.settled; },
      release: () => disposeEntry(entry, terminalReason),
      replace: (nextDisposer) => {
        if (!isFunction(nextDisposer)) throw new TypeError(`${label} replacement disposer is invalid`);
        if (!entry.active) throw new Error(`${label} resource ${entryLabel} is already released`);
        entry.disposer = nextDisposer;
      },
    };
    if (disposed || controller.signal.aborted) {
      entry.active = true;
      disposeEntry(entry, terminalReason ?? controller.signal.reason ?? new Error(`${label} was cancelled`));
      return handle;
    }
    registrations.push(entry);
    return handle;
  };
  const acquire = async (acquisition, entryLabel, disposer) => {
    if (!isFunction(acquisition) || !isString(entryLabel) || entryLabel.length === 0 || !isFunction(disposer)) throw new TypeError(`${label} resource acquisition is invalid`);
    throwIfCancelled();
    let resolveReady;
    const ready = new Promise((resolve) => { resolveReady = resolve; });
    const acquisitionPromise = Promise.resolve().then(acquisition).then(
      (value) => { const outcome = { ok: true, value }; resolveReady(outcome); return outcome; },
      (error) => { const outcome = { ok: false, error: asError(error) }; resolveReady(outcome); return outcome; },
    );
    let releasePromise;
    const release = (context) => releasePromise ??= ready.then((outcome) => outcome.ok ? disposer(outcome.value, context) : undefined);
    const handle = register(entryLabel, release);
    const awaitSettled = async (promise) => {
      let timer;
      const remaining = Math.max(0, terminalDeadlineMs - Date.now());
      await Promise.race([promise, new Promise((resolve) => { timer = setTimeout(resolve, remaining); timer.unref?.(); })]);
      clearTimeout(timer);
    };
    let abortListener;
    const cancelled = new Promise((_, reject) => {
      abortListener = () => reject(abortError(label, controller.signal.reason));
      if (controller.signal.aborted) abortListener();
      else controller.signal.addEventListener("abort", abortListener, { once: true });
    });
    let outcome;
    try { outcome = await Promise.race([acquisitionPromise, cancelled]); }
    catch (error) {
      controller.signal.removeEventListener("abort", abortListener);
      await awaitSettled(handle.settled);
      throw error;
    }
    controller.signal.removeEventListener("abort", abortListener);
    if (!outcome.ok) {
      await handle.release();
      throw outcome.error;
    }
    if (controller.signal.aborted || disposed || handle.cancelled) {
      await awaitSettled(handle.settled);
      throw abortError(label, controller.signal.reason);
    }
    return { value: outcome.value, handle };
  };
  const dispose = (reason) => {
    if (terminalPromise !== undefined) {
      if (reason !== undefined && terminalReason === undefined) terminalReason = asError(reason);
      return terminalPromise;
    }
    disposed = true;
    terminalReason = reason === undefined ? undefined : asError(reason);
    clearTimeout(deadlineTimer);
    let resolveTerminal;
    let rejectTerminal;
    terminalPromise = new Promise((resolve, reject) => { resolveTerminal = resolve; rejectTerminal = reject; });
    if (!controller.signal.aborted) controller.abort(terminalReason ?? new Error(`${label} completed`));
    void (async () => {
      const failures = [];
      try {
        const cleanupDeadline = terminalDeadlineMs;
        for (const entry of registrations.toReversed()) {
          if (Date.now() >= cleanupDeadline) {
            disposeEntry(entry, terminalReason);
            failures.push(new Error(`${label} cleanup allowance expired before ${entry.label}`));
            continue;
          }
          await awaitEntry(entry, terminalReason, cleanupDeadline);
          if (entry.error !== undefined) failures.push(new Error(`${entry.label} release failed`, { cause: entry.error }));
        }
        return { label, get reason() { return terminalReason; }, failures, quiescent: registrations.every((entry) => !entry.active && entry.finished) };
      } finally {
        for (const [name, handler] of signalHandlers) process.removeListener(name, handler);
      }
    })().then(resolveTerminal, rejectTerminal);
    return terminalPromise;
  };
  const cancel = (reason = new Error(`${label} cancelled`)) => dispose(reason);
  const installSignals = () => {
    for (const name of ["SIGTERM", "SIGINT"]) {
      const handler = () => { void cancel(new Error(`${label} received ${name}`)); };
      signalHandlers.set(name, handler);
      process.on(name, handler);
    }
  };
  deadlineTimer = setTimeout(() => { void cancel(new BoundedOperationError(label, durationMs)); }, remainingMs());
  deadlineTimer.unref?.();
  if (config.handleSignals !== false) installSignals();
  return {
    label,
    deadlineMs,
    cleanupMs,
    settlementDeadlineMs,
    hardEscalationDeadlineMs,
    terminalDeadlineMs,
    budget: scopeBudget,
    signal: controller.signal,
    remainingMs,
    throwIfCancelled,
    register,
    acquire,
    cancel,
    dispose,
    terminal: () => dispose(),
    get reason() { return terminalReason; },
    get disposed() { return disposed; },
  };
};

export const runBounded = (label, timeoutMs, operation, { onTimeout, cleanupMs = 2_000, signal } = {}) => {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError(`${label} requires a positive timeout`);
  return new Promise((settle, fail) => {
    let settled = false;
    let timedOut = false;
    let timer;
    let abortListener;
    const finish = (settler, value) => {
      if (settled || timedOut) return;
      settled = true;
      clearTimeout(timer);
      if (signal !== undefined && abortListener !== undefined) signal.removeEventListener("abort", abortListener);
      settler(value);
    };
    const stop = (reason, runCleanup = true) => {
      if (settled || timedOut) return;
      timedOut = true;
      clearTimeout(timer);
      const timeout = reason instanceof BoundedOperationError ? reason : reason instanceof Error ? reason : new BoundedOperationError(label, timeoutMs, reason);
      if (!runCleanup) {
        if (signal !== undefined && abortListener !== undefined) signal.removeEventListener("abort", abortListener);
        fail(timeout);
        return;
      }
      let cleanupTimer;
      const cleanup = Promise.resolve().then(() => onTimeout?.(timeout));
      const cleanupDeadline = new Promise((_, expire) => { cleanupTimer = setTimeout(() => expire(new Error(`${label} timeout cleanup exceeded ${cleanupMs}ms`)), cleanupMs); });
      cleanupTimer.unref?.();
      Promise.race([cleanup, cleanupDeadline])
        .catch((cleanupError) => { timeout.cleanupError = asError(cleanupError); })
        .finally(() => { clearTimeout(cleanupTimer); if (signal !== undefined && abortListener !== undefined) signal.removeEventListener("abort", abortListener); fail(timeout); });
    };
    timer = setTimeout(() => stop(new BoundedOperationError(label, timeoutMs)), timeoutMs);
    if (signal !== undefined) {
      abortListener = () => stop(abortError(label, signal.reason), false);
      if (signal.aborted) abortListener(); else signal.addEventListener("abort", abortListener, { once: true });
    }
    Promise.resolve()
      .then(() => signal?.aborted ? Promise.reject(abortError(label, signal.reason)) : operation())
      .then((value) => finish(settle, value), (error) => finish(fail, error));
  });
};

const groupExists = (child) => {
  if (child[ownedChild]?.detached === false) return false;
  if (process.platform === "win32" || !child.pid) return child.exitCode === null && child.signalCode === null;
  try { process.kill(-child.pid, 0); return true; } catch (error) {
    if (error?.code === "EPERM") return true;
    return false;
  }
};

const signalOwnedChild = (child, signal) => {
  const metadata = child[ownedChild];
  if (!metadata || !child.pid) throw new Error(`refusing to signal an unowned child for ${metadata?.label ?? "unknown operation"}`);
  try {
    if (process.platform === "win32" || metadata.detached === false) child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch (error) {
    if (error?.code === "ESRCH") {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
      return;
    }
    if (error?.code === "EPERM" && signal === "SIGKILL") return;
    throw new Error(`${metadata.label} could not receive ${signal}`, { cause: error });
  }
};

const waitForChildAndGroupGone = async (child, timeoutMs) => {
  const deadline = Date.now() + timeoutMs;
  while ((child.exitCode === null && child.signalCode === null) || groupExists(child)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return true;
};

export const spawnOwnedChild = (file, args = [], options = {}) => {
  const { label = `owned child ${file}`, detached: requestedDetached, ...spawnOptions } = options;
  const detached = process.platform === "win32" ? false : requestedDetached ?? true;
  const child = spawn(file, args, {
    ...spawnOptions,
    detached,
  });
  Object.defineProperty(child, ownedChild, { value: { label, detached }, configurable: false });
  return child;
};

const parseOwnershipLease = (candidate) => {
  if (!isRecord(candidate)
    || !Number.isInteger(candidate.pid)
    || candidate.pid <= 0
    || !isString(candidate.executable)
    || !isString(candidate.startGeneration)
    || !isString(candidate.serviceIdentity)) return undefined;
  return {
    pid: candidate.pid,
    executable: candidate.executable,
    startGeneration: candidate.startGeneration,
    serviceIdentity: candidate.serviceIdentity,
  };
};

export const signalLeasedProcess = async (lease, signal, validate) => {
  const ownedLease = parseOwnershipLease(lease);
  if (!ownedLease) throw new Error(`refusing to signal without a complete ownership lease: ${isRecord(lease) && isString(lease.reason) ? lease.reason : "missing lease"}`);
  if (!(await validate(ownedLease))) throw new Error(`refusing to signal ${ownedLease.serviceIdentity}: ownership lease no longer matches`);
  try { process.kill(ownedLease.pid, signal); } catch (error) {
    if (error?.code !== "ESRCH") throw new Error(`${ownedLease.serviceIdentity} could not receive ${signal}`, { cause: error });
  }
};

export const terminateOwnedChild = async (child, { label = child[ownedChild]?.label ?? "owned child", gracefulMs = 1_000, hardMs = 1_000, settlementDeadlineMs, hardEscalationDeadlineMs, terminalDeadlineMs } = {}) => {
  if (!child[ownedChild]) throw new Error(`refusing to terminate an unowned child for ${label}`);
  const gracefulDeadline = settlementDeadlineMs === undefined ? Date.now() + positiveInteger(gracefulMs, `${label} graceful allowance`) : Number(settlementDeadlineMs);
  const hardDeadline = hardEscalationDeadlineMs === undefined ? gracefulDeadline + positiveInteger(hardMs, `${label} hard-escalation allowance`) : Number(hardEscalationDeadlineMs);
  const terminalDeadline = terminalDeadlineMs === undefined ? hardDeadline + Math.max(1, Number(hardMs)) : Number(terminalDeadlineMs);
  if (!(Number.isSafeInteger(gracefulDeadline) && Number.isSafeInteger(hardDeadline) && Number.isSafeInteger(terminalDeadline) && gracefulDeadline < hardDeadline && hardDeadline < terminalDeadline)) throw new RangeError(`${label} requires settlement < hard escalation < terminal deadlines`);
  if ((child.exitCode === null && child.signalCode === null) || groupExists(child)) signalOwnedChild(child, "SIGTERM");
  if (await waitForChildAndGroupGone(child, Math.max(0, gracefulDeadline - Date.now()))) return { escalated: false };
  signalOwnedChild(child, "SIGKILL");
  if (!await waitForChildAndGroupGone(child, Math.max(0, hardDeadline - Date.now()))) throw new Error(`${label} process group remained after SIGKILL`);
  if (Date.now() >= terminalDeadline) throw new Error(`${label} terminal cleanup deadline expired after SIGKILL`);
  return { escalated: true };
};

export const runOwnedCommand = (file, args = [], options = {}) => {
  const {
    label = `command ${file} ${args.join(" ")}`.trim(),
    timeoutMs = 30_000,
    gracefulMs = 1_000,
    hardMs = 1_000,
    maxBuffer = 32 * 1024 * 1024,
    signal,
    scope,
    settlementBudget,
    ...spawnOptions
  } = options;
  const now = Date.now();
  const workMs = positiveInteger(Number(timeoutMs), `${label} timeout`);
  const gracefulAllowance = positiveInteger(Number(gracefulMs), `${label} graceful allowance`);
  const hardAllowance = positiveInteger(Number(hardMs), `${label} hard-escalation allowance`);
  const budget = settlementBudget === undefined
    ? scope === undefined
      ? createSettlementBudget({ label, workDeadlineMs: now + workMs, settlementDeadlineMs: now + workMs + gracefulAllowance, hardEscalationDeadlineMs: now + workMs + gracefulAllowance + hardAllowance, terminalDeadlineMs: now + workMs + gracefulAllowance + hardAllowance + hardAllowance, cleanupMs: gracefulAllowance, hardMs: hardAllowance, terminalMs: hardAllowance })
      : childSettlementBudget(scope, { label: `${label} child`, workMs, cleanupMs: gracefulAllowance, hardMs: Math.max(1, Math.floor(hardAllowance / 2)), terminalMs: Math.max(1, Math.floor(hardAllowance / 2)) })
    : createSettlementBudget({ ...settlementBudget, label });
  if (scope !== undefined && settlementBudget !== undefined) {
    const parent = scope.budget;
    const fits = budget.workDeadlineMs < parent.workDeadlineMs
      && budget.settlementDeadlineMs < parent.settlementDeadlineMs
      && budget.hardEscalationDeadlineMs < parent.hardEscalationDeadlineMs
      && budget.terminalDeadlineMs < parent.hardEscalationDeadlineMs;
    if (!fits) return Promise.reject(new RangeError(`${label} settlement budget must fit strictly inside its parent scope envelope before spawn`));
  }
  const boundedTimeoutMs = Math.min(timeoutMs, Math.max(1, budget.workDeadlineMs - Date.now()));
  const effectiveSignal = scope?.signal ?? signal;
  let child;
  let termination;
  let registration;
  let abortListener;
  let output = "";
  let errorOutput = "";
  let closeObserved = false;
  let startupReady = Promise.resolve();
  const startupGraceMs = 100;
  // ponytail: a short startup grace closes the detached-process signal race;
  // replace with an explicit child readiness handshake if a runner needs one.
  const terminateOnce = () => child === undefined ? Promise.resolve({ escalated: false }) : termination ??= startupReady.then(() => terminateOwnedChild(child, { label, settlementDeadlineMs: budget.settlementDeadlineMs, hardEscalationDeadlineMs: budget.hardEscalationDeadlineMs, terminalDeadlineMs: budget.terminalDeadlineMs }));
  const requireGracefulTermination = async () => {
    const result = await terminateOnce();
    if (result.escalated) throw new Error(`${label} cleanup required SIGKILL`, { cause: result });
    return result;
  };
  if (effectiveSignal?.aborted) return Promise.reject(abortError(label, effectiveSignal.reason));
  const operation = new Promise((resolve, reject) => {
    if (effectiveSignal?.aborted) { reject(abortError(label, effectiveSignal.reason)); return; }
    child = spawnOwnedChild(file, args, { ...spawnOptions, label });
    startupReady = new Promise((resolve) => {
      child.once("spawn", () => setTimeout(resolve, startupGraceMs));
      child.once("error", resolve);
    });
    if (scope !== undefined) {
      registration = scope.register(label, async () => { await requireGracefulTermination(); });
      if (registration.cancelled) {
        void registration.settled.then(() => reject(abortError(label, scope.signal.reason)), reject);
        return;
      }
    }
    let outcomeStarted = false;
    const rejectAfterCleanup = (error) => {
      if (outcomeStarted) return;
      outcomeStarted = true;
      void (async () => {
        try { await requireGracefulTermination(); }
        catch (cleanupError) { error.cleanupError = asError(cleanupError); }
        finally { reject(error); }
      })();
    };
    const append = (target, chunk) => {
      const value = chunk.toString();
      if (output.length + errorOutput.length + value.length > maxBuffer) {
        rejectAfterCleanup(new Error(`${label} exceeded its ${maxBuffer}-byte output limit`));
        return target;
      }
      return target + value;
    };
    child.stdout?.on("data", (chunk) => { output = append(output, chunk); });
    child.stderr?.on("data", (chunk) => { errorOutput = append(errorOutput, chunk); });
    child.once("error", (error) => rejectAfterCleanup(new Error(`${label} could not start`, { cause: error })));
    if (effectiveSignal !== undefined) {
      abortListener = () => rejectAfterCleanup(abortError(label, effectiveSignal.reason));
      if (effectiveSignal.aborted) abortListener(); else effectiveSignal.addEventListener("abort", abortListener, { once: true });
    }
     child.once("close", (code, signal) => {
       closeObserved = true;
       if (outcomeStarted) return;
       if (code === 0) {
         outcomeStarted = true;
         if (!groupExists(child)) { resolve(output); return; }
         void terminateOnce().then((terminationResult) => {
           const error = new Error(`${label} exited successfully but its owned process group remained`);
           error.status = code;
           error.signal = signal;
           error.stdout = output;
           error.stderr = errorOutput;
           if (terminationResult.escalated) error.cleanupError = new Error(`${label} cleanup required SIGKILL`);
         reject(error);
         }, (cleanupError) => {
           const error = new Error(`${label} exited successfully but owned process-group cleanup failed`, { cause: cleanupError });
           error.status = code;
           error.signal = signal;
           error.stdout = output;
           error.stderr = errorOutput;
           error.cleanupError = asError(cleanupError);
           reject(error);
         });
       }
       else {
         const error = new Error(`${label} exited with ${signal ?? `code ${code ?? "unknown"}`}${errorOutput.trim() ? `: ${errorOutput.trim().slice(0, 500)}` : ""}`);
         error.status = code;
         error.signal = signal;
         error.stdout = output;
         error.stderr = errorOutput;
         rejectAfterCleanup(error);
       }
    });
  });
  const finished = runBounded(label, boundedTimeoutMs, () => operation, {
    signal: effectiveSignal,
    onTimeout: async (timeout) => {
      let terminationResult;
      try { terminationResult = await requireGracefulTermination(); }
      catch (error) {
        if (closeObserved) timeout.message = `${label} exited successfully but its owned process group remained`;
        throw error;
      }
      if (closeObserved) {
        timeout.message = `${label} exited successfully but its owned process group remained`;
        timeout.status = 0;
        timeout.signal = undefined;
        timeout.cleanupError = terminationResult.escalated ? new Error(`${label} cleanup required SIGKILL`, { cause: terminationResult }) : undefined;
      }
    },
    cleanupMs: Math.max(1, budget.terminalDeadlineMs - Date.now()),
  });
  return finished.finally(async () => {
    if (effectiveSignal !== undefined && abortListener !== undefined) effectiveSignal.removeEventListener("abort", abortListener);
    if (registration?.active) await registration.release();
    else if (registration !== undefined) await registration.settled;
  });
};

const requestText = ({ label, timeoutMs, requestOptions, body, maxBuffer = 256 * 1024, signal }) => {
  const controller = new AbortController();
  const requestSignal = signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]);
  let req;
  const operation = new Promise((resolve, reject) => {
    // These are bounded, one-shot control requests. Reusing Node's global
    // keep-alive agent leaves an idle Unix socket behind after a runner has
    // finished its proof, which prevents an otherwise successful process from
    // exiting cleanly.
    req = request({ ...requestOptions, agent: false, signal: requestSignal }, (response) => {
      let value = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        value += chunk;
        if (value.length > maxBuffer) { req.destroy(); reject(new Error("bounded HTTP response exceeded its limit")); }
      });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: value }));
      response.on("error", reject);
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
  return runBounded(label, timeoutMs, () => operation, {
    signal,
    onTimeout: (timeout) => controller.abort(timeout),
  });
};

export const requestJson = async ({ host = "127.0.0.1", port, path, timeoutMs = 2_000, signal }) => {
  const label = `CDP HTTP GET ${path}`;
  const response = await requestText({ label, timeoutMs, signal, requestOptions: { hostname: host, port, path, method: "GET" } });
  if (response.status < 200 || response.status >= 300) throw new Error(`${label} returned HTTP ${response.status}`);
  try { return JSON.parse(response.body); } catch (error) { throw new Error(`${label} returned invalid JSON`, { cause: error }); }
};

const ownedTempRoots = () => {
  const base = resolve(tmpdir());
  // macOS's per-user TMPDIR can exceed the Unix socket path ceiling after a
  // disposable test root and socket name are appended. `/tmp` is the shallow
  // system temporary root used by those socket-owning probes.
  const roots = new Set([base, resolve("/tmp")]);
  for (const root of [...roots]) { try { roots.add(realpathSync(root)); } catch {} }
  return [...roots];
};

export const assertOwnedDirectory = (path, prefix) => {
  const resolved = isString(path) ? resolve(path) : "";
  const name = basename(resolved);
  if (!resolved || !ownedTempRoots().includes(dirname(resolved)) || !name.startsWith(prefix) || name === prefix) throw new Error(`refusing an unvalidated owned temporary path: ${path}`);
  return resolved;
};

export const removeOwnedDirectory = (path, prefix) => { rmSync(assertOwnedDirectory(path, prefix), { recursive: true, force: true }); };

export { requestText };
