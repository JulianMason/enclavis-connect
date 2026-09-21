import { useState } from "react";

import { ableOf, kitOf, listOf, marksOf } from "../data/world";
import { offerWord } from "../data/ways-in";
import type { Thing, World } from "../data/types";
import { Face } from "./Cluster";
import { Authority } from "./Authority";

/* Every model you hold, in one flat list. It used to be two deep, a shelf per
   provider with the models folded inside, which meant the page said "14" and
   showed you six names. The providers now have a tab of their own, so this one
   answers the only question left: which models are here, and who may reach for
   each.

   The order is the order they arrived, which keeps a provider's models
   together without a heading having to say so. */
export function ModelList({ world, from, onModel, onOffer, onSelectModel }: {
  world: World;
  /** One place's own set, when this list is standing inside that place. The
   *  models are flat and each row says where it came from, so a provider's
   *  set is read back off that rather than kept as a second list. */
  from?: string;
  onModel: (name: string) => void;
  onOffer: (name: string, offer: string[] | "all" | null) => void;
  onSelectModel?: (thing: Thing) => void;
}) {
  /* Only one model at a time is being told who may use it. */
  const [who, setWho] = useState<string | null>(null);
  const agents = marksOf(world, "agents").map((a) => a.name);
  const rows = from ? kitOf(world, from) : listOf(world, "models");

  /* Picking a named agent is a different answer from every agent, so the first
     name you pick starts a fresh list. Taking the last one away is the same as
     saying no agent, which is the switch turned off. */
  const pick = (m: Thing, a: string) => {
    const had = Array.isArray(m.offer) ? m.offer : [];
    const next = had.includes(a) ? had.filter((n) => n !== a) : [...had, a];
    onOffer(m.name, next.length ? next : null);
  };

  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

  if (!rows.length) {
    return <p className="group-none">{from ? "Nothing came back off this place." : world.models.none}</p>;
  }

  return (
    <ul className="kit flat">
      {rows.map((m) => (
        <li key={m.id ?? m.name} className={`mdl${m.modelControl ? m.modelControl.selected ? "" : " off" : m.offer ? "" : " off"}`}>
          <button
            type="button"
            className="mdl-top go"
            onClick={() => onModel(m.id ?? m.name)}
            onKeyDown={(e) => { if (e.key === " ") e.preventDefault(); }}
          >
            <div className="row-face">
              <Face item={m} />
              <div className="named">
                <h4>{m.name}<Authority of={m.authority} /></h4>
                {/* Where it comes from, what it costs, whether it can answer
                    right now, and who may reach for it. A model is a bill and
                    a piece of authority as well as a name, so the row says
                    both rather than making you open it to find out. */}
                <p className="mdl-say">
                  <span>{m.from}</span>
                  {m.cost ? <span>{m.cost}</span> : null}
                  <span className={ableOf(world, m) === "Available" ? "" : "warn"}>{ableOf(world, m)}</span>
                  {m.modelControl ? <button className={`scope${m.modelControl.selected ? " open" : ""}`} disabled={m.modelControl.selected} onClick={(e) => { stop(e); onSelectModel?.(m); }}>{m.modelControl.selected ? "Starting model" : "Use for agents"}</button> : <button
                    className={`scope${who === m.name ? " open" : ""}`}
                    onClick={(e) => { stop(e); setWho(who === m.name ? null : m.name); }}
                  >{offerWord(m.offer)}</button>}
                </p>
              </div>
            </div>
            <span className="ctx">{m.context}</span>
            <button
              className="sw" aria-pressed={m.modelControl?.selected ?? !!m.offer}
              aria-label={m.modelControl ? `Use ${m.name} for agents` : `Offer ${m.name} to agents`}
              disabled={m.modelControl?.selected}
              onClick={(e) => { stop(e); if (m.modelControl) onSelectModel?.(m); else onOffer(m.name, m.offer ? null : "all"); }}
            ></button>
          </button>

          {!m.modelControl && who === m.name ? (
            <div className="whom">
              <button
                className={`chip${m.offer === "all" ? " on" : ""}`}
                onClick={() => onOffer(m.name, "all")}
              >Every agent</button>
              {agents.map((a) => (
                <button
                  key={a}
                  className={`chip${Array.isArray(m.offer) && m.offer.includes(a) ? " on" : ""}`}
                  onClick={() => pick(m, a)}
                >{a}</button>
              ))}
            </div>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
