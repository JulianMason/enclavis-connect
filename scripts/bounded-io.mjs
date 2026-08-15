import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ownedChild = Symbol("enclavis-connect-owned-child");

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

export const runBounded = (label, timeoutMs, operation, { onTimeout } = {}) => {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError(`${label} requires a positive timeout`);
  return new Promise((resolve, reject) => {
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
      Promise.resolve()
        .then(() => onTimeout?.(timeout))
        .catch((cleanupError) => { timeout.cleanupError = asError(cleanupError); })
        .then(() => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(timeout);
        });
    }, timeoutMs);
    Promise.resolve()
      .then(operation)
      .then((value) => finish(resolve, value), (error) => finish(reject, error));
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
  let output = "";
  let errorOutput = "";
  const operation = new Promise((resolve, reject) => {
    child = spawnOwnedChild(file, args, { ...spawnOptions, label });
    let outcomeStarted = false;
    const rejectAfterCleanup = (error) => {
      if (outcomeStarted) return;
      outcomeStarted = true;
      void terminateOwnedChild(child, { label, gracefulMs, hardMs })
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
      else rejectAfterCleanup(new Error(`${label} exited with ${signal ?? `code ${code ?? "unknown"}`}${errorOutput.trim() ? `: ${errorOutput.trim().slice(0, 500)}` : ""}`));
    });
  });
  return runBounded(label, timeoutMs, () => operation, {
    onTimeout: () => terminateOwnedChild(child, { label, gracefulMs, hardMs }),
  });
};

const requestText = ({ label, timeoutMs, requestOptions, body }) => {
  const controller = new AbortController();
  let req;
  const operation = new Promise((resolve, reject) => {
    req = request({ ...requestOptions, signal: controller.signal }, (response) => {
      let value = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { value += chunk; });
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

export const removeOwnedDirectory = (path, prefix) => {
  const expectedPrefix = join(tmpdir(), prefix);
  if (!path.startsWith(expectedPrefix) || path === tmpdir()) throw new Error(`refusing to remove an unvalidated owned temporary path: ${path}`);
  rmSync(path, { recursive: true, force: true });
};

export { requestText };
