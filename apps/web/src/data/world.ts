import { actLine, actsIn, floorFor, strictest } from "./acts";
import { linkFields, metaOf, serviceOf } from "./links";
import type { Link } from "./links";
import { aKey, canWork, homeKey, inUse, keyLine, offerWord, turnOf } from "./ways-in";
import type { Area, Field, Key, Rule, SectionKey, Thing, Turn, World } from "./types";

export const marksOf = (world: World, key: SectionKey): Thing[] => world[key].marks;
export const listOf = (world: World, key: SectionKey): Thing[] => world[key].rows ?? world[key].marks;
export const countOf = (world: World, key: SectionKey): number => listOf(world, key).length;

/** Every model that came off one place. The models are a flat list with the
 *  provider written on each row, so a provider's own set is read back off
 *  that rather than held twice and kept in step by hand. */
export const kitOf = (world: World, from: string): Thing[] =>
  listOf(world, "models").filter((m) => m.from === from);

/** Whether a model can actually be reached, which is a fact about the place
 *  it comes from and not about the model. A row that says nothing about this
 *  is a row that will let an agent reach for something that cannot answer. */
export const ableOf = (world: World, m: Thing): string => {
  const from = m.from ? findThing(world, "models", m.from) : undefined;
  if (!from) return "Provider removed";
  if (from.state !== "Ready") return from.state;
  const keys = from.keys;
  /* A place on a plan holds no keys, so there is nothing here to be wrong. */
  if (keys && keys.length && !keys.some((k) => k.state === "In use" && canWork(k))) return "No key working";
  return "Available";
};

/* What Home shows for a set. An agent counts on Home once it is attached,
   which is the same test Diagnostics counts by; one that is only installed
   waits on the Agents page. A skill counts once it is turned on; one that is
   off waits on the Skills page. A circle's number counts what its name says. */
export const homeMarks = (world: World, key: SectionKey): Thing[] =>
  key === "agents" ? marksOf(world, key).filter((t) => !t.idle)
    : key === "skills" ? listOf(world, key).filter((t) => t.on)
      : marksOf(world, key);
export const homeCount = (world: World, key: SectionKey): number =>
  key === "agents" || key === "skills" ? homeMarks(world, key).length : countOf(world, key);

/** A name is enough to find a thing, whether the click came from a mark on
 *  the canvas or a row in the list. */
export const findThing = (world: World, key: SectionKey, name: string): Thing | undefined =>
  [...world[key].marks, ...(world[key].rows ?? [])].find((t) => (t.id ?? t.name) === name);

export const isMark = (world: World, key: SectionKey, thing: Thing): boolean =>
  world[key].marks.includes(thing);

/** The one way out of a settings page, said in that thing's own words. In
 *  Models a mark is the place models come from, so taking it away is not
 *  the same as taking away one model. */
export const leaveWord = (world: World, key: SectionKey, thing: Thing): string =>
  key === "agents"
    ? "Detach this harness"
    : key === "connections"
      ? "Remove this connection"
      : key === "skills"
        ? "Turn this skill off"
        : key === "packages"
          ? "Remove this package"
          : isMark(world, key, thing)
            ? "Remove this provider"
            : "Remove this model";

/* ---------------- changing the world ---------------- */

const swap = (list: Thing[], name: string, change: Partial<Thing>): Thing[] =>
  list.map((item) => (item.name === name ? { ...item, ...change } : item));

/** One thing changes and both the stack and the list see it, because they
 *  read the same entry. */
export const reworld = (world: World, key: SectionKey, name: string, change: Partial<Thing>): World => ({
  ...world,
  [key]: {
    ...world[key],
    marks: swap(world[key].marks, name, change),
    ...(world[key].rows ? { rows: swap(world[key].rows, name, change) } : {}),
  },
});

const withField = (
  thing: Thing,
  label: string,
  value: string,
  action?: string | null,
): { fields: Field[] } => ({
  fields: thing.fields.map((f): Field => {
    if (f[0] !== label) return f;
    const kept = action === undefined ? f[2] : action;
    return kept ? [label, value, kept] : [label, value];
  }),
});

/** Offering a model is a change to the world like any other, so the shelf, the
 *  model's own page and the count on the provider all say it at once. */
