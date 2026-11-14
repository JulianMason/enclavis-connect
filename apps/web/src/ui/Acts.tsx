import { useState } from "react";

import { actsIn, areaWord, ASKS, countActs, floorFor, floorNote, RULES, rulesAt, SHUT } from "../data/acts";
import { serviceOf } from "../data/links";
import type { Rule, Thing } from "../data/types";
import { ICONS } from "./icons";

/* The rule wears its own state, so the word is never the only thing carrying
   it: quiet when the act simply runs, accent when it stops for you, and the
   warning ink when it is shut. */
const ruleClass = (word: string) =>
  `rule${word === ASKS ? " r-ask" : word === SHUT ? " r-shut" : RULES.includes(word as Rule) ? "" : " r-mix"}`;

/* One click walks the rule on: runs, asks, blocked, and round again. An area
   whose acts disagree goes careful first, because that is the answer you meant
   if you were ruling the lot of them in one go.

   The walk starts at the service's own floor rather than at Runs, so a rule
   the provider will not honour is never offered. Offering it and quietly
   raising it afterwards is a button that lies about what it just did. */
const nextRule = (word: string, floor: Rule = RULES[0]!): Rule => {
  const on = rulesAt(floor);
  const at = on.indexOf(word as Rule);
  return at < 0 ? (on.includes(ASKS) ? ASKS : on[0]!) : on[(at + 1) % on.length]!;
};

/* The line that counts a connection's actions is a door, and this is what is
   behind it: every act it carries, grouped the way the service groups them,
   each wearing its own rule.

   Hundreds of them is the normal case, so the search comes first and the areas
   are folded until you open one. An area is also a rule of its own, so the
   careful answer for fourteen acts costs one click and can still be overruled
   one act at a time. */
export function Acts({ thing, onRule }: {
  thing: Thing;
  onRule: (area: string, act: string | null, rule: Rule) => void;
}) {
  const [text, setText] = useState("");
  const [open, setOpen] = useState<string[]>([]);
  const acts = actsIn(thing);
  const service = serviceOf(thing);
  const hunt = text.trim().toLowerCase();

  /* A search opens what it finds. A match left folded inside an area is a
     match you were not shown. */
  const seen = acts
    .map((a) => (hunt ? { ...a, acts: a.acts.filter((x) => x.name.toLowerCase().includes(hunt)) } : a))
    .filter((a) => a.acts.length);

  const turn = (name: string) =>
    setOpen(open.includes(name) ? open.filter((n) => n !== name) : [...open, name]);

  return (
    <div className="keys acts" key="acts">
      <div className="hunt">
        <input
          type="search" value={text}
          placeholder={`Search ${countActs(acts)} actions`}
          spellCheck={false} autoComplete="off"
          onChange={(e) => setText(e.target.value)}
        />
      </div>
      {seen.length ? (
        <ul className="areas">
          {seen.map((a) => {
            const shown = !!hunt || open.includes(a.name);
            const word = areaWord(a);
            return (
              <li key={a.name}>
                {/* Two controls side by side, not one inside the other. The
                    row used to be a button holding the rule button, so a
                    keyboard reached one control that did two things and a
                    screen reader read a button inside a button. Opening the
                    area and ruling the area are two decisions and they now
                    have two buttons, each saying which one it is. */}
                <div className="area-top">
                  <button
                    className="area-turn"
                    aria-expanded={shown}
                    onClick={() => turn(a.name)}
                  >
                    <span className={`twist${shown ? " open" : ""}`}>{ICONS.twist}</span>
                    <h4>{a.name}</h4>
                    <span className="a-of">{a.acts.length} {a.acts.length === 1 ? "action" : "actions"}</span>
                  </button>
                  <button
                    className={ruleClass(word)}
                    aria-label={`Rule every action in ${a.name}. Now ${word}`}
                    onClick={() => onRule(a.name, null, nextRule(word))}
                  >{word}</button>
                </div>
                {shown ? (
                  <ul className="acts-list">
                    {a.acts.map((x) => {
                      const held = floorNote(service, x.name);
                      return (
                        <li key={x.name}>
                          <span className="act-name">
                            {x.name}
                            {held ? <em className="act-held">{held}</em> : null}
                          </span>
                          <button
                            className={ruleClass(x.rule)}
                            onClick={() => onRule(a.name, x.name, nextRule(x.rule, floorFor(service, x.name)))}
                          >{x.rule}</button>
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : <p className="a-none">Nothing by that name.</p>}
      <p className="k-note">
        Reading runs on its own. Anything that writes, sends or removes stops and asks you first.
        Click a rule to change it. A blocked action stays on this page for you to read and is
        never offered to a harness.
      </p>
    </div>
  );
}
