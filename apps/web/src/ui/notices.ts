import { useEffect, useRef } from "react";

import { tauriInvoke } from "../product-control/transport";

type Item = { readonly id: string; readonly controlApproval?: { readonly authorityId?: string; readonly invocationId: string; readonly continuationId: string } };
type Taken = { readonly id: string; readonly answer?: "allow" | "deny" };

/**
 * The window's half of the macOS notices. The Mac app posts and takes them
 * away itself, from what Connect says waits, so a notice comes with the window
 * hidden or closed to the menu bar. A click opens the item here. Allow once or
 * Deny pressed inside an approval's notice answers it through the same gate as
 * the card; one the gate refuses asks the Mac app to post that notice again.
 */
export function useNotices<T extends Item>(items: readonly T[], onOpen: (item: T | undefined) => void): void {
  const latest = useRef({ items, onOpen });
  latest.current = { items, onOpen };
  useEffect(() => {
    const answer = (item: T, approval: NonNullable<Item["controlApproval"]>, decision: "approve" | "deny") => {
      const input = { ...(approval.authorityId ? { authorityId: approval.authorityId } : {}), invocationId: approval.invocationId, continuationId: approval.continuationId, decision };
      void tauriInvoke()?.("connect_control", { envelope: { schema: "connect.control.v1", actionId: "invocations.resume", operation: "resume", input } }).catch(() => tauriInvoke()?.("connect_notice_again", { id: item.id }));
    };
    const take = () => {
      void tauriInvoke()?.("connect_take_notification").then((value) => {
        const taken = value as Taken | null;
        const item = latest.current.items.find((each) => each.id === taken?.id);
        if (item?.controlApproval && taken?.answer) answer(item, item.controlApproval, taken.answer === "allow" ? "approve" : "deny");
        else latest.current.onOpen(item);
      }, () => undefined);
    };
    window.addEventListener("connect-notification", take);
    return () => window.removeEventListener("connect-notification", take);
  }, []);
}
