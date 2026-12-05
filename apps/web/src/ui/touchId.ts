import { useEffect, useState } from "react";
import { toast } from "sonner";

import { confirmAgain } from "../product-control/plain";
import { tauriInvoke } from "../product-control/transport";

/** Touch ID for approvals lives in the Mac app, which asks for Touch ID before it turns off. Null: this app has none (Linux). */
export function useTouchId(): readonly [boolean | null | undefined, () => void] {
  const [on, setOn] = useState<boolean | null>();
  useEffect(() => { void tauriInvoke()?.("connect_touch_id").then((value) => setOn(value === true), () => setOn(null)); }, []);
  const flip = () => {
    const invoke = tauriInvoke();
    if (!invoke || typeof on !== "boolean") return;
    void invoke("connect_set_touch_id", { on: !on }).then((value) => setOn(value === true), () => toast(confirmAgain("Touch ID for approvals")));
  };
  return [on, flip];
}
