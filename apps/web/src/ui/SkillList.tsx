import { useMemo, useState } from "react";

import { copyWho } from "../data/skill-state";
import { skillFacts, SKILLS } from "../data/skills";
import type { Thing, World } from "../data/types";
import { listOf } from "../data/world";
import { skillDeedWord } from "../flows/skill-manage";
import { Face } from "./Cluster";

/* ==================== every skill, and what it is doing ====================

   A skill row has to say five things: what it is called, who wrote it, what it
   does, what state it is in, and which agents can use it. The plain list said
   two of them, so the only way to find out whether an agent could actually use
   a skill was to open it, and the only way to find the one whose copy had not
   landed was to open all of them.

   The catalogue sits under what is on the page, the same way the agents list
   is built, because there is only ever one question here and it is what to
   work with. */

/* A state word carries its own weight. A fault is red; an update is not a
   fault, so it is drawn in the accent and stays lit rather than waiting for
   the pointer; enabling something that is off is the quietest of the three. */
const DEED_CLASS: Record<string, string> = {
  "Needs attention": " bad",
  "Waiting on a connection": " bad",
  "Update available": " now",
};

export function SkillList({ world, onSkill, onDeed, onAdd, onImport, available }: {
  world: World;
  onSkill: (name: string) => void;
  onDeed: (thing: Thing) => void;
  /** Anything not on the page yet, chosen by name. */
  onAdd: (name: string) => void;
  /** Production imports one local Skill through the Desktop native picker. */
  onImport?: () => void;
  /** Production passes owner-projected rows only. Undefined retains the scenario catalogue. */
  available?: readonly { readonly name: string; readonly said: string; readonly who: string; readonly letters?: string }[];
}) {
  const [text, setText] = useState("");
  const rows = listOf(world, "skills");
  const held = useMemo(() => new Set(rows.map((r) => r.name)), [rows]);

  const hunt = text.trim().toLowerCase();
  const met = (name: string, said: string) => !hunt || `${name} ${said}`.toLowerCase().includes(hunt);

  const saidOf = (t: Thing) => skillFacts(t.name)?.said ?? t.fields[0]?.[1] ?? "";
  const mine = rows.filter((r) => met(r.name, saidOf(r)));
  const more = (available ?? SKILLS).filter((s) => !held.has(s.name) && met(s.name, s.said));

  return (
    <>
      <div className="hunt">
        <input
          type="search" value={text}
          placeholder="Search skills" spellCheck={false} autoComplete="off"
          onChange={(e) => setText(e.target.value)}
        />
        {onImport ? <button type="button" className="add" onClick={onImport}>Import from this Mac</button> : null}
      </div>
      <div className="shelves agents">
        {mine.length ? (
          <section className="shelf">
            <div className="shelf-top">
              <h4>On this Mac<span className="count num">{mine.length}</span></h4>
            </div>
            <ul className="rows wide open">
              {mine.map((row) => {
                const word = skillDeedWord(world, row);
                return (
                  <li key={row.name} className="go">
                    <button type="button" className="row-face" onClick={() => onSkill(row.name)}>
                      <Face item={row} />
                      <div className="row-say">
                        <h4>{row.name}</h4>
                        <p>{saidOf(row)}</p>
                        {/* Who can use it, on the row. It is the question
                            somebody came to this page with, and it used to be
                            two clicks inside the skill. */}
                        <p className="row-sub">
                          {row.who ?? "From Enclavis"} · {row.on ? copyWho(row.copies ?? []) : "Nobody yet"}
                        </p>
                      </div>
                    </button>
                    <div className="row-end">
                      <span className={`state${row.warn ? " warn" : row.idle ? " idle" : ""}`}>{row.state}</span>
                      {word ? (
                        <button
                          type="button" className={`get${DEED_CLASS[row.state] ?? ""}`}
                          onClick={() => onDeed(row)}
                        >{word}</button>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}
        {more.length ? (
          <section className="shelf">
            <div className="shelf-top">
              <h4>Available to enable<span className="count num">{more.length}</span></h4>
            </div>
            <ul className="rows wide open">
              {more.map((s) => (
                <li key={s.name} className="go">
                  <button type="button" className="row-face" onClick={() => onAdd(s.name)}>
                    <Face item={{ icon: "skills", letters: s.letters }} />
                    <div className="row-say">
                      <h4>{s.name}</h4>
                      <p>{s.said}</p>
                      <p className="row-sub">From {s.who} · not on this Mac</p>
                    </div>
                  </button>
                  <div className="row-end">
                    <button type="button" className="get" onClick={() => onAdd(s.name)}>Enable it</button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {!mine.length && !more.length ? <p className="a-none">{hunt ? "Nothing by that name." : `No skills yet. ${onImport ? "Import a skill folder from this Mac, or install" : "Install"} a package that brings skills.`}</p> : null}
      </div>
    </>
  );
}
