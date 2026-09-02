import type { OAuthSubscriptionProfile } from "../../contracts/types.js";

export const isOAuthSubscriptionProfile = <Value>(value: Value): value is Value & OAuthSubscriptionProfile =>
  value === "codex_subscription" || value === "claude_subscription" || value === "generic_oauth";

export const normalizeOAuthSubscriptionProfile = (value: string | undefined): OAuthSubscriptionProfile | undefined =>
  value === undefined ? "generic_oauth" : isOAuthSubscriptionProfile(value) ? value : undefined;

/** First-party subscription routes are Connect-owned, not editable UI metadata. */
export interface OAuthSubscriptionDefinition {
  readonly profile: Exclude<OAuthSubscriptionProfile, "generic_oauth">;
  readonly modelEndpoint: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
}

const subscriptionDefinitions: Readonly<Record<OAuthSubscriptionDefinition["profile"], OAuthSubscriptionDefinition>> = Object.freeze({
  codex_subscription: Object.freeze({ profile: "codex_subscription", modelEndpoint: "https://chatgpt.com/backend-api/codex", authorizationEndpoint: "https://auth.openai.com/oauth/authorize", tokenEndpoint: "https://auth.openai.com/oauth/token" }),
  claude_subscription: Object.freeze({ profile: "claude_subscription", modelEndpoint: "https://api.anthropic.com/v1", authorizationEndpoint: "https://claude.ai/oauth/authorize", tokenEndpoint: "https://platform.claude.com/v1/oauth/token" }),
});

export const oauthSubscriptionDefinition = (profile: OAuthSubscriptionProfile): OAuthSubscriptionDefinition | undefined =>
  profile === "generic_oauth" ? undefined : subscriptionDefinitions[profile];
