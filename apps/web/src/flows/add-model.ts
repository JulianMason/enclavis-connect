import { PROVIDERS } from "../data/places";
import type { Place } from "../data/places";
import { hostOf } from "../data/say-more";
import type { Field, Key, Mood, Thing, World } from "../data/types";
import { aKey, atHome, keyLine, model, planWord, tail, turnOf } from "../data/ways-in";
import { addKeyIn, addTo, findThing, nameKeyIn, planIn, setFieldIn } from "../data/world";
import { marksOf } from "../data/world";
import { asOptions, pickSummary } from "./steps";
import { checking, keyStep, planHand, wayStep } from "./steps";
import { snagFor } from "./snags";
import type { Flow, FlowStep, Snag } from "./types";
import { THIS_MAC } from "../data/platform";

/* Who may use it. A provider is a key and a bill, which is authority, and
   authority handed over without being named is the thing this app exists to
   stop. It is asked while the provider is being added rather than found later
   on a panel, and it is the same question the panel asks under "Agent access",
   worded the same way.

   Every agent starts ticked: the answer most people want is the answer they
   already have, and untick is a shorter road than tick. */
const whoStep = (world: World): FlowStep[] => {
  const agents = marksOf(world, "agents");
  /* Nobody to ask about. The line is still written, so the moment an agent is
     attached it is covered. */
  if (!agents.length) return [];
  return [{
    id: "who", kind: "multi",
    title: "Which harnesses can use it?",
    options: asOptions(agents, (a) => (a.idle ? "Not attached" : "Attached")),
    cta: "Next",
  }];
};

/** What the "Agent access" line says, in the words the rest of the app uses. */
const openTo = (world: World, who: unknown): string => {
  const all = marksOf(world, "agents");
  if (!all.length || !Array.isArray(who)) return "Every attached harness";
  return pickSummary(who, all, "agent");
};

/* ---------------- the three Add buttons ---------------- */

/* What came back off the provider, and which of it your agents may reach for.
   Everything arrives ticked. You already said you trust the place; the point
   of the question is the odd one you do not want in an agent's hands, and
   untick is a shorter road than tick. */
const kitStep = (p: Place): FlowStep[] => {
  const kit = p.kit || [];
  if (!kit.length) return [];
  return [{
    id: "kit", kind: "multi",
    title: `${kit.length} models came back. Which should your harnesses see?`,
    options: kit.map(([name, ctx]) => ({ name, logo: p.logo, mark: p.mark, icon: p.icon, note: `${ctx} context` })),
    cta: "Next",
  }];
};

