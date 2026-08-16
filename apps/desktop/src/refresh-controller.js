const DEFAULT_VISIBLE_INTERVAL_MS = 15_000;
const DEFAULT_MAX_BACKOFF_MS = 60_000;

export const createVisibleRefreshController = ({
  refresh,
  isActive,
  isVisible,
  setTimeoutFn = globalThis.setTimeout,
  clearTimeoutFn = globalThis.clearTimeout,
  visibleIntervalMs = DEFAULT_VISIBLE_INTERVAL_MS,
  maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
  settlementIntervalMs = 1_000,
  settlementAttempts = 15,
}) => {
  const active = isActive ?? isVisible;
  let timer;
  let inFlight = false;
  let failures = 0;
  let settlementRemaining = 0;
  let wasActive = active();

  const clear = () => {
    if (timer !== undefined) {
      clearTimeoutFn(timer);
      timer = undefined;
    }
  };

  const schedule = () => {
    clear();
    if (!active()) return;
    const delay = settlementRemaining > 0 ? settlementIntervalMs : Math.min(visibleIntervalMs * (2 ** failures), maxBackoffMs);
    timer = setTimeoutFn(() => {
      timer = undefined;
      void run();
    }, delay);
  };

  const run = async () => {
    if (!active() || inFlight) return false;
    inFlight = true;
    try {
      const ok = await refresh();
      failures = ok ? 0 : Math.min(failures + 1, 8);
      if (settlementRemaining > 0) {
        settlementRemaining -= 1;
        if (!ok) settlementRemaining = 0;
      }
      return ok;
    } finally {
      inFlight = false;
      schedule();
    }
  };

  const handleActivityChange = () => {
    const nextActive = active();
    const enteredActive = !wasActive && nextActive;
    wasActive = nextActive;
    if (!nextActive) {
      clear();
      return;
    }
    if (enteredActive) void run();
  };

  return {
    start: () => void run(),
    handleVisibilityChange: handleActivityChange,
    handleFocus: handleActivityChange,
    handleBlur: handleActivityChange,
    reconcile: () => {
      if (!active()) return false;
      settlementRemaining = settlementAttempts;
      void run();
      return true;
    },
    dispose: clear,
    isRefreshing: () => inFlight,
  };
};
