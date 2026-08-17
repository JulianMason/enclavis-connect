import { createConnection } from "node:net";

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

export const waitForStoppedWithState = async (getPid, observeState, completionPredicate, timeoutMs, label, wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)), observeLifecycle = async () => undefined) => {
  const deadline = Date.now() + timeoutMs;
  let lastObservedState;
  let lastLifecycleOutcome;
  while (Date.now() < deadline) {
    const processPresent = Boolean(await getPid());
    lastObservedState = await observeState();
    lastLifecycleOutcome = await observeLifecycle();
    if (lastLifecycleOutcome && (lastLifecycleOutcome.status !== 0 || lastLifecycleOutcome.signal !== null || lastLifecycleOutcome.deadline_fired === true || lastLifecycleOutcome.error)) {
      const error = new Error(`lifecycle action failed while waiting for ${label}`);
      error.last_observed_state = lastObservedState;
      error.last_lifecycle_outcome = lastLifecycleOutcome;
      throw error;
    }
    if (!processPresent && completionPredicate(lastObservedState)) return lastObservedState;
    await wait(50);
  }
  const error = new Error(`timed out waiting for ${label}`);
  error.last_observed_state = lastObservedState;
  error.last_lifecycle_outcome = lastLifecycleOutcome;
  throw error;
};
