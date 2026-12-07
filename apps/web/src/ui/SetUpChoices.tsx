import { STARTERS, agentFace } from "../data/agents";
import { PROVIDERS } from "../data/places";
import type { Option } from "../flows/types";
import { ChoiceTile } from "./SetUpTile";

const PLANS = PROVIDERS.filter((place) => place.signIn && place.plan);
const POPULAR = ["Claude Code", "Codex", "OpenCode", "Cursor CLI"];

/** The popular choices when Connect has no model: each opens the sign in or key flow it already has. */
export function ModelChoices({ onPlace, onKey }: { onPlace: (option: Option) => void; onKey: () => void }) {
  return (
    <section className="tiles-group" aria-labelledby="add-model">
      <h2 id="add-model">Add a model</h2>
      <div className="tiles">
        {PLANS.map((place) => <ChoiceTile key={place.name} face={place} name={place.name} sub={place.plan === place.name ? undefined : place.plan} onClick={() => onPlace(place as unknown as Option)} />)}
        <ChoiceTile face={{ icon: "key" }} name="Paste a key" sub="Any provider" onClick={onKey} />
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
        {STARTERS.filter((agent) => POPULAR.includes(agent.name)).map((agent) => <ChoiceTile key={agent.name} face={agentFace(agent.name)} name={agent.name} sub={agent.who} onClick={() => onOpen(agent.name)} />)}
      </div>
    </section>
  );
}
