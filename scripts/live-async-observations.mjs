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

export const waitForStoppedWithState = (getPid, statePresent, timeoutMs, label, wait) => waitFor(async () => {
  const pid = await getPid();
  return !pid && statePresent();
}, timeoutMs, label, wait);
