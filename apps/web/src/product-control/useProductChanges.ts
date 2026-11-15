import { useEffect, useRef, useState } from "react";

import type { ControlTransport } from "./types";

/* ==================== read again when a Skill copy changes ====================

   The Skills and Packages pages show what each harness's folder holds, and
   that changes when another window, a terminal or Connect itself writes a
   copy. Rather than ask on a timer, the window asks Connect to answer when its
   records change, and reads the status again then.

   There is one waiter per window. It starts when one of those pages can be
   seen and stops when it cannot; a call already held finishes on its own, and
   a page shown again in the meantime keeps that same waiter rather than
   starting a second. A call that fails waits longer each time before it asks
   again, and the page falls back to the timed read until one answers. A new
   start of Connect answers at once as a change, so its new count is read. */

type Mark = { readonly boot: string; readonly revision: number };
type ProductChangeV1 = { readonly schema: "ProductChangeV1"; readonly boot: string; readonly revision: number; readonly changed: boolean };

const FIRST_WAIT_MS = 1_000;
const LONGEST_WAIT_MS = 30_000;

/** Whether the waiter is answering, so the caller can stop its timed read while it is. */
export const useProductChanges = (transport: ControlTransport, refresh: () => Promise<void>, watching: boolean): boolean => {
  const [answering, setAnswering] = useState(false);
  const loop = useRef({ wanted: false, running: false });
  const latest = useRef(refresh);
  latest.current = refresh;
  useEffect(() => {
    const state = loop.current;
    const run = async () => {
      if (state.running) return;
      state.running = true;
      let mark: Mark | undefined;
      let wait = FIRST_WAIT_MS;
      try {
        while (state.wanted) {
          try {
            const answer = await transport.action<ProductChangeV1>({ schema: "connect.control.v1", actionId: "product.changes", operation: "query", input: mark === undefined ? {} : { after: mark } });
            /* The first answer only marks where the page starts, so it reads once to close the gap since the last timed read. */
            const first = mark === undefined;
            mark = { boot: answer.boot, revision: answer.revision };
            wait = FIRST_WAIT_MS;
            setAnswering(true);
            if ((first || answer.changed) && state.wanted) await latest.current();
          } catch {
            setAnswering(false);
            mark = undefined;
            await new Promise((resolve) => window.setTimeout(resolve, wait));
            wait = Math.min(wait * 2, LONGEST_WAIT_MS);
          }
        }
      } finally {
        state.running = false;
        setAnswering(false);
      }
    };
    /* The desktop web view can call its window hidden and never say it came back, so the shell saying it was shown, or the window taking focus, counts as seen too. */
    let seen = document.visibilityState === "visible";
    const settle = () => {
      state.wanted = watching && seen;
      if (state.wanted) void run();
    };
    const look = () => { seen = document.visibilityState === "visible"; settle(); };
    const shown = () => { seen = true; settle(); };
    settle();
    document.addEventListener("visibilitychange", look);
    window.addEventListener("focus", shown);
    window.addEventListener("connect-shown", shown);
    return () => {
      document.removeEventListener("visibilitychange", look);
      window.removeEventListener("focus", shown);
      window.removeEventListener("connect-shown", shown);
      state.wanted = false;
    };
  }, [transport, watching]);
  return answering;
};
