import { useState, type ReactNode } from "react";
import { shell } from "../shell";
import { ICONS } from "./icons";

/** A warning in a sheet or panel. It always carries the warn mark, so colour is never the only sign of trouble.
 *  A warning with a fix carries the button that does it. */
export function WarnNote({ role, children, fix }: { role?: "alert" | "status"; children: ReactNode; fix?: ReactNode }) {
  return <p className="acct-note warn" role={role}>{ICONS["warn"]}<span>{children}</span>{fix ? <span className="note-fix">{fix}</span> : null}</p>;
}

/** An exact name the owner may need in their own tools, offered to copy rather than read. */
export function CopyName({ name, label = "Copy branch name", className = "field-act" }: { name: string; label?: string; className?: string }) {
  const [result, setResult] = useState<{ name: string; ok: boolean }>();
  const copy = async () => setResult({ name, ok: await shell.copy(name).catch(() => "no") === "done" });
  return <button type="button" className={className} aria-live="polite" onClick={() => void copy()}>{result?.name !== name ? label : result.ok ? "Copied" : "Copy failed. Retry"}</button>;
}
