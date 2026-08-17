import { createConnection } from "node:net";
import { redactHostPaths } from "./host-path.mjs";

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
  let lastProbeCause;
  let lastObservedValue;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      lastObservedValue = value;
      if (value?.status === "probe_error") lastProbeCause = value;
      else if (value) return value;
    } catch (error) { lastProbeCause = probeDiagnostic(error); }
    await wait(50);
  }
  const error = new Error(`timed out waiting for ${label}; last_probe_cause=${JSON.stringify(lastProbeCause ?? { status: "none" })}; last_observed_state=${JSON.stringify(lastObservedValue ?? null)}`);
  error.last_probe_cause = lastProbeCause;
  error.last_observed_state = lastObservedValue;
  throw error;
};

const probeDiagnostic = (error) => ({ status: "probe_error", message: redactHostPaths(String(error?.message ?? error)).slice(0, 400), code: error?.code ?? null, signal: error?.signal ?? null });
const probeObservationFor = (source, value) => source?.probeObservation ?? (value === undefined ? { status: "expected_absence" } : { status: "observed", value });
const nestedProbeError = (value) => value && typeof value === "object" ? value.status === "probe_error" ? value : Object.values(value).map(nestedProbeError).find(Boolean) : undefined;

const connectControlSocket = (socketPath) => new Promise((resolve, reject) => {
  const socket = createConnection(socketPath);
  socket.once("connect", () => { socket.destroy(); resolve(true); });
  socket.once("error", reject);
});

export const waitForReadyPid = async (getPid, beforePid, socketPath, timeoutMs, label, connect = connectControlSocket, wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))) => {
  const deadline = Date.now() + timeoutMs;
  let lastObservedPid;
  let lastPidObservation;
  let lastConnectionObservation;
  while (Date.now() < deadline) {
    let candidate;
    try { candidate = await getPid(); } catch (error) { getPid.probeObservation = probeDiagnostic(error); }
    lastPidObservation = getPid.probeObservation ?? probeObservationFor(getPid, candidate);
    if (candidate && candidate !== beforePid) {
      lastObservedPid = candidate;
      try {
        await connect(socketPath);
        const confirmedPid = await getPid();
        lastObservedPid = confirmedPid;
        if (confirmedPid === candidate) return candidate;
      } catch (error) {
        lastConnectionObservation = probeDiagnostic(error);
        // The candidate is not ready yet. Re-read the candidate on the next poll.
      }
    }
    await wait(50);
  }
  const lastProbeCause = lastConnectionObservation ?? lastPidObservation;
  const error = new Error(`timed out waiting for ${label}; last_probe_cause=${JSON.stringify(lastProbeCause ?? { status: "none" })}; last_observed_pid=${lastObservedPid ?? null}`);
  error.last_observed_pid = lastObservedPid;
  error.last_probe_cause = lastProbeCause;
  throw error;
};

export const waitForStoppedWithState = async (getPid, observeState, completionPredicate, timeoutMs, label, wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)), observeLifecycle = async () => undefined, lifecycleAction) => {
  const deadline = Date.now() + timeoutMs;
  let lastObservedState;
  let lastLifecycleOutcome;
  let lastProbeCause;
  while (Date.now() < deadline) {
    let observedPid;
    try { observedPid = await getPid(); } catch (error) { getPid.probeObservation = probeDiagnostic(error); }
    const pidObservation = getPid.probeObservation ?? probeObservationFor(getPid, observedPid);
    const processPresent = Boolean(observedPid);
    try { lastObservedState = await observeState(); } catch (error) { lastObservedState = probeDiagnostic(error); }
    const stateProbeError = nestedProbeError(lastObservedState);
    lastProbeCause = pidObservation.status === "probe_error" ? pidObservation : stateProbeError;
    const observedLifecycle = await observeLifecycle();
    lastLifecycleOutcome = observedLifecycle === undefined ? undefined : parseC0LifecycleSidecarResult(observedLifecycle, lifecycleAction);
    if (lastLifecycleOutcome && (lastLifecycleOutcome.status !== 0 || lastLifecycleOutcome.signal !== null || lastLifecycleOutcome.deadline_fired === true)) {
      const error = new Error(`lifecycle action failed while waiting for ${label}`);
      error.last_observed_state = lastObservedState;
      error.last_lifecycle_outcome = lastLifecycleOutcome;
      throw error;
    }
    if (!lastProbeCause && !processPresent && (!lifecycleAction || lastLifecycleOutcome) && completionPredicate(lastObservedState)) return lastObservedState;
    await wait(50);
  }
  const error = new Error(`timed out waiting for ${label}; last_probe_cause=${JSON.stringify(lastProbeCause ?? { status: "none" })}; last_observed_state=${JSON.stringify(lastObservedState ?? null)}`);
  error.last_observed_state = lastObservedState;
  error.last_lifecycle_outcome = lastLifecycleOutcome;
  error.last_probe_cause = lastProbeCause;
  throw error;
};
