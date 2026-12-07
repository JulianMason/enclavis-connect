import { HARNESS_SIGN_IN_POLICY } from "../../../../packages/connect/src/contracts/harness-sign-in-policy";
import { OAUTH_SUBSCRIPTIONS } from "../../../../packages/connect/src/contracts/oauth-subscriptions";
import { STARTERS, agentFace } from "../data/agents";
import { PROVIDERS } from "../data/places";
import type { Option } from "../flows/types";
import { ChoiceTile } from "./SetUpTile";

/* The plan sign in this page may offer: one that waits on no Trust switch and that the sign in
   policy does not refuse. Any other plan provider is added here with a key. */
const planOf = (place: (typeof PROVIDERS)[number]) => {
  const plan = place.signIn ? OAUTH_SUBSCRIPTIONS[place.signIn] : undefined;
  return plan && !plan.ownerSwitch && HARNESS_SIGN_IN_POLICY[plan.provider]?.offered !== false ? plan.product : undefined;
};
const PLANS = PROVIDERS.filter((place) => place.signIn && place.plan && (planOf(place) || !place.noKey));
const POPULAR = ["Claude Code", "Codex", "OpenCode", "Cursor CLI"];

/** The popular choices when Connect has no model. Each tile says how it adds, and opens that way in the sheet Connect already has. */
export function ModelChoices({ onPlace, onKey }: { onPlace: (option: Option) => void; onKey: () => void }) {
  return (
    <section className="tiles-group" aria-labelledby="add-model">
      <h2 id="add-model">Add a model</h2>
      <div className="tiles">
        {PLANS.map((place) => {
          const plan = planOf(place);
          return <ChoiceTile key={place.name} face={place} name={place.name} sub={plan ? `Sign in with ${plan}` : "Paste a key"}
            onClick={() => onPlace((plan ? place : { ...place, signIn: undefined }) as unknown as Option)} />;
        })}
        <ChoiceTile face={{ icon: "key" }} name="Other provider" sub="Paste a key" onClick={onKey} />
      </div>
    </section>
  );
}

/** Harnesses most people start with, when none is on this Mac. Each opens its page, where it installs. */
export function HarnessChoices({ onOpen }: { onOpen: (name: string) => void }) {
  return (
    <section className="tiles-group" aria-labelledby="add-harness">
      <h2 id="add-harness">Add a harness</h2>
      <div className="tiles">
        {STARTERS.filter((agent) => POPULAR.includes(agent.name)).map((agent) => <ChoiceTile key={agent.name} face={agentFace(agent.name)} name={agent.name} onClick={() => onOpen(agent.name)} />)}
      </div>
    </section>
  );
}
