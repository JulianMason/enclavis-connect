import { useState } from "react";

import { WarnNote } from "./Note";

/**
 * Rename one thing in place, and when it has one, the line agents read about
 * it. Save answers Connect's reason when it said no, and the form stays open.
 */
export function Rename({ name, description, hint, onSave, onCancel }: {
  name: string;
  description?: string;
  hint?: string;
  onSave: (name: string, description: string) => Promise<string | undefined>;
  onCancel: () => void;
}) {
  const [label, setLabel] = useState(name);
  const [line, setLine] = useState(description ?? "");
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | undefined>();
  const save = async () => {
    setBusy(true);
    setRefused(undefined);
    const said = await onSave(label.trim(), line.trim());
    setBusy(false);
    if (said === undefined) onCancel(); else setRefused(said);
  };
  return (
    <form className="sched-form" onSubmit={(event) => { event.preventDefault(); void save(); }} onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onCancel(); } }}>
      {refused ? <WarnNote role="alert">{refused}</WarnNote> : null}
      <div className="field">
        <label htmlFor="rename-name">Name</label>
        <input id="rename-name" value={label} maxLength={128} autoFocus spellCheck={false} autoComplete="off" onChange={(event) => setLabel(event.target.value)} />
      </div>
      {description === undefined ? null : (
        <div className="field">
          <label htmlFor="rename-line">For agents</label>
          <input id="rename-line" value={line} maxLength={300} placeholder="What it is for, in one line" onChange={(event) => setLine(event.target.value)} />
        </div>
      )}
      {hint ? <p className="k-said">{hint}</p> : null}
      <div className="note-acts">
        <button type="submit" className="cta" disabled={busy || label.trim() === ""}>{busy ? "Working" : "Save"}</button>
        <button type="button" className="pill" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}
