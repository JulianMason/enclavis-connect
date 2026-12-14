import type { ControlStatusV1, HarnessSignInV1 } from "../../../../packages/connect/src/contracts/types";
import { addFoundSignIn, type ControlAsk } from "../../../../packages/connect/src/contracts/set-up";
import { HARNESS_SIGN_IN_POLICY } from "../../../../packages/connect/src/contracts/harness-sign-in-policy";
import { OAUTH_SUBSCRIPTIONS } from "../../../../packages/connect/src/contracts/oauth-subscriptions";
import { envelope, record, sameCommand } from "./change";
import type { ControlTransport } from "./types";

export type FoundSignIn = HarnessSignInV1;

/** The plan sign ins harnesses on this Mac hold that no model uses yet. Never a token. */
export const foundPlanSignIns = (status: ControlStatusV1 | null | undefined): readonly FoundSignIn[] => status?.product.connections.harnessSignIns ?? [];

// A borrowed plan is redacted to its provider and profile. Check the source before
// preparing, and bind the applied connection receipt to that one plan.
export const checkSignIn = (ask: ControlAsk, found: readonly FoundSignIn[]): ControlAsk => {
  let pending: { id: string; digest: string; generation: number } | undefined;
  return async (id, operation, input) => {
    if (id !== "connections.add") return ask(id, operation, input);
    if (operation === "prepare") {
      pending = undefined;
      const source = record(input.credential)?.source;
      const item = found.find(one => one.source === source);
      const subscription = item && Object.values(OAUTH_SUBSCRIPTIONS).find(plan => plan.provider === item.provider && plan.modelEndpoint === item.endpoint);
      if (!item || item.expired || !HARNESS_SIGN_IN_POLICY[item.provider]?.offered || !subscription || subscription.profile !== item.profile || subscription.product !== item.plan ||
          !sameCommand(input, { kind: "add_model", authorityId: "local", provider: item.provider, endpoint: item.endpoint, credential: { kind: "harness_sign_in", source: item.source } })) {
        throw new Error("Review the available sign-ins in Models before trying again.");
      }
      const answer = await ask(id, operation, input);
      const plan = record(answer);
      if (plan?.status !== "ready") return answer;
      const expected = { kind: "add_model", provider: item.provider, label: item.plan.trim(), endpoint: item.endpoint, wireProfile: subscription.wireProfile,
        credential: { kind: "oauth", provider: item.provider, subscriptionProfile: item.profile } };
      if (plan.schema !== "ConnectionPlanV1" || typeof plan.planId !== "string" || !plan.planId || typeof plan.planDigest !== "string" || !plan.planDigest ||
          typeof plan.expectedGeneration !== "number" || !Number.isSafeInteger(plan.expectedGeneration) || plan.expectedGeneration < 0 ||
          !sameCommand(plan.command, expected)) {
        throw new Error("The provider changed. Review the sign-in again.");
      }
      pending = { id: plan.planId, digest: plan.planDigest, generation: plan.expectedGeneration };
      return answer;
    }
    const plan = pending;
    pending = undefined;
    if (!plan || operation !== "commit" || input.planId !== plan.id || input.planDigest !== plan.digest) throw new Error("Review the sign-in again.");
    const answer = await ask(id, operation, input);
    const result = record(answer);
    if (result?.status === "updated" || result?.status === "acquired" || result?.status === "applied" &&
        (result.schema !== "ConnectionResultV1" || result.planId !== plan.id || result.planDigest !== plan.digest ||
         typeof result.currentGeneration !== "number" || !Number.isSafeInteger(result.currentGeneration) || result.currentGeneration <= plan.generation ||
         typeof result.currentStateDigest !== "string" || !result.currentStateDigest)) {
      throw new Error("Connect couldn’t confirm the new sign-in. Check Models before trying again.");
    }
    return answer;
  };
};

/**
 * Uses each found sign in as a model source, one after another, through the
 * same core step the one press set up runs. Answers, per source, why it was
 * not added; an empty map means all were.
 */
export const connectFoundSignIns = async (transport: ControlTransport, found: readonly FoundSignIn[]): Promise<ReadonlyMap<string, string>> => {
  const refused = new Map<string, string>();
  for (const item of found) {
    const change = await addFoundSignIn(checkSignIn((actionId, operation, input) => transport.action(envelope(actionId, operation, input)), [item]), item);
    if (change.state !== "done") refused.set(item.source, change.said ?? "Connect could not add this sign in. Try again.");
  }
  return refused;
};
