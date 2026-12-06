import { PLACES } from "../data/places";
import type { AgentMood, SectionKey, Thing, World } from "../data/types";
import { planWord, tail } from "../data/ways-in";
import { addKeyIn, dropFrom, leaveWord, listOf, marksOf, offerIn, planIn, reworld, setFieldIn } from "../data/world";
import { modelSummary } from "./attach-agent";
import { repairFlow } from "./agent-manage";
import { aliasFlow, labelFlow, signInAgainFlow } from "./link-manage";
import { agentAccessFlow, connAccessFlow } from "./access";
import { connectForFlow } from "./connect-for";
import { useConnectionFlow } from "./use-connection";
import { accessFlow, skillTechFlow, updateSkillFlow } from "./skill-manage";
import {
  packAccountsFlow, packAgentsFlow, packRecoverFlow, packTechFlow, packUpdateFlow,
} from "./package-manage";
import { asOptions, checking, inSentence, pickSummary, wayStep } from "./steps";
import type { Flow, FlowStep } from "./types";
import { THIS_MAC } from "../data/platform";

/* ---------------- the actions beside a field ---------------- */

export const fieldFlow = (
  world: World,
  key: SectionKey,
  thing: Thing,
  label: string,
  action: string | null,
  mood?: AgentMood,
): Flow | Promise<Flow> => {
  const name = thing.name;
  const back = { title: `${name} · ${label}`, land: name };

  /* A place you signed into can be signed into again, or handed a key instead.
     The same two rows that first asked the question ask it again. */
  const place = key === "models" && label === "Credential" ? PLACES.find((x) => x.name === name) : null;
  if (place && place.plan) {
    return {
      ...back,
      steps: [wayStep(place), checking(`Talking to ${name}`, "Ready.")],
      end: (w, v) => ({
        world: v.way.plan ? planIn(w, name, planWord(place)) : addKeyIn(w, name, "", tail(v.key)),
        land: name,
      }),
    };
  }

  if (action === "Replace" || action === "Add a token") {
    return {
      ...back,
      steps: [
        { id: "key", kind: "field", title: `Paste the new ${inSentence(label)}`, label, secret: true, cta: "Check it" },
        checking(`Talking to ${name}`, "It works."),
      ],
      end: (w, v) => {
        const worded = label === "Key" || label === "Token"
          ? `Key ending ${tail(v.key)}`
          : `API key ending ${tail(v.key)}`;
        let next = setFieldIn(w, key, name, label, worded, "Replace");
        if (thing.idle) next = reworld(next, key, name, { state: "Ready", idle: false });
        return { world: next, land: name };
      },
    };
  }

  /* A connection's lines are about a way in, not about a value to retype.
     Signing in again used to write one line of text and leave the state, the
     last check and the failure exactly where they were. */
  if (key === "connections" && thing.link) {
    if (action === "Sign in again") return signInAgainFlow(thing);
    if (label === "Your label") return labelFlow(thing);
    if (label === "Harnesses call it") return aliasFlow(world, thing);
  }

  /* Putting a hand edited config back is the same repair whether it is asked
     for beside the line or from the button at the top of the page, so there is
     one of it. */
  if (action === "Put it back") return repairFlow(thing, mood);

  /* A skill's lines are about files rather than about settings, so they open
     their own flows. Agent access in particular is not a sentence to retype:
     it is a set of copies to write and withdraw, and saving it as text let a
     page claim three agents over two copies. */
  /* A missing door is a missing door wherever it is noticed. A skill, a
     package and an agent all say the same line and all open the same journey,
     because a second wizard behind one of them would be a second set of
     questions about the same connection. */
  if (action && action.startsWith("Connect ")) {
    return connectForFlow(world, thing, action.slice("Connect ".length));
  }

  /* And a door that is already open twice is a question, not a journey. The
     accounts exist; the only missing fact is which of them this thing reads.
     Sending somebody to the connection wizard for that would add a third. */
  if (action && action.startsWith("Choose ")) {
    return useConnectionFlow(world, key, thing, action.slice("Choose ".length));
  }

  /* A package's lines are the same shape as a skill's and open different
     journeys, because what sits behind them is a whole install rather than one
     file. Every one of these already exists as its own flow, so this only
     decides which. */
  if (key === "packages") {
    if (action === "Technical details") return packTechFlow(world, thing);
    if (action === "Check for updates" || action === "Review update") return packUpdateFlow(world, thing);
    if (action === "Change harnesses") return packAgentsFlow(world, thing);
    if (action === "Change accounts") return packAccountsFlow(world, thing);
    if (action === "Recover") return packRecoverFlow(world, thing);
  }

  if (key === "skills") {
    if (action === "Technical details") return skillTechFlow(thing);
    if (label === "Harness access") return accessFlow(world, thing);
    if (label === "Update") return updateSkillFlow(thing);
  }

  /* An agent is not given one model, it is given the routes it may take. So
     what it may reach is a set of ticks, and what it opens on is a separate,
     smaller question about a default. Connect used to ask only the second one,
     which quietly made it a switch rather than a door. */
  if (label === "Model access") {
    const all = listOf(world, "models");
    return {
      ...back,
      steps: [{
        id: "models", kind: "multi", title: `Which models may ${name} reach?`,
        options: asOptions(all, (m) => m.meta.split(" · ")[0] as string),
        cta: "Save",
      }],
      end: (w, v) => ({ world: setFieldIn(w, key, name, label, modelSummary(v.models, all), "Change"), land: name }),
    };
  }

  if (label === "Model" || action === "Choose one") {
    return {
      ...back,
      steps: [{
        id: "model", kind: "pick", title: `Which model should ${name} use?`,
        options: [
          ...asOptions(listOf(world, "models"), (m) => m.meta.split(" · ")[0] as string),
          { name: "It chooses", icon: "models", note: "No default" },
        ],
      }],
      end: (w, v) => ({ world: setFieldIn(w, key, name, label, v.model.name, "Change"), land: name }),
    };
  }

  /* What an agent may reach, and what may reach an account, are the same
     entry read from its two ends. They used to be two saved sentences, one on
     each page, and changing either left the other one lying. */
  if (label === "Tool access") return agentAccessFlow(world, thing);

  if (label === "Harness access") {
    if (key === "connections") return connAccessFlow(world, thing);
    const all = marksOf(world, "agents");
    /* A model carries who may use it, so the marks open on the answer that is
       already true and the same answer is written back to the shelf. A
       provider is not a model: it is the place they stand on, and it carries
       the answer as a line like every other section does. What tells them
       apart is that a model knows where it came from. */
    const isModel = key === "models" && !!thing.from;
    const now = isModel ? thing.offer : "all";
    return {
      ...back,
      steps: [{
        id: "agents", kind: "multi", title: `Which harnesses can use ${name}?`,
        options: asOptions(all, (a) => (a.idle ? "Not attached" : "Attached")).map((o) => ({
          ...o,
          off: now === "all" ? false : !(Array.isArray(now) && now.includes(o.name)),
        })),
        cta: "Save",
      }],
      end: (w, v) => {
        if (!isModel) {
          return { world: setFieldIn(w, key, name, label, pickSummary(v.agents, all, "agent"), "Change"), land: name };
        }
        const every = v.agents.length === all.length;
        return { world: offerIn(w, name, v.agents.length ? (every ? "all" : v.agents) : null), land: name };
      },
    };
  }

  /* Anything else with a Change beside it is a line you can retype. */
  const held = thing.fields.find((f) => f[0] === label);
  return {
    ...back,
    steps: [
      {
        id: "text", kind: "field", title: `Change the ${inSentence(label)}`,
        label, value: String(held?.[1] ?? ""), cta: "Save",
      } as FlowStep,
    ],
    end: (w, v) => ({ world: setFieldIn(w, key, name, label, v.text, "Change"), land: name }),
  };
};

/* ---------------- taking something away ---------------- */

/* The title names the deed, the question names the thing, the button ends
   it. The same sentence is never printed three times. */
export const leaveFlow = (key: SectionKey, thing: Thing): Flow => ({
  title: leaveWord(key),
  steps: [
    {
      kind: "note", title: `${thing.name} goes. Here is what that means.`,
      lines: [`Your harnesses lose ${thing.name} straight away`, `Nothing else on ${THIS_MAC} is touched`],
      cta: "Remove it",
      danger: true,
    },
  ],
  end: (w) => ({ world: dropFrom(w, key, thing.name), land: null }),
});