export const offerIn = (world: World, name: string, offer: Thing["offer"]): World => {
  const m = findThing(world, "models", name);
  if (!m) return world;
  return reworld(world, "models", name, { offer, ...withField(m, "Harness access", offerWord(offer)) });
};

/** Every change to a place's keys goes through one door, so the list, the line
 *  above it and the words under the name can never tell different stories. */
export const keysIn = (world: World, name: string, keys: Key[]): World => {
  const p = findThing(world, "models", name);
  if (!p) return world;
  const models = p.meta.split(" · ").slice(1).join(" · ");
  /* A place that was signed in and is then handed a key trades one line for
     the other, so the page never shows a plan and a key at the same time. */
  const swapped = p.fields.some((f) => f[0] === "Keys") ? "Keys" : "Credential";
  /* A place holding keys and no working one cannot be reached, and it used to
     go on saying Ready while every model under it said No key working. The
     word is only ever moved between these two, so a place that is stopped or
     mid flight keeps whatever it was already saying. */
  const dead = keys.length > 0 && !keys.some((k) => k.state === "In use" && canWork(k));
  const word = dead ? "No key working" : p.state === "No key working" ? "Ready" : p.state;
  return reworld(world, "models", name, {
    keys,
    state: word,
    warn: word === "No key working" ? true : p.state === "No key working" ? false : p.warn,
    meta: `${keys.length === 1 ? "1 key" : `${keys.length} keys`} · ${models}`,
    fields: p.fields.map((f): Field => (f[0] === swapped ? ["Keys", keyLine(keys), "Manage"] : f)),
  });
};

/** The same door the other way. Signing in puts the plan on the line the keys
 *  were on and lets them go, because a place is reached one way at a time. */
export const planIn = (world: World, name: string, word: string): World => {
  const p = findThing(world, "models", name);
  if (!p) return world;
  const models = p.meta.split(" · ").slice(1).join(" · ");
  const swapped = p.fields.some((f) => f[0] === "Credential") ? "Credential" : "Keys";
  return reworld(world, "models", name, {
    keys: undefined,
    meta: `On a plan · ${models}`,
    fields: p.fields.map((f): Field =>
      (f[0] === swapped ? ["Credential", `${word}, signed in`, "Change"] : f)),
  });
};

export const addKeyIn = (world: World, name: string, said: string, last: string): World => {
  const p = findThing(world, "models", name);
  if (!p) return world;
  const keys = p.keys ?? [];
  /* The first key a place is given is the one it works with, and it is home
     as well: a set with a working key and nowhere to come back to would send
     the next limit somewhere and leave it there. */
  const first = !inUse(keys);
  return keysIn(world, name, [
    ...keys,
    { ...aKey(said, last, first ? "In use" : "Spare"), ...(first ? { home: true } : {}) },
  ]);
};

/** Naming a key after the fact. The name is the only part of a key anybody
 *  reads, and one typed in a hurry is the one you live with. */
export const nameKeyIn = (world: World, name: string, last: string, said: string): World => {
  const p = findThing(world, "models", name);
  if (!p?.keys) return world;
  return keysIn(world, name, p.keys.map((k) => (k.tail === last ? { ...k, said } : k)));
};

/** Home and the work, written in one go. Two calls would leave a moment where
 *  the set has two keys in use or none, and every line on the page is worked
 *  out from that set. `use` is null when nothing is to work at all, which is
 *  what a strict rule over a limited default comes to. */
const setKeys = (world: World, name: string, home: string, use: string | null): World => {
  const p = findThing(world, "models", name);
  if (!p?.keys) return world;
  return keysIn(world, name, p.keys.map((k) => ({
    ...k,
    home: k.tail === home,
    state: k.tail === use ? "In use" as const : k.state === "In use" ? "Spare" as const : k.state,
  })));
};

/** Choosing where work lives. Home is a preference and In use is a fact, so
 *  this sets the first and only moves the second when the key can actually
 *  take it: naming a rate limited key as home says where work belongs, not
 *  that it should be sent somewhere it will fail. */
export const homeKeyIn = (world: World, name: string, last: string): World => {
  const p = findThing(world, "models", name);
  const keys = p?.keys ?? [];
  const picked = keys.find((k) => k.tail === last);
  if (!picked) return world;
  /* Only the key that was working steps down, and only if the work has
     somewhere better to go. A key the provider has stopped accepting keeps
     saying so, because moving the work elsewhere does not make it good. */
  return setKeys(world, name, last, canWork(picked) ? last : inUse(keys)?.tail ?? null);
};

