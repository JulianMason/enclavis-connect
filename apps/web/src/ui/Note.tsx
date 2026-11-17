import { useState, type ReactNode } from "react";
import { ICONS } from "./icons";

/** A warning in a sheet or panel. It always carries the warn mark, so colour is never the only sign of trouble. */
export function WarnNote({ role, children }: { role?: "alert" | "status"; children: ReactNode }) {
  return <p className="acct-note warn" role={role}>{ICONS["warn"]}<span>{children}</span></p>;
}

/** An exact name the owner may need in their own tools, offered to copy rather than read. */
export function CopyName({ name, label = "Copy branch name", className = "field-act" }: { name: string; label?: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  return <button type="button" className={className} onClick={() => void navigator.clipboard?.writeText(name).then(() => setCopied(true))}>{copied ? "Copied" : label}</button>;
}
