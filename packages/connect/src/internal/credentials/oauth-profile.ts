import type { OAuthSubscriptionProfile } from "../../contracts/types.js";
import { OAUTH_SUBSCRIPTIONS, type OAuthSubscriptionDefinition } from "../../contracts/oauth-subscriptions.js";
import { isClientCredentialsAccountLabel, isOAuthAccountLabel } from "./oauth-audience.js";

export const isOAuthSubscriptionProfile = <Value>(value: Value): value is Value & OAuthSubscriptionProfile =>
  value === "codex_subscription" || value === "claude_subscription" || value === "generic_oauth";

export const normalizeOAuthSubscriptionProfile = (value: string | undefined): OAuthSubscriptionProfile | undefined =>
  value === undefined ? "generic_oauth" : isOAuthSubscriptionProfile(value) ? value : undefined;

export const oauthSubscriptionDefinition = (profile: OAuthSubscriptionProfile): OAuthSubscriptionDefinition | undefined =>
  profile === "generic_oauth" ? undefined : OAUTH_SUBSCRIPTIONS[profile];

/**
 * Whether a model connection is a plan the person pays for by the month. A plan is a person's
 * own sign in to one of the plans Connect offers. Its profile names the plan, or, for a plan
 * that signs in as plain OAuth, its model address does. A key or a machine sign in pays per token.
 */
type PlanCandidate = { readonly subscriptionProfile: string; readonly endpoint: string; readonly accountLabel: string | undefined };
export const planOf = (connection: PlanCandidate): OAuthSubscriptionDefinition | undefined =>
  isOAuthAccountLabel(connection.accountLabel) && !isClientCredentialsAccountLabel(connection.accountLabel)
    ? Object.values(OAUTH_SUBSCRIPTIONS).find((plan) => plan.profile === connection.subscriptionProfile && (plan.profile !== "generic_oauth" || plan.modelEndpoint === connection.endpoint))
    : undefined;

export const isPlanSignIn = (connection: PlanCandidate): boolean => planOf(connection) !== undefined;