/** Changing the rule. A rule that only files an answer and changes nothing is
 *  a rule nobody can test, so choosing one puts the work where that rule says
 *  the work goes.
 *
 *  Stay is the strict one: work sits at home whatever shape home is in, so a
 *  limited default means nothing is working and the place says so. That is the
 *  promise the rule makes, and letting the work quietly sit on a spare would
 *  break it while the screen claimed otherwise. Move puts the work at home
 *  when home can take it and on the first key that can when it cannot. Spread
 *  leaves the work wherever the last turn left it. */
export const turnIn = (world: World, name: string, turn: Turn): World => {
  const p = findThing(world, "models", name);
  if (!p) return world;
  const keys = p.keys ?? [];
  const at = homeKey(keys);
  const world2 = reworld(world, "models", name, {
    turn,
    fields: (p.fields ?? []).map((f): Field => (f[0] === "Rotation" ? ["Rotation", turnOf(turn).word, "Change"] : f)),
  });
  if (!at || turn === "spread") return world2;
  const use = canWork(at) ? at.tail : turn === "stay" ? null : keys.find(canWork)?.tail ?? null;
  return setKeys(world2, name, at.tail, use);
};

/** Forgetting a key. Connect keeps no copy, so this is the whole of it. The
 *  last one cannot go this way: a place with no way in and no plan is not a
 *  place you hold, and that is what Disconnect is for. */
export const dropKeyIn = (world: World, name: string, last: string): World => {
  const p = findThing(world, "models", name);
  const keys = p?.keys ?? [];
  if (keys.length < 2) return world;
  const left = keys.filter((k) => k.tail !== last);
  /* The work never sits with nobody, and neither does home. If the key that
     was doing the work has just gone, the first one that can take it does; if
     the one that was home has gone, the same key inherits that too, because a
     set with nowhere to come back to has no rule left to run. */
  const on = left.some((k) => k.state === "In use") ? left : left.map((k, i) =>
    (i === left.findIndex((x) => canWork(x)) ? { ...k, state: "In use" as const } : k));
  const kept = on.some((k) => k.home)
    ? on
    : on.map((k, i) => (i === Math.max(0, on.findIndex((x) => canWork(x))) ? { ...k, home: true } : k));
  return keysIn(world, name, kept);
};

/** Rotating means handing the work to the next key that is not sitting out a
 *  limit. Pressed with nowhere to go, it changes nothing. */
export const rotateIn = (world: World, name: string): World => {
  const p = findThing(world, "models", name);
  const keys = p?.keys ?? [];
  const at = keys.findIndex((k) => k.state === "In use");
  const next = keys
    .map((k, i) => ({ k, i }))
    .filter(({ k, i }) => i !== at && canWork(k))
    .sort((a, b) => ((a.i > at) === (b.i > at) ? a.i - b.i : a.i > at ? -1 : 1))[0];
  if (!next) return world;
  /* Rotate moves the work, not the home. Pressing it because today's key is
     slow should not quietly rewrite where work belongs tomorrow. */
  return setKeys(world, name, homeKey(keys)?.tail ?? next.k.tail, next.k.tail);
};

/** Every rule change goes through one door, so the act, the count above it and
 *  the line under the connection's name are one fact told three ways and never
 *  drift apart. Naming no act rules the whole area at once. */
export const ruleIn = (
  world: World,
  name: string,
  areaName: string,
  actName: string | null,
  rule: Rule,
): World => {
  const c = findThing(world, "connections", name);
  if (!c) return world;
  /* Raised to the service's own floor on the way in, rather than checked on
     the way out. A rule written weaker than the provider allows and refused
     later is a rule that was saved and disobeyed, which is the one shape a
     permission screen must never have. */
  const service = serviceOf(c);
  const acts: Area[] = actsIn(c).map((a) => (a.name !== areaName ? a : {
    ...a,
    acts: a.acts.map((x) => (actName === null || x.name === actName
      ? { ...x, rule: strictest(rule, floorFor(service, x.name)) }
      : x)),
  }));
  return reworld(world, "connections", name, {
    acts,
    ...withField({ ...c, acts }, "Actions", actLine(acts)),
  });
};

