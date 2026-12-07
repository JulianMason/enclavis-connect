import { useMemo, useState } from "react";

import { listed } from "../data/say";
import { goesTo, packageKin } from "../data/skill-state";
import { skillFacts, SKILLS } from "../data/skills";
import type { PackageHarness, Thing, World } from "../data/types";
import { listOf } from "../data/world";
import { skillDeedWord } from "../flows/skill-manage";
import type { ProductIntent } from "../product-control/Ceremony";
import { harnessChange, keptSay, settleEdit } from "../product-control/skill-readers";
import { Face } from "./Cluster";
import { Switch } from "./Switch";
import { THIS_MAC } from "../data/platform";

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

/** Who wrote a skill, when its package says so. The projection already says "From" before the name. */
const writerOf = (row: Thing): string | undefined => row.who && row.who !== "From package" ? row.who.replace(/^From /, "") : undefined;

/** Where a skill came from: who wrote it, and the package that brought it. */
const sourceOf = (row: Thing): string => {
  const pack = row.packageControl?.label;
  const by = writerOf(row);
  if (pack && by && by !== pack) return `From ${by}, in ${pack}`;
  if (pack) return `From ${pack}`;
  return `From ${writerOf(row) ?? "Enclavis"}`;
};

export function SkillList({ world, onSkill, onDeed, onSwitch, onHarness, onAdd, onImport, importLead, available }: {
  world: World;
  onSkill: (name: string) => void;
  onDeed: (thing: Thing) => void;
  /** Turns the package that brought these skills on or off, and every skill in it. */
  onSwitch: (thing: Thing, on: boolean) => void;
  /** Production gives or takes a Skill one harness at a time, through the plan that says who will see it. */
  onHarness?: (intent: ProductIntent) => void;
  /** Anything not on the page yet, chosen by name. */
  onAdd: (name: string) => void;
  /** Production brings in the skills the owner's harnesses already use. */
  onImport?: () => void;
  /** Import is the one leading way in, while there are no skills and harnesses are on this Mac. */
  importLead?: boolean;
  /** Production passes owner-projected rows only. Undefined retains the scenario catalogue. */
  available?: readonly { readonly name: string; readonly said: string; readonly who: string }[];
}) {
  const [text, setText] = useState("");
  /* Why the harness just pressed cannot change on its own yet, said under the row it was pressed on. */
  const [why, setWhy] = useState<{ readonly packageId: string; readonly text: string; readonly repair?: ProductIntent } | null>(null);
  const rows = listOf(world, "skills");
  const held = useMemo(() => new Set(rows.map((r) => r.name)), [rows]);

  const hunt = text.trim().toLowerCase();
  const met = (name: string, said: string) => !hunt || `${name} ${said}`.toLowerCase().includes(hunt);

  /* A skill's own line first. The scenario facts are found by name, so they
     are only a fallback for a row that carries no line of its own. */
  const saidOf = (t: Thing) => t.fields.find(([label]) => label === "What it does")?.[1] ?? skillFacts(t.name)?.said ?? t.fields[0]?.[1] ?? "";
  const mine = rows.filter((r) => met(r.name, saidOf(r)));
  const more = (available ?? SKILLS).filter((s) => !held.has(s.name) && met(s.name, s.said));

  /* One switch per package, because the package is what turns on and off. A
     package that brought several skills is one card with its skills listed
     inside; a found skill brings its whole package with it. */
  const groups: Thing[][] = [];
  for (const row of mine) {
    if (groups.some((group) => group.includes(row))) continue;
    groups.push(packageKin(world, row));
  }

  /* Who gets it, on the card, drawn as the marks of the harnesses Connect
     writes it for. It is the question somebody came to this page with. */
  const goesLine = (members: readonly Thing[], on: boolean, from: string) => {
    if (harnessesOf(members[0]!).length) return <p className="row-sub">{from}</p>;
    const marks = on ? goesTo(world, members) : [];
    /* A package a change left part way cannot promise that no harness has it; its trouble line says who might. */
    if (!on && members[0]?.packageControl?.trouble) return <p className="row-sub">{from}</p>;
    if (!on) return <p className="row-sub">{from} · {members.length > 1 ? "No harness gets them" : "No harness gets it"}</p>;
    if (!marks.length) return <p className="row-sub">{from} · Goes to no harness yet</p>;
    const names = `Goes to ${marks.map((agent) => agent.name).join(", ")}`;
    return (
      <div className="goes">
        <span className="row-sub">{from} · Goes to</span>
        <span className="goes-marks" role="img" aria-label={names} title={names}>
          {marks.map((agent) => <Face key={agent.name} item={agent} />)}
        </span>
      </div>
    );
  };

  /* Who gets it, one press per harness. A pressed harness has its own copy; a
     half pressed one has a copy a stopped change left unsettled. A harness
     that cannot take a Skill stays in its place and says why when pressed. */
  const harnessesOf = (lead: Thing): readonly PackageHarness[] => onHarness ? lead.packageControl?.harnesses ?? [] : [];
  const agentFace = (name: string) => listOf(world, "agents").find((agent) => agent.name === name) ?? { icon: "agents" };
  const reach = (lead: Thing, title: string) => {
    const harnesses = harnessesOf(lead);
    const packageId = lead.packageControl?.packageId;
    if (!harnesses.length || packageId === undefined || onHarness === undefined) return null;
    const ask = (change: ReturnType<typeof harnessChange>) => {
      if ("why" in change) { setWhy({ packageId, text: change.why, ...(change.repair ? { repair: change.repair } : {}) }); return; }
      setWhy(null);
      onHarness(change.intent);
    };
    const press = (harness: PackageHarness) => ask(harnessChange(lead, harness, harness.copy === "none"));
    /* A copy the owner changed after Connect wrote it waits for one of two answers, asked right where it shows,
       once the Skill is on or off; while a stopped change waits for Recover, Connect takes neither. */
    const settled = lead.packageControl?.lifecycleState === "enabled" || lead.packageControl?.lifecycleState === "disabled";
    const edited = settled ? harnesses.filter((harness) => harness.edited && harness.copy === "has") : [];
    /* An edited copy a detach left on disk: Connect can let go of it at once, and write its own copy over it only once the harness is attached again. */
    const kept = settled ? harnesses.filter((harness) => harness.kept?.length) : [];
    /* A detached harness is on the row only for the copy it kept, or to say it needs repair before it gets one. */
    const chips = harnesses.filter((harness) => harness.attached || harness.needsRepair || harness.copy !== "none");
    /* Words that say a harness needs repair go once its repair settles. */
    const mending = why?.repair?.kind === "agent_action" ? why.repair.agentId : undefined;
    const said = why?.packageId === packageId && (mending === undefined || harnesses.some((harness) => harness.agentId === mending && harness.needsRepair)) ? why : null;
    /* Harnesses that read another harness's copy, from what Connect sees in place now. */
    const holders = harnesses.filter((harness) => harness.copy === "has").map((harness) => harness.name);
    const also = harnesses.flatMap((harness) => {
      const readers = harness.copy === "has" ? (harness.alsoSeenBy ?? []).filter((reader) => !holders.includes(reader)) : [];
      return readers.length ? [`${listed(readers)} also ${readers.length === 1 ? "sees" : "see"} it, through the copy in ${harness.skillRoot ?? `${harness.name}'s Skills folder`}.`] : [];
    });
    return (
      <div className="reach">
        <div className="reach-chips" role="group" aria-label={`Harnesses that get ${title}`}>
          {chips.map((harness) => (
            <button key={harness.agentId} type="button" className={`reach-chip${harness.skillRoot ? " rooted" : ""}`} aria-label={harness.skillRoot ? `${harness.name}, Skills folder ${harness.skillRoot}` : undefined} aria-pressed={harness.copy === "has" ? true : harness.copy === "unsettled" ? "mixed" : false} aria-disabled={harness.copy === "none" && harness.readsSkills !== true ? true : undefined} onClick={() => press(harness)}>
              <Face item={agentFace(harness.name)} />
              {/* The folder the harness reads Skills from, so the owner sees where a copy lands before pressing. */}
              {harness.skillRoot ? <span className="reach-who">{harness.name}<span className="reach-root">{harness.skillRoot}</span></span> : harness.name}
            </button>
          ))}
        </div>
        {also.map((line) => <p key={line} className="reach-why">{line}</p>)}
        {edited.map((harness) => (
          <div key={harness.agentId} className="reach-settle" role="group" aria-label={`${harness.name}'s edited copy`}>
            <p className="reach-why">{harness.name}'s copy{harness.skillRoot ? ` in ${harness.skillRoot}` : ""} was changed after Connect wrote it.</p>
            <div className="reach-acts">
              <button type="button" className="get" onClick={() => ask(settleEdit(lead, harness, true))}>Keep my edit</button>
              <button type="button" className="get" onClick={() => ask(settleEdit(lead, harness, false))}>Replace it</button>
            </div>
          </div>
        ))}
        {kept.map((harness) => (
          <div key={harness.agentId} className="reach-settle" role="group" aria-label={`${harness.name}'s kept copy`}>
            <p className="reach-why">{keptSay(harness)}</p>
            <div className="reach-acts">
              <button type="button" className="get" onClick={() => ask(settleEdit(lead, harness, true))}>Keep my edit</button>
              {harness.attached ? <button type="button" className="get" onClick={() => ask(settleEdit(lead, harness, false))}>Replace it</button> : null}
            </div>
          </div>
        ))}
        {said ? <p className="reach-why" role="status">{said.text}</p> : null}
        {said?.repair ? <div className="reach-acts"><button type="button" className="get" onClick={() => { const repair = said.repair!; setWhy(null); onHarness(repair); }}>Repair</button></div> : null}
      </div>
    );
  };

  const card = (members: Thing[]) => {
    const lead = members.find((row) => row.state !== "Enabled" && row.state !== "Off") ?? members[0]!;
    const many = members.length > 1;
    const title = many ? lead.packageControl?.label ?? lead.name : lead.name;
    const by = writerOf(lead);
    const counted = `${members.length} skills`;
    const word = skillDeedWord(world, lead);
    return (
      <li key={lead.packageControl?.packageId ?? lead.name} className={`${many ? "kin" : "go"}${harnessesOf(lead).length ? " reaching" : ""}`}>
        {many ? (
          <div className="row-face">
            <Face item={{ icon: "skills" }} />
            <div className="row-say">
              <h4>{title}</h4>
              {goesLine(members, !!lead.on, by && by !== title ? `${counted} · From ${by}` : counted)}
              {lead.packageControl?.trouble ? <p className="row-trouble">{lead.packageControl.trouble}</p> : null}
              <ul className="kin-rows">
                {members.map((row) => (
                  <li key={row.name}>
                    <button type="button" onClick={() => onSkill(row.name)}>{row.name}</button>
                    {row.state === "Enabled" || row.state === "Off" ? null : <span className={`state${row.warn ? " warn" : ""}`}>{row.state}</span>}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        ) : (
          <button type="button" className="row-face" onClick={() => onSkill(lead.name)}>
            <Face item={lead} />
            <div className="row-say">
              <h4>{title}</h4>
              <p>{saidOf(lead)}</p>
              {goesLine(members, !!lead.on, sourceOf(lead))}
              {lead.packageControl?.trouble ? <p className="row-trouble">{lead.packageControl.trouble}</p> : null}
            </div>
          </button>
        )}
        <div className="row-end">
          {/* The switch already says on or off, so the word is kept for the
              states it cannot say. */}
          {many || lead.state === "Enabled" || lead.state === "Off" ? null : (
            <span className={`state${lead.warn ? " warn" : lead.idle ? " idle" : ""}`}>{lead.state}</span>
          )}
          {word && word !== "Enable it" ? (
            <button type="button" className={`get${DEED_CLASS[lead.state] ?? ""}`} onClick={() => onDeed(lead)}>{word}</button>
          ) : null}
          {/* Its name is the name on the card, so a reader hears what the
              switch changes: the one skill, or the package and every skill
              listed in it. */}
          <Switch
            checked={!!lead.on}
            onCheckedChange={(on) => onSwitch(lead, on)}
            aria-label={many ? `${title}, ${counted}` : title}
            title={many ? `${title}, ${counted}` : title}
          />
        </div>
        {reach(lead, many ? `${title}, ${counted}` : title)}
      </li>
    );
  };

  return (
    <>
      <div className="hunt">
        <input
          type="search" value={text}
          placeholder="Search skills" spellCheck={false} autoComplete="off"
          onChange={(e) => setText(e.target.value)}
        />
        {onImport ? <button type="button" className={`add${importLead ? " lead" : ""}`} onClick={onImport}>Import from harnesses</button> : null}
      </div>
      <div className="shelves agents act-col">
        {mine.length ? (
          <section className="shelf act-col">
            <div className="shelf-top">
              <h4>On {THIS_MAC}<span className="count num">{mine.length}</span></h4>
            </div>
            <ul className="rows wide open act-col">{groups.map(card)}</ul>
          </section>
        ) : null}
        {more.length ? (
          <section className="shelf act-col">
            <div className="shelf-top">
              <h4>Available to enable<span className="count num">{more.length}</span></h4>
            </div>
            <ul className="rows wide open act-col">
              {more.map((s) => (
                <li key={s.name} className="go">
                  <button type="button" className="row-face" onClick={() => onAdd(s.name)}>
                    <Face item={{ icon: "skills" }} />
                    <div className="row-say">
                      <h4>{s.name}</h4>
                      <p>{s.said}</p>
                      <p className="row-sub">From {s.who} · not on {THIS_MAC}</p>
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
        {!mine.length && !more.length ? <p className="a-none">{hunt ? "Nothing by that name." : `No skills yet. ${onImport ? "Import them from your harnesses, add a skill folder, or install" : "Install"} a package that brings skills.`}</p> : null}
      </div>
    </>
  );
}
