import { createContext, useContext, useEffect, useMemo, useRef } from "react";
import { toast } from "sonner";

import type { ControlStatusV1 } from "../../../../packages/connect/src/contracts/types";
import type { HoldRequest } from "./hold";
import type { ControlTransport } from "./types";

/** Pause and the removals that wait for an Undo, for every screen that offers them. */
export interface Holds {
  readonly paused: boolean;
  /** Whether this item waits for its Undo, so it shows as already removed. */
  held(itemId: string): boolean;
  pause(paused: boolean): Promise<void>;
  /** Removes at once; answers Connect's reason when it did not. */
  remove(request: HoldRequest): Promise<string | undefined>;
}

const HoldContext = createContext<Holds | null>(null);
export const HoldProvider = HoldContext.Provider;
export const useHolds = (): Holds | null => useContext(HoldContext);

const said = (error: unknown): string => error instanceof Error && error.message ? error.message : "Connect did not answer. Try again.";

/* Each held removal has one toast with its Undo, for as long as its window
   lasts. The toast reads the hold from Connect, so a window opened again in the
   middle of one shows the rest of it, and a hold that ended goes away. */
export function useHoldControl(transport: ControlTransport, status: ControlStatusV1 | null, refresh: () => Promise<void>): Holds {
  const shown = useRef(new Set<string>());
  const held = status?.held;
  useEffect(() => {
    if (held === undefined) return;
    const live = new Set(held.map((item) => item.holdId));
    for (const id of shown.current) if (!live.has(id)) { toast.dismiss(id); shown.current.delete(id); }
    for (const item of held) {
      const left = Date.parse(item.purgeAt) - Date.now();
      if (shown.current.has(item.holdId) || left < 500) continue;
      shown.current.add(item.holdId);
      toast(`${item.label} ${item.kind === "harness" ? "detached" : item.kind === "approval_rule" ? "forgotten" : "removed"}`, {
        id: item.holdId,
        duration: left,
        action: {
          label: "Undo",
          onClick: () => void transport.action({ schema: "connect.control.v1", actionId: "removals.undo", operation: "commit", input: { holdId: item.holdId } })
            .catch((error: unknown) => { toast(said(error)); })
            .finally(() => void refresh()),
        },
      });
    }
  }, [held, refresh, transport]);
  return useMemo(() => ({
    paused: status?.paused === true,
    held: (itemId) => held?.some((item) => item.itemId === itemId) === true,
    pause: async (paused) => {
      try { await transport.action({ schema: "connect.control.v1", actionId: "product.pause", operation: "commit", input: { paused } }); }
      catch (error) { toast(said(error)); }
      finally { await refresh(); }
    },
    remove: async (request) => {
      try { await transport.action({ schema: "connect.control.v1", actionId: "removals.hold", operation: "commit", input: { ...request } }); return undefined; }
      catch (error) { return said(error); }
      finally { await refresh(); }
    },
  }), [status?.paused, held, refresh, transport]);
}
