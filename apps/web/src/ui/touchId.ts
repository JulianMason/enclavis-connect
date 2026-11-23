import { useEffect, useState } from "react";
import { toast } from "sonner";

import { confirmAgain } from "../product-control/plain";
import { tauriInvoke } from "../product-control/transport";

/** Touch ID for approvals lives in the Mac app, which asks for Touch ID before it turns off. */
export function useTouchId(): readonly [boolean | undefined, () => void] {
  const [on, setOn] = useState<boolean>();
  useEffect(() => { void tauriInvoke()?.("connect_touch_id").then((value) => setOn(value === true), () => undefined); }, []);
  const flip = () => {
    const invoke = tauriInvoke();
    if (!invoke || on === undefined) return;
    void invoke("connect_set_touch_id", { on: !on }).then((value) => setOn(value === true), () => toast(confirmAgain("Touch ID for approvals")));
  };
  return [on, flip];
}