/** The one door every change to a connection goes through.
 *
 *  Signing in again, pausing it, renaming it, a check that failed: each used
 *  to rewrite its own corner of the row, so a connection that had been
 *  reauthorised still carried the old account in its meta line and the old
 *  failure in its fields. The state, the line and the fields are worked out
 *  here from the link, together, every time. */
export const linkIn = (world: World, name: string, patch: Partial<Link>, also: Partial<Thing> = {}): World => {
  const c = findThing(world, "connections", name);
  if (!c) return world;
  const link: Link = { ...(c.link ?? { by: "sign" }), ...patch };
  /* Who may use it is the one fact on the page that is nobody's business but
     yours, so it is carried across rather than worked out again. */
  const agents = c.fields.find((f) => f[0] === "Harness access")?.[1] ?? "Every attached harness";
  const next: Thing = { ...c, ...also, link };
  return reworld(world, "connections", name, {
    ...also,
    link,
    meta: metaOf(next),
    fields: linkFields(next, agents),
    warn: next.state === "Needs attention",
    idle: next.state === "Setup required" || next.state === "Found on this Mac",
  });
};

export const addTo = (world: World, key: SectionKey, item: Thing, alsoRows?: Thing[]): World => ({
  ...world,
  [key]: {
    ...world[key],
    marks: [...world[key].marks, item],
    ...(world[key].rows ? { rows: [...world[key].rows, ...(alsoRows ?? [])] } : {}),
  },
});

export const dropFrom = (world: World, key: SectionKey, name: string): World => ({
  ...world,
  [key]: {
    ...world[key],
    marks: world[key].marks.filter((m) => m.name !== name),
    ...(world[key].rows ? { rows: world[key].rows.filter((r) => r.name !== name) } : {}),
  },
});

/** Put several field lines right at once, found by their current label. A
 *  state that changes what a thing is changes what most of its lines say, and
 *  doing that one call at a time left pages half in the old state. Give a pair
 *  to change the label as well as the value. */
export const sayIn = (
  world: World,
  key: SectionKey,
  name: string,
  say: Record<string, string | [string, string]>,
): World => {
  const thing = findThing(world, key, name);
  if (!thing) return world;
  return reworld(world, key, name, {
    fields: (thing.fields ?? []).map(([label, value, action]) => {
      const put = say[label];
      if (put === undefined) return [label, value, action] as Field;
      return (typeof put === "string" ? [label, put] : put) as Field;
    }),
  });
};

export const setFieldIn = (
  world: World,
  key: SectionKey,
  name: string,
  label: string,
  value: string,
  action?: string | null,
): World => {
  const thing = findThing(world, key, name);
  if (!thing) return world;
  return reworld(world, key, name, withField(thing, label, value, action));
};

/** A line a thing may not have carried yet. Some fields are only true once
 *  something has been set up, so the page did not have them to begin with and
 *  setting them would have written into nothing. This puts the line where it
 *  belongs the first time and writes over it every time after. */
export const putFieldIn = (
  world: World,
  key: SectionKey,
  name: string,
  label: string,
  value: string,
  /** null for a line that is a fact and not a setting. */
  action: string | null,
  after: string,
): World => {
  const thing = findThing(world, key, name);
  if (!thing) return world;
  if (thing.fields.some((f) => f[0] === label)) return setFieldIn(world, key, name, label, value, action);
  const fields: Field[] = [];
  thing.fields.forEach((f) => {
    fields.push(f);
    if (f[0] === after) fields.push(action ? [label, value, action] : [label, value]);
  });
  return reworld(world, key, name, { fields });
};

/** A line whose label was only ever true while something had not happened
 *  yet. "Would land at" becomes "Found at" the moment it does, and keeping
 *  both would leave the page saying a thing is coming after it arrived. */
export const renameFieldIn = (
  world: World,
  key: SectionKey,
  name: string,
  from: string,
  to: string,
  value: string,
): World => {
  const thing = findThing(world, key, name);
  if (!thing) return world;
  return reworld(world, key, name, {
    fields: thing.fields.map((f): Field => (f[0] === from ? [to, value] : f)),
  });
};

/** Four marks is what a 140px circle can carry at rest without the stacks
 *  touching. Past that the set folds behind one count, which opens again
 *  under the pointer. */
export const MAX_DISCS = 4;
