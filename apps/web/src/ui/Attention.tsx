import { useState } from "react";

import type { Attend } from "../data/types";
import { ICONS, markIn } from "./icons";

/* ==================== what wants you ====================
   This band is empty far more often than it is full, and when it is empty it
   is gone: no heading, no reassuring line, no space held open. A section that
   says "nothing needs you" every day teaches people to stop reading it, and
   then it says nothing on the day it matters.

   Each item is one sentence about what happened, one about what it costs, and
   one thing to do. The engineering behind it is folded away. A person who
   cannot sign in is not helped by a status code, and a person who wants the
   status code knows to ask for it. */

export function Attention({ list, onGo, onAll, still, all = false }: {
  list: Attend[];
  onGo: (item: Attend) => void;
  still: boolean;
  /* Home carries three. A wall of problems is not a calm home screen, and
     the rest are one click away on a page that has room for them. */
  onAll?: () => void;
  all?: boolean;
}) {
  /* One open at a time. Two sets of technical detail side by side is a log,
     and a log is what this band exists to keep off the screen. */
  const [shown, setShown] = useState<string | null>(null);
  if (!list.length) return null;
  const seen = all ? list : list.slice(0, 3);
  const rest = list.length - seen.length;
  return (
    <div className={`list attend${still ? " still" : ""}`} role="list" aria-label="Needs attention">
      {seen.map((item) => (
        /* The same three parts every row in this app has: whose it is, what
           is going on, and the one thing you would do about it. */
        <div key={item.id} role="listitem" className={`at at-${item.level.toLowerCase()}`}>
          <div className="row">
            <span className="ava">{markIn(item)}</span>
            <span className="what"><b>{item.title}</b><span>{item.body}</span></span>
            {item.detail ? (
              <button
                type="button" className={`btn round sm at-more${shown === item.id ? " on" : ""}`}
                aria-expanded={shown === item.id}
                aria-label={shown === item.id ? "Hide the technical detail" : "Technical detail"}
                title={shown === item.id ? "Hide the technical detail" : "Technical detail"}
                onClick={() => setShown(shown === item.id ? null : item.id)}
              >{ICONS["down"]}</button>
            ) : null}
            <button type="button" className="btn sm" aria-label={`${item.act}: ${item.title}`} onClick={() => onGo(item)}>{item.act}</button>
          </div>
          {shown === item.id && item.detail ? <p className="at-tech">{item.detail}</p> : null}
        </div>
      ))}
      {rest > 0 ? (
        <button type="button" className="row at-rest" onClick={onAll}>
          <span className="what"><b>{rest === 1 ? "One more thing needs you" : `${rest} more things need you`}</b></span>
        </button>
      ) : null}
    </div>
  );
}
