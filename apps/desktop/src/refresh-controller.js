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
}) => {
  const active = isActive ?? isVisible;
  let timer;
  let inFlight = false;
  let failures = 0;

  const clear = () => {
    if (timer !== undefined) {
      clearTimeoutFn(timer);
      timer = undefined;
    }
  };

  const schedule = () => {
    clear();
    if (!active()) return;
    const delay = Math.min(visibleIntervalMs * (2 ** failures), maxBackoffMs);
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
      return ok;
    } finally {
      inFlight = false;
      schedule();
    }
  };

  return {
    start: () => void run(),
    handleVisibilityChange: () => {
      if (active()) void run();
      else clear();
    },
    handleFocus: () => {
      if (active()) void run();
    },
    handleBlur: clear,
    dispose: clear,
    isRefreshing: () => inFlight,
  };
};
