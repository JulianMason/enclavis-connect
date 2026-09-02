import { spawn } from "node:child_process";
import { realpathSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";

const ownedChild = Symbol("enclavis-connect-owned-child");
const valueTag = (value) => Object.prototype.toString.call(value);
const isRecord = (value) => valueTag(value) === "[object Object]";
const isString = (value) => valueTag(value) === "[object String]";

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

export const runBounded = (label, timeoutMs, operation, { onTimeout, cleanupMs = 2_000 } = {}) => {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError(`${label} requires a positive timeout`);
  return new Promise((settle, fail) => {
    let settled = false;
    let timedOut = false;
    let timer;
    const finish = (settler, value) => {
      if (settled || timedOut) return;
      settled = true;
      clearTimeout(timer);
      settler(value);
    };
    timer = setTimeout(() => {
      timedOut = true;
      const timeout = new BoundedOperationError(label, timeoutMs);
      let cleanupTimer;
      const cleanup = Promise.resolve().then(() => onTimeout?.(timeout));
      const cleanupDeadline = new Promise((_, expire) => { cleanupTimer = setTimeout(() => expire(new Error(`${label} timeout cleanup exceeded ${cleanupMs}ms`)), cleanupMs); });
      Promise.race([cleanup, cleanupDeadline])
        .catch((cleanupError) => { timeout.cleanupError = asError(cleanupError); })
        .finally(() => { clearTimeout(cleanupTimer); fail(timeout); });
    }, timeoutMs);
    Promise.resolve()
      .then(operation)
      .then((value) => finish(settle, value), (error) => finish(fail, error));
  });
};

const waitForChildExit = (child, timeoutMs, label) => {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    let timer;
    const done = (exited) => {
      clearTimeout(timer);
      child.removeListener("exit", onExit);
      child.removeListener("error", onError);
      resolve(exited);
    };
    const onExit = () => done(true);
    const onError = () => done(true);
    timer = setTimeout(() => done(false), timeoutMs);
    child.once("exit", onExit);
    child.once("error", onError);
  }).then((exited) => {
    if (!exited) return false;
    return true;
  }, (error) => { throw new Error(`${label} exit wait failed`, { cause: error }); });
};

const groupExists = (child) => {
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
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch (error) {
    if (error?.code !== "ESRCH") throw new Error(`${metadata.label} could not receive ${signal}`, { cause: error });
  }
};

const waitForGroupGone = async (child, timeoutMs, label) => {
  const deadline = Date.now() + timeoutMs;
  while (groupExists(child) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  if (groupExists(child)) throw new Error(`${label} process group remained after SIGKILL`);
};

export const spawnOwnedChild = (file, args = [], options = {}) => {
  const { label = `owned child ${file}`, ...spawnOptions } = options;
  const child = spawn(file, args, {
    ...spawnOptions,
    detached: process.platform === "win32" ? false : true,
  });
  Object.defineProperty(child, ownedChild, { value: { label }, configurable: false });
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

export const terminateOwnedChild = async (child, { label = child[ownedChild]?.label ?? "owned child", gracefulMs = 1_000, hardMs = 1_000 } = {}) => {
  if (!child[ownedChild]) throw new Error(`refusing to terminate an unowned child for ${label}`);
  if (child.exitCode === null && child.signalCode === null) signalOwnedChild(child, "SIGTERM");
  const graceful = await waitForChildExit(child, gracefulMs, label);
  if (graceful && !groupExists(child)) return { escalated: false };
  signalOwnedChild(child, "SIGKILL");
  const hard = await waitForChildExit(child, hardMs, label);
  if (!hard || groupExists(child)) {
    await waitForGroupGone(child, hardMs, label);
  }
  if (child.exitCode === null && child.signalCode === null) throw new Error(`${label} did not exit after SIGKILL`);
  return { escalated: true };
};

export const runOwnedCommand = (file, args = [], options = {}) => {
  const {
    label = `command ${file} ${args.join(" ")}`.trim(),
    timeoutMs = 30_000,
    gracefulMs = 1_000,
    hardMs = 1_000,
    maxBuffer = 32 * 1024 * 1024,
    ...spawnOptions
  } = options;
  let child;
  let termination;
  let output = "";
  let errorOutput = "";
  const terminateOnce = () => termination ??= terminateOwnedChild(child, { label, gracefulMs, hardMs });
  const operation = new Promise((resolve, reject) => {
    child = spawnOwnedChild(file, args, { ...spawnOptions, label });
    let outcomeStarted = false;
    const rejectAfterCleanup = (error) => {
      if (outcomeStarted) return;
      outcomeStarted = true;
      void terminateOnce()
        .catch((cleanupError) => { error.cleanupError = asError(cleanupError); })
        .finally(() => reject(error));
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
     child.once("close", (code, signal) => {
       if (outcomeStarted) return;
       if (code === 0) { outcomeStarted = true; resolve(output); }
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
  return runBounded(label, timeoutMs, () => operation, {
    onTimeout: () => terminateOnce(),
    cleanupMs: gracefulMs + 2 * hardMs + 500,
  });
};

const requestText = ({ label, timeoutMs, requestOptions, body, maxBuffer = 256 * 1024 }) => {
  const controller = new AbortController();
  let req;
  const operation = new Promise((resolve, reject) => {
    // These are bounded, one-shot control requests. Reusing Node's global
    // keep-alive agent leaves an idle Unix socket behind after a runner has
    // finished its proof, which prevents an otherwise successful process from
    // exiting cleanly.
    req = request({ ...requestOptions, agent: false, signal: controller.signal }, (response) => {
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
    onTimeout: (timeout) => controller.abort(timeout),
  });
};

export const requestJson = async ({ host = "127.0.0.1", port, path, timeoutMs = 2_000 }) => {
  const label = `CDP HTTP GET ${path}`;
  const response = await requestText({ label, timeoutMs, requestOptions: { hostname: host, port, path, method: "GET" } });
  if (response.status < 200 || response.status >= 300) throw new Error(`${label} returned HTTP ${response.status}`);
  try { return JSON.parse(response.body); } catch (error) { throw new Error(`${label} returned invalid JSON`, { cause: error }); }
};

const ownedTempRoots = () => {
  const base = resolve(tmpdir());
  try { return [base, realpathSync(base)]; } catch { return [base]; }
};

export const assertOwnedDirectory = (path, prefix) => {
  const resolved = isString(path) ? resolve(path) : "";
  const name = basename(resolved);
  if (!resolved || !ownedTempRoots().includes(dirname(resolved)) || !name.startsWith(prefix) || name === prefix) throw new Error(`refusing an unvalidated owned temporary path: ${path}`);
  return resolved;
};

export const removeOwnedDirectory = (path, prefix) => { rmSync(assertOwnedDirectory(path, prefix), { recursive: true, force: true }); };

export { requestText };
