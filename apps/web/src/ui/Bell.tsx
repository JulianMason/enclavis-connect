import type { Attend } from "../data/types";
import { ICONS } from "./icons";

/* ==================== the one place everything that wants you is counted ====

   Every failed check, every waiting approval and every update already had a
   page. What it did not have was a way of knowing the page had anything on it
   without walking to Home and reading the band. So a person deep in an agent's
   settings found out about a blocked install by leaving and coming back.

   This is a count and nothing else. It does not say what happened, because the
   page it opens says that properly and a badge that tries to say it as well is
   a sentence squeezed into a circle. It is absent when the count is nought,
   for the reason the band on Home is absent: a control that says "all clear"
   every day is a control people stop reading. */

export function Bell({ list, open, onOpen }: {
  list: Attend[];
  /** Whether the page it opens is the page you are already on. */
  open: boolean;
  onOpen: () => void;
}) {
  if (!list.length) return null;
  /* The worst thing in the list is what the dot is coloured by, because a
     blocked install and a waiting update are not the same morning and one
     colour for both would tell you nothing. */
  const worst = list.some((i) => i.level === "Blocked")
    ? "blocked"
    : list.some((i) => i.level === "Degraded") ? "degraded" : "waiting";
  return (
    <button
      className={`bell ${worst}${open ? " on" : ""}`}
      aria-expanded={open}
      title={list.length === 1 ? "One thing needs you" : `${list.length} things need you`}
      aria-label={list.length === 1 ? "One thing needs you" : `${list.length} things need you`}
      onClick={onOpen}
    >
      {ICONS["bell"]}
      <span className="bell-num num">{list.length}</span>
    </button>
  );
}
