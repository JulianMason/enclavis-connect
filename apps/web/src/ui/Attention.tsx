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
  /* Home carries two. A wall of six problems is not a calm home screen, and
     the rest are one click away on a page that has room for them. */
  onAll?: () => void;
  all?: boolean;
}) {
  /* One open at a time. Two sets of technical detail side by side is a log,
     and a log is what this band exists to keep off the screen. */
  const [shown, setShown] = useState<string | null>(null);
  if (!list.length) return null;
  /* Home carries one. Five nodes and a queue of problems do not both fit on a
     screen that is meant to be calm, and the rest are one click away on a page
     with room for them. */
  const SHOW = 1;
  const seen = all ? list : list.slice(0, SHOW);
  const rest = list.length - seen.length;
  return (
    <section className={`attend${still ? " still" : ""}`} aria-label="Needs attention">
      {all ? null : <h2>{list.length === 1 ? "One thing needs you" : `${list.length} things need you`}</h2>}
      <ul>
        {seen.map((item) => (
          /* The same three parts every row in this app has: whose it is, what
             is going on, and the one thing you would do about it. It used to
             be a tinted block with a coloured bar down the side, which is the
             shape every website uses for an error and no other row here uses
             for anything. */
          <li key={item.id} className={`at at-${item.level.toLowerCase()}`}>
            <div className="at-top">
              <div className="row-face">
                <span className="ava solo">{markIn(item)}</span>
                <div className="at-say">
                  <h3>{item.title}</h3>
                  <p>{item.body}</p>
                </div>
              </div>
              <div className="at-acts">
                <button className="get" aria-label={`${item.act}: ${item.title}`} onClick={() => onGo(item)}>{item.act}</button>
                {item.detail ? (
                  <button
                    className={`dot at-more${shown === item.id ? " on" : ""}`}
                    aria-expanded={shown === item.id}
                    title={shown === item.id ? "Hide the technical detail" : "Technical detail"}
                    onClick={() => setShown(shown === item.id ? null : item.id)}
                  >{ICONS["down"]}</button>
                ) : <span className="at-seat" aria-hidden={true} />}
              </div>
            </div>
            {shown === item.id && item.detail ? <p className="at-tech">{item.detail}</p> : null}
          </li>
        ))}
      </ul>
      {rest > 0 ? (
        <button className="at-rest" onClick={onAll}>
          {rest === 1 ? "One more thing needs you" : `${rest} more things need you`}
        </button>
      ) : null}
    </section>
  );
}
