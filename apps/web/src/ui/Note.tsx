import type { ReactNode } from "react";
import { ICONS } from "./icons";

/** A warning in a sheet or panel. It always carries the warn mark, so colour is never the only sign of trouble. */
export function WarnNote({ role, children }: { role?: "alert" | "status"; children: ReactNode }) {
  return <p className="acct-note warn" role={role}>{ICONS["warn"]}<span>{children}</span></p>;
}
