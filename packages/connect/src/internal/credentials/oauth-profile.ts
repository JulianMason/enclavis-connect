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
 * The plan sign in a model connection is. A plan sign in is a person's own sign in to one of the
 * plans Connect offers. Its profile names the plan, or, for a plan that signs in as plain OAuth,
 * its model address does. A machine sign in is not a plan.
 */
type PlanCandidate = { readonly subscriptionProfile: string; readonly endpoint: string; readonly accountLabel: string | undefined };
export const planOf = (connection: PlanCandidate): OAuthSubscriptionDefinition | undefined =>
  isOAuthAccountLabel(connection.accountLabel) && !isClientCredentialsAccountLabel(connection.accountLabel)
    ? Object.values(OAUTH_SUBSCRIPTIONS).find((plan) => plan.profile === connection.subscriptionProfile && (plan.profile !== "generic_oauth" || plan.modelEndpoint === connection.endpoint))
    : undefined;

/** OpenCode Go is a plan bought by the month and used with a key, on its Go address. */
const goAddress = /^https:\/\/opencode\.ai\/(?:zen|inference)\/go\/v1\/?$/;
export const isGoKey = (connection: PlanCandidate): boolean => !isOAuthAccountLabel(connection.accountLabel) && goAddress.test(connection.endpoint);

/** The product a plan connection was bought as, such as "ChatGPT" or "OpenCode Go"; nothing for a connection that pays per token. */
export const planProductOf = (connection: PlanCandidate): string | undefined => planOf(connection)?.product ?? (isGoKey(connection) ? "OpenCode Go" : undefined);

/**
 * Whether a model connection is a plan the person pays for by the month: a plan sign in or an
 * OpenCode Go key. Any other key pays per token. Call billing, the usage report and the Plans
 * section all ask this one rule.
 */
export const isPlan = (connection: PlanCandidate): boolean => planProductOf(connection) !== undefined;
