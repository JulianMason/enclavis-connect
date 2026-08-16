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
