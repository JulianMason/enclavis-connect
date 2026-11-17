import { useEffect, useRef } from "react";

import { tauriInvoke } from "../product-control/transport";
import type { TrustControl } from "./Trust";

type Item = { readonly id: string; readonly title: string; readonly body: string };

/* Which switch on the Trust page covers an item: an approval, or something else that waits for the person. */
const kindOf = (id: string): "notify_approvals" | "notify_needs" | undefined =>
  id.startsWith("approval-") ? "notify_approvals" : /^(built-tools-waiting|schedule-|authorization-)/.test(id) ? "notify_needs" : undefined;

/* The Mac app posts the notice. A page in the browser has no notices, so it only logs what it would post. */
const send = (command: "connect_notify" | "connect_unnotify", args: { id: string; title?: string; body?: string }): void => {
  const invoke = tauriInvoke();
  if (invoke) void invoke(command, args).catch(() => undefined);
  else console.info(`connect notice ${command === "connect_notify" ? `post ${args.id}: ${args.title}` : `remove ${args.id}`}`);
};

/**
 * One macOS notice for each approval or item that waits for the person, and
 * only while it waits: an answered item takes its notice away. The title and
 * line are the item's own, which never carry input, secrets or ids. A click
 * opens the item. Each kind has its own switch on the Trust page, read again
 * whenever the product changes, so a switch turned back on posts at once.
 */
export function useNotices<T extends Item>(items: readonly T[], trust: TrustControl | undefined, onOpen: (item: T | undefined) => void, changed?: unknown): void {
  const posted = useRef(new Map<string, string>());
  const latest = useRef({ items, onOpen });
  latest.current = { items, onOpen };
  const key = items.map((item) => `${item.id}\n${item.title}`).join("\n");
  useEffect(() => {
    if (trust === undefined) return;
    let live = true;
    void trust.read().then((read) => {
      if (!live) return;
      const now = new Map(latest.current.items.flatMap((item) => { const kind = kindOf(item.id); return kind !== undefined && read.home[kind] !== false ? [[item.id, item] as const] : []; }));
      for (const id of [...posted.current.keys()]) if (!now.has(id)) { send("connect_unnotify", { id }); posted.current.delete(id); }
      for (const [id, item] of now) if (posted.current.get(id) !== item.title) { send("connect_notify", { id, title: item.title.replace(" asks to use ", " wants to use "), body: item.body }); posted.current.set(id, item.title); }
    }, () => undefined);
    return () => { live = false; };
  }, [key, trust, changed]);
  useEffect(() => {
    const take = () => { void tauriInvoke()?.("connect_take_notification").then((id) => latest.current.onOpen(latest.current.items.find((item) => item.id === id)), () => undefined); };
    window.addEventListener("connect-notification", take);
    return () => window.removeEventListener("connect-notification", take);
  }, []);
}
