import { useEffect, useState } from "react";
import { toast } from "sonner";

import { confirmAgain } from "../product-control/plain";
import { tauriInvoke } from "../product-control/transport";

/** Touch ID for approvals lives in the Mac app, which asks for Touch ID before it turns off. Null: this app has none (Linux). */
export function useTouchId(): readonly [boolean | null | undefined, () => void] {
  const [on, setOn] = useState<boolean | null>();
  useEffect(() => {
    const invoke = tauriInvoke();
    if (!invoke) return;
    let revision = 0;
    const read = () => {
      const id = ++revision;
      void invoke("connect_touch_id").then((value) => {
        if (id === revision) setOn(typeof value === "boolean" ? value : undefined);
      }, (reason: unknown) => {
        if (id === revision) setOn(reason === "touch_id_needs_mac" ? null : undefined);
      });
    };
    read();
    window.addEventListener("focus", read);
    window.addEventListener("connect-shown", read);
    window.addEventListener("connect-touch-changed", read);
    return () => { revision++; window.removeEventListener("focus", read); window.removeEventListener("connect-shown", read); window.removeEventListener("connect-touch-changed", read); };
  }, []);
  const flip = () => {
    const invoke = tauriInvoke();
    if (!invoke || typeof on !== "boolean") return;
    void invoke("connect_set_touch_id", { on: !on }).catch(() => toast(confirmAgain("Touch ID for approvals")))
      .finally(() => window.dispatchEvent(new Event("connect-touch-changed")));
  };
  return [on, flip];
}
