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

export const waitForNewPid = (getPid, beforePid, timeoutMs, label, wait) => waitFor(async () => {
  const candidate = await getPid();
  return candidate && candidate !== beforePid ? candidate : undefined;
}, timeoutMs, label, wait);

const connectControlSocket = (socketPath) => new Promise((resolve, reject) => {
  const socket = createConnection(socketPath);
  socket.once("connect", () => { socket.destroy(); resolve(true); });
  socket.once("error", reject);
});

export const waitForControlSocket = (socketPath, timeoutMs, label, connect = connectControlSocket, wait) => waitFor(async () => {
  try {
    await connect(socketPath);
    return true;
  } catch {
    return undefined;
  }
}, timeoutMs, label, wait);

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

export const waitForStoppedWithState = async (getPid, observeState, completionPredicate, timeoutMs, label, wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))) => {
  const deadline = Date.now() + timeoutMs;
  let lastObservedState;
  while (Date.now() < deadline) {
    const processPresent = Boolean(await getPid());
    lastObservedState = await observeState();
    if (!processPresent && completionPredicate(lastObservedState)) return lastObservedState;
    await wait(50);
  }
  const error = new Error(`timed out waiting for ${label}`);
  error.last_observed_state = lastObservedState;
  throw error;
};
