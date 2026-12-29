import { HARNESS_SIGN_IN_POLICY } from "../../../../packages/connect/src/contracts/harness-sign-in-policy";
import { OAUTH_SUBSCRIPTIONS, type OAuthSubscriptionDefinition } from "../../../../packages/connect/src/contracts/oauth-subscriptions";
import type { SetUpLineV1 } from "../../../../packages/connect/src/contracts/set-up";
import { PROVIDERS } from "../data/places";
import type { Option } from "../flows/types";
import { ChoiceTile, needsReconnect } from "./SetUpTile";

/* The plan sign in this page may offer: one that waits on no Trust switch and that the sign in
   policy does not refuse. A Claude plan signs in through Claude Code's own sign in. Any other
   plan provider is added here with a key. */
const PLANS = PROVIDERS.flatMap((place) => {
  if (place.unavailable || !place.signIn || !place.plan) return [];
  const subscription: Pick<OAuthSubscriptionDefinition, "provider" | "product" | "ownerSwitch"> = place.signIn === "claude_code" ? { provider: "Claude", product: "Claude" } : OAUTH_SUBSCRIPTIONS[place.signIn];
  const plan = subscription && !subscription.ownerSwitch && HARNESS_SIGN_IN_POLICY[subscription.provider]?.offered !== false ? subscription : undefined;
  return plan || !place.noKey ? [{ place: plan ? place : { ...place, signIn: undefined }, plan, provider: subscription?.provider }] : [];
});

/* Several providers use generic_oauth. Only offer the sheet for this plan's provider. */
export const providerForSignIn = (provider: string) => PLANS.find((choice) => choice.provider === provider);

const matches = (line: SetUpLineV1, choice: typeof PLANS[number]) => line.kind === "model" && needsReconnect(line) &&
  (line.signIn ? line.signIn.provider === choice.provider : line.label === choice.place.name);
export const offersReconnect = (line: SetUpLineV1) => PLANS.some((choice) => matches(line, choice));

/** The popular choices when Connect has no model. Each tile opens the existing provider sheet. */
export function ModelChoices({ lines, onPlace, onKey }: { lines: readonly SetUpLineV1[]; onPlace: (option: Option) => void; onKey?: () => void }) {
  const choices = PLANS.map((choice) => ({
    ...choice, reconnect: lines.some((line) => matches(line, choice)),
  })).sort((a, b) => Number(b.reconnect) - Number(a.reconnect));
  return (
    <section className="tiles-group" aria-labelledby="add-model">
      <h2 id="add-model">{lines.some((line) => line.kind === "model" && line.state === "todo") ? "Other providers" : "Add a model"}</h2>
      <div className="tiles">
        {choices.map(({ place, plan, reconnect }) => {
          const action = plan ? reconnect ? "Sign in again" : `Sign in with ${plan.product}`
            : reconnect ? "Use a new API key" : "Use an API key";
          return <ChoiceTile key={place.name} face={place} name={place.name} sub={action}
            onClick={() => onPlace(place)} />;
        })}
        {onKey ? <ChoiceTile face={{ icon: "models" }} name="More providers" sub="Browse all providers" onClick={onKey} /> : null}
      </div>
    </section>
  );
}
