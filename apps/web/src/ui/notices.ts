import { useEffect, useRef } from "react";

import { tauriInvoke } from "../product-control/transport";

type Item = { readonly id: string };
type Taken = { readonly id: string };

/**
 * The window's half of the macOS notices. The Mac app posts them, takes them
 * away and sends the answers pressed inside them itself, so a notice works with
 * the window hidden or closed to the menu bar. A notice that opens Connect
 * opens its item here, also when the press started Connect and the item has not
 * been read yet.
 */
export function useNotices<T extends Item>(items: readonly T[], onOpen: (item: T | undefined) => void): void {
  const latest = useRef({ items, onOpen });
  latest.current = { items, onOpen };
  // An item the notice named that the window has not read yet, opened once it arrives.
  const waiting = useRef<string | undefined>(undefined);
  useEffect(() => {
    const take = () => {
      void tauriInvoke()?.("connect_take_notification").then((value) => {
        const taken = value as Taken | null;
        // A setup ask's prompt is already on screen in the window, so its notice only brings the window forward.
        if (!taken || taken.id.startsWith("ask-")) return;
        const item = latest.current.items.find((each) => each.id === taken.id);
        if (item || latest.current.items.length > 0) latest.current.onOpen(item);
        else {
          // Nothing read yet. One that never arrives was answered meanwhile, so the list opens instead.
          waiting.current = taken.id;
          window.setTimeout(() => { if (waiting.current === taken.id) { waiting.current = undefined; latest.current.onOpen(undefined); } }, 5000);
        }
      }, () => undefined);
    };
    window.addEventListener("connect-notification", take);
    take();
    return () => window.removeEventListener("connect-notification", take);
  }, []);
  useEffect(() => {
    if (waiting.current === undefined || items.length === 0) return;
    const item = items.find((each) => each.id === waiting.current);
    waiting.current = undefined;
    onOpen(item);
  }, [items, onOpen]);
}
