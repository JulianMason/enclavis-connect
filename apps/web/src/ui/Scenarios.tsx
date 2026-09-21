import { useEffect, useState } from "react";

import { STAGES } from "../data/stages";

/* ==================== the scenario switcher ====================
   Every state Home can be in is written down, and this opens any of them at
   once. It exists because a crash, a denied keychain and a slow start cannot
   be produced to order on a working machine, and a state nobody can look at is
   a state nobody has designed.

   It is a chord and nothing else. There is no query string, so no scenario can
   ride into a real window on a link somebody pasted, and nothing about it
   appears on screen until it is asked for. */

export function Scenarios({ stage, setStage }: {
  stage: string;
  setStage: (key: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [find, setFind] = useState("");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setFind("");
        setOpen((was) => !was);
        return;
      }
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (!open) return null;
  const hits = STAGES.filter((s) => (s.title + s.key).toLowerCase().includes(find.toLowerCase()));
  return (
    <div className="scrim" onClick={() => setOpen(false)}>
      <div className="palette" onClick={(e) => e.stopPropagation()}>
        <input
          autoFocus value={find} placeholder="Scenario"
          onChange={(e) => setFind(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && hits[0]) { setStage(hits[0].key); setOpen(false); }
          }}
        />
        <ul>
          {hits.map((s) => (
            <li key={s.key}>
              <button
                className={s.key === stage ? "on" : ""}
                onClick={() => { setStage(s.key); setOpen(false); }}
              >
                <span>{s.title}</span>
                <span className="pal-key">{s.key}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
