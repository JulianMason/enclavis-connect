import { type ReactNode, useMemo, useState } from "react";

import { agentSaid, factsFor } from "../data/agents";
import { agentAttached, agentHurt, agentWord, detachNeed, onThisMac } from "../data/agent-state";
import type { Thing, World } from "../data/types";
import { listOf } from "../data/world";
import { agentHasDeed } from "../flows/agent-manage";
import { agentOption, agentsToGet } from "../flows/attach-agent";
import type { Option } from "../flows/types";
import { Face } from "./Cluster";
import type { Marked } from "./icons";
import { THIS_MAC } from "../data/platform";

interface AgentListProps {
  world: World;
  onAgent: (name: string) => void;
  onGet: (o: Option) => void;
  /** The one thing to do to a row in the state it is in. */
  onDeed: (thing: Thing) => void;
  /** Production brings in what the owner's agents already use. */
  onImport?: () => void;
  /** Production attaches every certified harness found here in one press. */
  onAttachAll?: (things: Thing[]) => void;
}

/** Everything in the catalogue that is not already on the page. */
const agentStock = (world: World): Option[] => agentsToGet(world).map(agentOption);

/* The agent's own sentence about itself, whether it is installed or not, so
   the same agent reads the same way in both halves of the page. */
const saidOf = (name: string, fallback = ""): string => agentSaid(name) ?? fallback;

/* A state and the move it calls for are two facts, not three columns. They
   used to be name, state, button with the state centred in a column of its
   own, which left a ragged gutter down the page and read as a table nobody had
   asked for. They stand together on the right now, because one is the reason
   for the other.

   The word also carries its own weight. Repair is a fault and is red; an
   update is not a fault, so it is drawn in the accent rather than the warning
   colour and stays lit rather than waiting for the pointer; an install is the
   quietest of the three, because a page of eighteen bright buttons has nothing
   to look at. */
const DEED_CLASS: Record<string, string> = {
  "Needs attention": " bad",
  "Update available": " now",
  "Unsupported version": " now",
  Missing: " bad",
  Damaged: " bad",
};

/* ==================== one page, everything Connect can look after ==========

   This was two tabs, Your agents and Catalogue, which asked the reader to
   decide which half an agent was in before they could look for it. There is
   only ever one question here, which is what to run, so there is one page:
   what is set up stands at the top, everything else stands under it, and both
   halves are two columns so the answer is on the screen rather than three
   scrolls down it. */
export function AgentList({ world, onAgent, onGet, onDeed, onImport, onAttachAll }: AgentListProps) {
  const [text, setText] = useState("");
  const stock = useMemo(() => agentStock(world), [world]);
  const rows = listOf(world, "agents");

  const hunt = text.trim().toLowerCase();
  const met = (name: string, said: string) => !hunt || `${name} ${said}`.toLowerCase().includes(hunt);

  /* What is on the Mac, and what could be. The line between the two halves is
     the program on disk, not whether Connect drives it: a detached agent is
     still installed and still yours to attach again, and it used to fall
     through to the catalogue below, where a starter had no row at all. */
  const mine = rows.filter((r) => onThisMac(r) && met(r.name, saidOf(r.name, r.meta)));
  /* The ones Connect drives come first, apart from the ones that are only installed. */
  const driven = mine.filter((r) => agentAttached(r) || r.agentControl?.needsDetach === true);
  const idle = mine.filter((r) => !driven.includes(r));
  const ready = idle.filter((r) => r.pane === "certified" && r.agentControl?.installed && !r.agentControl.attached);
  const more: Array<Thing | Option> = [
    ...rows.filter((r) => !onThisMac(r) && met(r.name, saidOf(r.name, r.meta))),
    ...stock.filter((o) => met(o.name, String(o.said ?? ""))),
  ];

  /* The name opens the agent and the button beside it does the deed. Those
     were one control before, a row declared a button with a second button
     inside it, which is a thing no keyboard and no screen reader can take
     apart. Two buttons standing side by side can be said out loud. */
  const card = (item: Marked & { name: string }, said: string, go: () => void, end: ReactNode) => (
    <li key={item.name} className="go">
      <button type="button" className="row-face" onClick={go}>
        <Face item={item} />
        <div className="row-say">
          <h4>{item.name}</h4>
          {said ? <p>{said}</p> : null}
        </div>
      </button>
      {end}
    </li>
  );

  const held = (row: Thing) => card(row, row.agentControl?.needsDetach ? `${detachNeed(row.name).what} ${detachNeed(row.name).fix}` : saidOf(row.name, row.meta), () => onAgent(row.name), (
    <div className="row-end">
      {/* The dot beside the word. Green means Connect is driving it, and a
          detached agent used to wear the same green as a running one. Amber is
          kept for a fault, so an update stays green: colouring an update like
          a fault teaches people to ignore the colour. */}
      <span className={`state${agentHurt(row.state) ? " warn" : row.idle ? " idle" : ""}`}>
        {row.state}
      </span>
      {/* An attached agent with no certified pane has nothing to press here:
          the row already leads to everything it can do. */}
      {agentHasDeed(row) ? (
        <button type="button" className={`get${DEED_CLASS[row.state] ?? ""}`} onClick={() => onDeed(row)}>
          {row.agentControl?.needsDetach ? "Detach" : agentWord(row.state)}
        </button>
      ) : null}
    </div>
  ));

  const spare = (item: Thing | Option) => {
    /* One that is already on the page has its own settings to open, so the row
       leads there and the button installs. One out of the catalogue has no page
       yet, so both the row and the button start the same install. */
    const own = "fields" in item;
    const go = own ? () => onAgent(item.name) : () => onGet(item as Option);
    const said = saidOf(item.name, String((item as Option).said ?? ""));
    if (factsFor(item.name)?.how === "") return card(item, said, go, null);
    return card(item, said, go, (
      <div className="row-end">
        <button
          type="button" className="get"
          onClick={() => { if (own) onDeed(item as Thing); else onGet(item as Option); }}
        >{own ? agentWord((item as Thing).state) : "Install"}</button>
      </div>
    ));
  };

  return (
    <>
      <div className="hunt">
        <input
          type="search" value={text}
          placeholder="Search harnesses" spellCheck={false} autoComplete="off"
          onChange={(e) => setText(e.target.value)}
        />
        {onImport ? <button type="button" className="add" onClick={onImport}>Import from harnesses</button> : null}
      </div>
      <div className="shelves agents act-col">
        {([["Attached", driven], [`On ${THIS_MAC}`, idle]] as const).map(([title, list]) => list.length ? (
          <section key={title} className="shelf act-col">
            <div className="shelf-top">
              <h4>{title}<span className="count num">{list.length}</span></h4>
              {list === idle && onAttachAll && ready.length > 1 ? <button type="button" className="btn sm" onClick={() => onAttachAll(ready)}>Attach all</button> : null}
            </div>
            <ul className="rows wide open act-col">{list.map(held)}</ul>
          </section>
        ) : null)}
        {more.length ? (
          <section className="shelf act-col">
            <div className="shelf-top">
              <h4>More harnesses<span className="count num">{more.length}</span></h4>
            </div>
            <ul className="rows wide open act-col">{more.map(spare)}</ul>
          </section>
        ) : null}
        {!mine.length && !more.length ? <p className="a-none">Nothing by that name.</p> : null}
      </div>
    </>
  );
}
