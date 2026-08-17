import { createConnection } from "node:net";

const requiredLifecycleFields = ["schema", "stage", "action", "status", "signal", "stderr", "stderr_truncated", "deadline_fired"];

export const parseC0LifecycleSidecarResult = (value, expectedAction) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("malformed C0 lifecycle result: expected an object");
  if (requiredLifecycleFields.some((field) => !Object.prototype.hasOwnProperty.call(value, field))) throw new Error("malformed C0 lifecycle result: required field is missing");
  if (value.schema !== "C0LifecycleSidecarResultV1") throw new Error("malformed C0 lifecycle result: wrong schema");
  if (value.stage !== "lifecycle") throw new Error("malformed C0 lifecycle result: wrong stage");
  if (typeof expectedAction === "string" && value.action !== expectedAction) throw new Error(`malformed C0 lifecycle result: wrong action, expected ${expectedAction}`);
  if (typeof value.action !== "string") throw new Error("malformed C0 lifecycle result: action must be a string");
  if (value.status !== null && !Number.isInteger(value.status)) throw new Error("malformed C0 lifecycle result: status must be an integer or null");
  if (value.signal !== null && !Number.isInteger(value.signal)) throw new Error("malformed C0 lifecycle result: signal must be an integer or null");
  if (typeof value.stderr !== "string") throw new Error("malformed C0 lifecycle result: stderr must be a string");
  if (typeof value.stderr_truncated !== "boolean") throw new Error("malformed C0 lifecycle result: stderr_truncated must be a boolean");
  if (typeof value.deadline_fired !== "boolean") throw new Error("malformed C0 lifecycle result: deadline_fired must be a boolean");
  return value;
};

export const waitFor = async (predicate, timeoutMs = 10_000, label = "live acceptance state", wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await wait(50);
  }
  throw new Error(`timed out waiting for ${label}`);
};

const connectControlSocket = (socketPath) => new Promise((resolve, reject) => {
  const socket = createConnection(socketPath);
  socket.once("connect", () => { socket.destroy(); resolve(true); });
  socket.once("error", reject);
});

export const waitForReadyPid = async (getPid, beforePid, socketPath, timeoutMs, label, connect = connectControlSocket, wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))) => {
  const deadline = Date.now() + timeoutMs;
  let lastObservedPid;
  while (Date.now() < deadline) {
    const candidate = await getPid();
    if (candidate && candidate !== beforePid) {
      lastObservedPid = candidate;
      try {
        await connect(socketPath);
        const confirmedPid = await getPid();
        lastObservedPid = confirmedPid;
        if (confirmedPid === candidate) return candidate;
      } catch {
        // The candidate is not ready yet. Re-read the candidate on the next poll.
      }
    }
    await wait(50);
  }
  const error = new Error(`timed out waiting for ${label}`);
  error.last_observed_pid = lastObservedPid;
  throw error;
};

export const waitForStoppedWithState = async (getPid, observeState, completionPredicate, timeoutMs, label, wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)), observeLifecycle = async () => undefined, lifecycleAction) => {
  const deadline = Date.now() + timeoutMs;
  let lastObservedState;
  let lastLifecycleOutcome;
  while (Date.now() < deadline) {
    const processPresent = Boolean(await getPid());
    lastObservedState = await observeState();
    const observedLifecycle = await observeLifecycle();
    lastLifecycleOutcome = observedLifecycle === undefined ? undefined : parseC0LifecycleSidecarResult(observedLifecycle, lifecycleAction);
    if (lastLifecycleOutcome && (lastLifecycleOutcome.status !== 0 || lastLifecycleOutcome.signal !== null || lastLifecycleOutcome.deadline_fired === true)) {
      const error = new Error(`lifecycle action failed while waiting for ${label}`);
      error.last_observed_state = lastObservedState;
      error.last_lifecycle_outcome = lastLifecycleOutcome;
      throw error;
    }
    if (!processPresent && (!lifecycleAction || lastLifecycleOutcome) && completionPredicate(lastObservedState)) return lastObservedState;
    await wait(50);
  }
  const error = new Error(`timed out waiting for ${label}`);
  error.last_observed_state = lastObservedState;
  error.last_lifecycle_outcome = lastLifecycleOutcome;
  throw error;
};
