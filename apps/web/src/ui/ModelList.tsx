import { useState } from "react";

import { commas } from "../data/say";
import { ableOf, kitOf, listOf, marksOf } from "../data/world";
import { offerWord } from "../data/ways-in";
import type { Thing, World } from "../data/types";
import { Authority } from "./Authority";
import { ICONS } from "./icons";

/* A short list opens whole. A long one starts folded, so the page opens as a
   list of providers with counts and the starting model of each. */
const OPEN_WHOLE = 30;

const idOf = (m: Thing): string => m.modelControl?.operationKey ?? m.name;
const groupOf = (m: Thing): string => `${m.modelControl?.authorityId ?? m.authority ?? ""}:${m.from ?? ""}`;
/* One row per model per provider. A provider that lists a model twice still
   shows it once. */
const keyOf = (m: Thing): string => `${groupOf(m)}:${idOf(m)}`;

/* Every model you can use, grouped by the provider it comes from. Each row is
   one line on one grid: the name, a short state, and the mark that makes it
   the starting model. Inside one provider's page the same rows stand without
   the provider headings. */
export function ModelList({ world, from, onModel, onOffer, onSelectModel }: {
  world: World;
  /** One provider's own models, when this list stands inside that provider. */
  from?: string;
  onModel: (name: string) => void;
  onOffer: (name: string, offer: string[] | "all" | null) => void;
  onSelectModel?: (thing: Thing) => void;
}) {
  const [text, setText] = useState("");
  const [open, setOpen] = useState<Record<string, boolean>>({});
  /* Only one model at a time is being told who may use it. */
  const [who, setWho] = useState<string | null>(null);
  const agents = marksOf(world, "agents").map((a) => a.name);
  const rows = [...new Map((from ? kitOf(world, from) : listOf(world, "models")).map((m) => [keyOf(m), m])).values()];

  if (!rows.length) {
    return <p className="group-none">{from ? "This provider has no models yet." : world.models.none}</p>;
  }

  const hunt = text.trim().toLowerCase();
  const met = hunt ? rows.filter((m) => `${m.name} ${idOf(m)} ${m.from ?? ""}`.toLowerCase().includes(hunt)) : rows;
  const groups = new Map<string, { name: string; rows: Thing[] }>();
  for (const m of met) {
    const group = groups.get(groupOf(m)) ?? { name: m.from ?? "Other", rows: [] };
    group.rows.push(m);
    groups.set(groupOf(m), group);
  }
  const isOpen = (key: string) => !!from || !!hunt || (open[key] ?? rows.length <= OPEN_WHOLE);
  const controlled = rows.some((m) => m.modelControl);

  /* Picking a named agent is a different answer from every agent, so the first
     name you pick starts a fresh list. Taking the last one away is the same as
     saying no agent, which is the switch turned off. */
  const pick = (m: Thing, a: string) => {
    const had = Array.isArray(m.offer) ? m.offer : [];
    const next = had.includes(a) ? had.filter((n) => n !== a) : [...had, a];
    onOffer(m.name, next.length ? next : null);
  };

  const row = (m: Thing) => {
    const able = ableOf(world, m);
    const control = m.modelControl;
    const id = idOf(m);
    return (
      <li key={keyOf(m)} className={`mdl${control?.selected || (!control && m.offer) ? " on" : ""}`}>
        <span aria-hidden={true} />
        <button type="button" className="mdl-name" title={id} onClick={() => onModel(m.id ?? m.name)}>
          <span>{m.name}</span>{id !== m.name ? <em>{id}</em> : null}<Authority of={m.authority} />
        </button>
        {control ? (
          <span className={`mdl-state${able === "Available" ? "" : " warn"}`}>{control.selected ? "Starting model" : able === "Available" ? "" : able}</span>
        ) : (
          <button type="button" className={`scope${who === m.name ? " open" : ""}`} onClick={() => setWho(who === m.name ? null : m.name)}>{offerWord(m.offer)}</button>
        )}
        {control ? (
          <input
            type="radio" name={`start-${keyOf(m)}`} className="mdl-pick" checked={control.selected}
            disabled={!onSelectModel} aria-label={`Start agents with ${m.name}`}
            onChange={() => onSelectModel?.(m)}
          />
        ) : (
          <button
            type="button" className="sw" aria-pressed={!!m.offer} aria-label={`Offer ${m.name} to agents`}
            onClick={() => onOffer(m.name, m.offer ? null : "all")}
          />
        )}
        {!control && who === m.name ? (
          <div className="whom">
            <button type="button" className={`chip${m.offer === "all" ? " on" : ""}`} onClick={() => onOffer(m.name, "all")}>Every agent</button>
            {agents.map((a) => (
              <button key={a} type="button" className={`chip${Array.isArray(m.offer) && m.offer.includes(a) ? " on" : ""}`} onClick={() => pick(m, a)}>{a}</button>
            ))}
          </div>
        ) : null}
      </li>
    );
  };

  if (from) return <ul className="mdl-rows one">{rows.map(row)}</ul>;

  return (
    <div className="mdl-list">
      <div className="hunt">
        <input
          type="search" value={text} placeholder={`Search ${commas(rows.length)} models`}
          aria-label="Search models" spellCheck={false} autoComplete="off"
          onChange={(e) => setText(e.target.value)}
        />
      </div>
      <p className="mdl-key">{controlled
        ? rows.some((m) => m.modelControl?.selected)
          ? "Agents can use every model here. They start with the marked one."
          : "Agents can use every model here. Mark one to choose the model they start with."
        : "Agents can use the models you turn on."}</p>
      <div className="mdl-scroll">
        {groups.size ? [...groups].map(([key, group]) => {
          const shown = isOpen(key);
          const starting = group.rows.find((m) => m.modelControl?.selected);
          return (
            <section key={key} className="mdl-group">
              <button
                type="button" className="mdl-head" aria-expanded={shown}
                onClick={() => setOpen({ ...open, [key]: !shown })}
              >
                <span className={`twist${shown ? " open" : ""}`}>{ICONS.twist}</span>
                <h4>{group.name}<span className="count num">{commas(group.rows.length)}</span></h4>
                <span className="mdl-state">{!shown && starting ? `Starts with ${starting.name}` : ""}</span>
              </button>
              {shown ? <ul className="mdl-rows">{group.rows.map(row)}</ul> : null}
            </section>
          );
        }) : <p className="a-none">No model by that name.</p>}
      </div>
    </div>
  );
}
