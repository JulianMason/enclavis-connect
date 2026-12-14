import { useState } from "react";

import { mayHaveRun } from "../product-control";
import { commas } from "../data/say";
import { ableOf, kitOf, listOf, marksOf } from "../data/world";
import { offerWord } from "../data/ways-in";
import type { Thing, World } from "../data/types";
import { Authority } from "./Authority";
import { ICONS } from "./icons";

/* A short list opens whole. A long one starts folded, so the page opens as a
   list of providers with counts. */
const OPEN_WHOLE = 30;

const idOf = (m: Thing): string => m.modelControl?.operationKey ?? m.name;
const groupOf = (m: Thing): string => `${m.modelControl?.authorityId ?? m.authority ?? ""}:${m.from ?? ""}`;
/* One row per model per provider. A provider that lists a model twice still
   shows it once. */
const keyOf = (m: Thing): string => `${groupOf(m)}:${idOf(m)}`;

/* ponytail: order is read off the id alone. The provider's own family, the
   first word most of its ids share, comes first; open weight models and other
   families follow. A provider with no clear family, such as Ollama, keeps one
   tier. A trailing date marks a snapshot; it sits after the plain names only
   when its undated name is in the same provider, because Anthropic lists dated
   ids and nothing else. Inside a tier the rest go newest first by the small
   version numbers in the id, then by name. */
const DATED = /-(\d{8}|\d{4}-\d{2}-\d{2}|\d{4})$/;
const dateOf = (id: string): string => DATED.exec(id)?.[1]?.replaceAll("-", "") ?? "";
/* A size such as 20b or 16k is not a version, so gpt-oss-20b does not stand
   above gpt-5.5. */
const versionOf = (id: string): number[] => (id.replace(DATED, "").replace(/\d+[bk]\b/gi, "").match(/\d+/g) ?? []).map(Number).filter((n) => n < 100);
const newerFirst = (a: number[], b: number[]): number => {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) if ((a[i] ?? -1) !== (b[i] ?? -1)) return (b[i] ?? -1) - (a[i] ?? -1);
  return 0;
};
const familyOf = (id: string): string => /^[a-z]+/i.exec(id)?.[0].toLowerCase() ?? "";
const OPEN_WEIGHT = /(^|-)oss(-|$)/i;
const ordered = (rows: Thing[]): Thing[] => {
  const ids = new Set(rows.map(idOf));
  const families = new Map<string, Map<string, number>>();
  for (const m of rows) {
    const counts = families.get(groupOf(m)) ?? new Map<string, number>();
    counts.set(familyOf(idOf(m)), (counts.get(familyOf(idOf(m))) ?? 0) + 1);
    families.set(groupOf(m), counts);
  }
  const own = new Map([...families].map(([group, counts]) => {
    const total = [...counts.values()].reduce((sum, n) => sum + n, 0);
    const [main, most] = [...counts].sort((a, b) => b[1] - a[1])[0]!;
    return [group, most * 2 > total ? main : null];
  }));
  const offFamily = (m: Thing) => {
    const family = own.get(groupOf(m));
    return family != null && (familyOf(idOf(m)) !== family || OPEN_WEIGHT.test(idOf(m))) ? 1 : 0;
  };
  const snapshot = (m: Thing) => DATED.test(idOf(m)) && ids.has(idOf(m).replace(DATED, "")) ? 1 : 0;
  return [...rows].sort((a, b) => snapshot(a) - snapshot(b)
    || offFamily(a) - offFamily(b)
    || newerFirst(versionOf(idOf(a)), versionOf(idOf(b)))
    || dateOf(idOf(b)).localeCompare(dateOf(idOf(a)))
    || idOf(a).localeCompare(idOf(b)));
};

/** The models a person can count: one row per model per provider, in order.
 *  The tab count and the search both read this, so they say one number. */
export const modelRows = (world: World, from?: string): Thing[] =>
  ordered([...new Map((from ? kitOf(world, from) : listOf(world, "models")).map((m) => [keyOf(m), m])).values()]);

/* A switch that got no answer may have moved, so only a refusal says it did not change. */
const notChanged = (what: string, error: unknown): string =>
  mayHaveRun(error) ? (error as Error).message : `Connect did not change ${what}. ${error instanceof Error ? error.message : ""}`.trim();

