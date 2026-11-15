import { useCallback, useRef, useState } from "react";

/** Slow work a press starts runs once. A second press before it ends does
    nothing, even inside one frame, because the lock is a ref and not state. */
export const useOnce = () => {
  const inFlight = useRef(false);
  const [working, setWorking] = useState(false);
  const once = useCallback((work: () => unknown): void => {
    if (inFlight.current) return;
    inFlight.current = true; setWorking(true);
    void Promise.resolve().then(work).finally(() => { inFlight.current = false; setWorking(false); });
  }, []);
  const running = useCallback(() => inFlight.current, []);
  return { working, once, running };
};