export const addModelFlow = (world: World, mood?: Mood): Flow => ({
  title: "Add provider",
  steps: [
    {
      id: "provider", kind: "pick", find: true,
      /* A place you are already on wears the same green pulse the rest of the
         window uses for a working thing. It needs no sentence. Picking it
         again simply takes a new key. */
      options: PROVIDERS.map((p) => ({
        ...p,
        on: !!findThing(world, "models", p.name),
      })),
      /* The label above the box is the whole question, so the step asks it
         once. The name of the place lives in the label, because that is the
         one thing the panel title no longer says. */
      then: (p: Place): FlowStep[] => {
        /* A place you are already on is not being discovered again. The
           models are already on the shelf and already answered for, so the
           line is the way in and nothing else. */
        const held = !p.open && !!findThing(world, "models", p.name);
        const ask: FlowStep[] = [
          ...(p.open
            ? [{ id: "address", kind: "field", label: "Address", placeholder: "https://", cta: "Next" } as FlowStep]
            : []),
          ...(p.local
            ? [{ id: "address", kind: "field", label: `${p.name} address`, value: p.address, cta: "Check it" } as FlowStep]
            : p.plan
              ? [wayStep(p)]
              : [keyStep(p)]),
        ];
        const look: FlowStep = {
          kind: "wait", title: "Checking",
          working: (v) => `Talking to ${v.provider.open ? hostOf(v.address) : v.provider.name}`,
          done: (v) => `Ready. ${v.provider.found} models found.`,
          /* The one place a check is allowed to end badly. What it finds is
             written down in the scenario, so every failure on this screen is
             a failure somebody chose the words for. */
          snag: (v) => snagFor(mood, v.provider, v.address),
          cta: held ? "Done" : "Next",
        };
        return held ? [...ask, look] : [...ask, look, ...kitStep(p), ...whoStep(world)];
      },
    },
  ],
  end: (world, v) => {
    const p: Place = v.provider;
    const name = p.open ? hostOf(v.address) : p.name;
    /* Signed in, or holding a key. Nothing else can come out of the way step. */
    const signed = !!(v.way && v.way.plan);
    /* The first key a place gets needs no name: there is nothing yet to tell
       it apart from. It is home, though, because the second key has to have
       somewhere to come back to. */
    const keys = signed || p.local ? null : [atHome(aKey("", tail(v.key), "In use"))];
    const already = findThing(world, "models", name);
    if (already) {
      if (p.local) return { world: setFieldIn(world, "models", name, "Address", v.address, "Change"), land: name };
      /* A place you are already on keeps the keys it holds. A new one joins
         them and waits its turn. */
      const on = signed
        ? planIn(world, name, planWord(p))
        : addKeyIn(world, name, "", tail(v.key));
      return { world: on, land: name };
    }
    /* Added over the top of a bad check. The place is yours and nothing came
       back off it, so it lands saying so rather than looking healthy and
       empty. */
    const snag: Snag | null = v.snag || null;
    const agents = marksOf(world, "agents");
    /* Every agent, said as "every", so the line does not go stale the day
       another agent is attached. */
    const offer: Thing["offer"] = !agents.length || !Array.isArray(v.who) || v.who.length === agents.length
      ? "all"
      : (v.who as string[]);
    const wanted: string[] = Array.isArray(v.kit) ? v.kit : (p.kit || []).map(([m]) => m);
    /* Everything that came back stands under the provider. The ones you did
       not tick are there and turned off, because a model you can see and have
       not offered is a decision you made and can undo. */
    const kit = snag ? [] : (p.kit || []).map(([m, ctx]) => ({
      ...model(m, name, p.logo, `${ctx} tokens`, p.cost || "Billed by the provider",
        wanted.includes(m) ? offer : null),
      icon: p.icon,
    }));
    const on = kit.filter((m) => m.offer).length;
    const item: Thing = {
      name, logo: p.logo, mark: p.mark, icon: p.icon, keys,
      state: snag ? "Needs attention" : "Ready",
      ...(snag ? { warn: true } : {}),
      meta: snag
        ? snag.say
        : p.local
          ? `Local · ${p.found} models pulled`
          : `${signed ? "On a plan" : "1 key"} · ${p.found} models`,
      fields: [
        ["Address", v.address || p.address, "Change"],
        p.local
          ? ["Credential", `Not needed. It runs on ${THIS_MAC}`]
          : signed
            ? ["Credential", `${planWord(p)}, signed in`, "Change"]
            : ["Keys", keyLine(keys ?? []), "Manage"],
        ...(p.local || signed ? [] : [["Rotation", turnOf("limit").word, "Change"] as Field]),
        ["Models", snag ? "None came back" : `${on} of ${kit.length} on`, "Manage"],
        ["Harness access", openTo(world, v.who), "Change"],
        ["Added", "Just now"],
      ],
    };
    return { world: addTo(world, "models", item, kit), land: name };
  },
});

/* Another key for a place you are already on. It joins the others and waits,
   because the key doing the work is doing it well.

   The name is asked for here rather than offered later, because a second key
   is the moment the last four stop being enough. Nobody memorises a key, and
   "…c19d or …4a1f" is not a question anybody can answer. */
export const addKeyFlow = (name: string): Flow => ({
  title: "Add a key",
  steps: [
    { id: "key", kind: "field", label: `${name} key`, placeholder: "sk", secret: true, cta: "Check the key" },
    {
      kind: "wait", title: "Checking",
      working: () => `Talking to ${name}`,
      done: () => "It works. Give it a name.",
      cta: "Next",
    },
    {
      id: "said", kind: "field", title: "What should this key be called?",
      label: "Name", placeholder: "Team billing",
      note: "For you, not for the provider. The last four digits stay beside it.",
      cta: "Save it",
    },
  ],
  end: (world, v) => ({ world: addKeyIn(world, name, String(v.said || ""), tail(v.key)), land: name }),
});

/** Naming a key you already hold. A name typed in a hurry is the one you live
 *  with, so it can be changed without touching the key itself. */
export const nameKeyFlow = (name: string, key: Key): Flow => ({
  title: `Name the key ${key.tail}`,
  land: name,
  steps: [
    {
      id: "said", kind: "field", title: "What should this key be called?",
      label: "Name", value: key.said ?? "", placeholder: "Team billing",
      note: "For you, not for the provider. Nothing is sent anywhere.",
      cta: "Save it",
    },
  ],
  end: (world, v) => ({ world: nameKeyIn(world, name, key.tail, String(v.said || "")), land: name }),
});

/* The way back to a subscription from a place that is holding keys. It says
   what it costs first, because the keys do not survive it. */
export const usePlanFlow = (thing: Thing, p: Place): Flow => {
  const held = (thing.keys || []).length;
  return {
    title: `Sign in to ${p.plan}`,
    land: thing.name,
    steps: [
      ...(held
        ? [{
            kind: "note", title: `Sign in instead of using ${held === 1 ? "a key" : "keys"}?`,
            lines: [
              `Connect forgets the ${held === 1 ? "key" : `${held} keys`} it holds for ${thing.name}`,
              "Your harnesses keep working, on your subscription instead",
            ],
            cta: "Sign in",
          } as FlowStep]
        : []),
      planHand(p),
      checking(`Talking to ${thing.name}`, "Ready."),
    ],
    end: (w) => ({ world: planIn(w, thing.name, planWord(p)), land: thing.name }),
  };
};