/** One change to the owner's switch: a model, or every model of one sign in. */
export type ModelSwitch = { connectionId: string; operationKey?: string; enabled: boolean };

/* Every model you can use, grouped by the provider it comes from. Each row is
   one line on one grid: the name, a short state, and the switch that lets
   agents use it. Each provider heading carries one switch for all its models.
   Inside one provider's page the same rows stand without the headings. */
export function ModelList({ world, from, onModel, onOffer, onSwitch }: {
  world: World;
  /** One provider's own models, when this list stands inside that provider. */
  from?: string;
  onModel: (name: string) => void;
  onOffer: (name: string, offer: string[] | "all" | null) => void;
  onSwitch?: (changes: ModelSwitch[]) => Promise<void>;
}) {
  const [text, setText] = useState("");
  const [open, setOpen] = useState<Record<string, boolean>>({});
  /* A switch moves the moment it is pressed, and holds there until Connect
     answers and the list is read again. */
  const [moving, setMoving] = useState<Record<string, boolean>>({});
  const [failed, setFailed] = useState<string | null>(null);
  /* Only one model at a time is being told who may use it. */
  const [who, setWho] = useState<string | null>(null);
  const agents = marksOf(world, "agents").map((a) => a.name);
  const rows = modelRows(world, from);

  if (!rows.length) {
    return <p className="group-none">{from ? "This provider has no models yet." : world.models.none}</p>;
  }

  const isOn = (m: Thing): boolean => moving[keyOf(m)] ?? m.modelControl?.enabled ?? false;
  const canSwitch = (m: Thing): boolean => !!onSwitch && m.modelControl?.authorityId === "local" && m.modelControl.connectionIds.length > 0;
  const flip = (list: Thing[], enabled: boolean, whole: boolean) => {
    if (!onSwitch) return;
    setFailed(null);
    setMoving((now) => ({ ...now, ...Object.fromEntries(list.map((m) => [keyOf(m), enabled])) }));
    const ids = [...new Set(list.flatMap((m) => m.modelControl?.connectionIds ?? []))];
    const changes: ModelSwitch[] = whole
      ? ids.map((connectionId) => ({ connectionId, enabled }))
      : list.flatMap((m) => (m.modelControl?.connectionIds ?? []).map((connectionId) => ({ connectionId, operationKey: idOf(m), enabled })));
    void onSwitch(changes)
      .catch((error: unknown) => setFailed(notChanged(whole ? "these models" : list[0]?.name ?? "that model", error)))
      .finally(() => setMoving((now) => Object.fromEntries(Object.entries(now).filter(([key]) => !list.some((m) => keyOf(m) === key)))));
  };

  const hunt = text.trim().toLowerCase();
  const met = hunt ? rows.filter((m) => `${m.name} ${idOf(m)} ${m.from ?? ""}`.toLowerCase().includes(hunt)) : rows;
  const groups = new Map<string, { name: string; rows: Thing[] }>();
  for (const m of met) {
    const group = groups.get(groupOf(m)) ?? { name: m.from ?? "Other", rows: [] };
    group.rows.push(m);
    groups.set(groupOf(m), group);
  }
  const isOpen = (key: string) => !!from || !!hunt || (open[key] ?? rows.length <= OPEN_WHOLE);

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
    const on = control ? isOn(m) : !!m.offer;
    return (
      <li key={keyOf(m)} className={`mdl${on ? " on" : ""}`}>
        <span aria-hidden={true} />
        <button type="button" className="mdl-name" title={id} onClick={() => onModel(m.id ?? m.name)}>
          <span>{m.name}</span>{id !== m.name ? <em>{id}</em> : null}<Authority of={m.authority} />
        </button>
        {control ? (
          <span className={`mdl-state${able === "Available" ? "" : " warn"}`}>{able === "Available" ? "" : able}</span>
        ) : (
          <button type="button" className={`scope${who === m.name ? " open" : ""}`} onClick={() => setWho(who === m.name ? null : m.name)}>{offerWord(m.offer)}</button>
        )}
        {control ? (
          <button
            type="button" className="sw" aria-pressed={on} disabled={!canSwitch(m)}
            aria-label={`Harnesses can use ${m.name}`} title={on ? "On: harnesses can use it" : "Off: Connect does not offer it"}
            onClick={() => flip([m], !on, false)}
          />
        ) : (
          <button
            type="button" className="sw" aria-pressed={!!m.offer} aria-label={`Offer ${m.name} to harnesses`}
            onClick={() => onOffer(m.name, m.offer ? null : "all")}
          />
        )}
        {!control && who === m.name ? (
          <div className="whom">
            <button type="button" className={`chip${m.offer === "all" ? " on" : ""}`} onClick={() => onOffer(m.name, "all")}>Every harness</button>
            {agents.map((a) => (
              <button key={a} type="button" className={`chip${Array.isArray(m.offer) && m.offer.includes(a) ? " on" : ""}`} onClick={() => pick(m, a)}>{a}</button>
            ))}
          </div>
        ) : null}
      </li>
    );
  };

  const note = failed ? <p className="mdl-key warn" role="status">{failed}</p> : null;
  if (from) return <>{note}<ul className="mdl-rows one">{rows.map(row)}</ul></>;

  return (
    <div className="mdl-list">
      <div className="hunt">
        <input
          type="search" value={text} placeholder={`Search ${commas(rows.length)} models`}
          aria-label="Search models" spellCheck={false} autoComplete="off"
          onChange={(e) => setText(e.target.value)}
        />
        {/* The sentence that says what a switch does stands beside the search
            and not under it, so the list keeps that line. */}
        {note ?? <p className="mdl-key">Harnesses can use the models you turn on.</p>}
      </div>
      <div className="mdl-scroll">
        {groups.size ? [...groups].map(([key, group]) => {
          const shown = isOpen(key);
          /* The heading switch works on the whole provider, not only the rows a
             search left showing, so it is offered only when nothing is hidden. */
          const whole = rows.filter((m) => groupOf(m) === key);
          const switchable = whole.filter(canSwitch);
          const onCount = switchable.filter(isOn).length;
          return (
            <section key={key} className="mdl-group">
              <div className="mdl-head">
                <button type="button" className="mdl-fold" aria-expanded={shown} onClick={() => setOpen({ ...open, [key]: !shown })}>
                  <span className={`twist${shown ? " open" : ""}`}>{ICONS.twist}</span>
                  <h4>{group.name}<span className="count num">{commas(whole.length)}</span></h4>
                  <span className="mdl-state">{!switchable.length || onCount === switchable.length ? "" : onCount ? `${commas(onCount)} on` : "Off"}</span>
                </button>
                {switchable.length ? (
                  <button
                    type="button" className="sw" disabled={!!hunt}
                    aria-pressed={onCount === switchable.length ? true : onCount === 0 ? false : "mixed"}
                    aria-label={`Harnesses can use every ${group.name} model`}
                    title={hunt ? "Clear the search to switch every model at once" : onCount === switchable.length ? "Turn every model off" : "Turn every model on"}
                    onClick={() => flip(switchable, onCount !== switchable.length, true)}
                  />
                ) : <span aria-hidden={true} />}
              </div>
              {shown ? <ul className="mdl-rows">{group.rows.map(row)}</ul> : null}
            </section>
          );
        }) : <p className="a-none">No model by that name.</p>}
      </div>
    </div>
  );
}

/* The same switch on one model's own page, with the sentence that says what
   it does, because there is no list around it to say that. The switch comes
   first, so it stays put when the sentence changes. */
export function ModelSwitchRow({ thing, onSwitch }: { thing: Thing; onSwitch: (changes: ModelSwitch[]) => Promise<void> }) {
  const [moving, setMoving] = useState<boolean | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const control = thing.modelControl;
  if (!control || control.authorityId !== "local" || !control.connectionIds.length) return null;
  const on = moving ?? control.enabled;
  const flip = () => {
    setFailed(null);
    setMoving(!on);
    void onSwitch(control.connectionIds.map((connectionId) => ({ connectionId, operationKey: control.operationKey, enabled: !on })))
      .catch((error: unknown) => setFailed(notChanged(thing.name, error)))
      .finally(() => setMoving(null));
  };
  return (
    <div className="thing-do mdl-own">
      <button type="button" className="sw" aria-pressed={on} aria-label={`Harnesses can use ${thing.name}`} onClick={flip} />
      <span>{on ? "Harnesses can use this model." : "Connect does not offer this model to harnesses."}</span>
      {failed ? <p className="mdl-key warn" role="status">{failed}</p> : null}
    </div>
  );
}
