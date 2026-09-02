import type { OAuthSubscriptionProfile } from "../../contracts/types.js";

export const isOAuthSubscriptionProfile = <Value>(value: Value): value is Value & OAuthSubscriptionProfile =>
  value === "codex_subscription" || value === "claude_subscription" || value === "generic_oauth";

export const normalizeOAuthSubscriptionProfile = (value: string | undefined): OAuthSubscriptionProfile | undefined =>
  value === undefined ? "generic_oauth" : isOAuthSubscriptionProfile(value) ? value : undefined;

/** First-party subscription routes are Connect-owned, not editable UI metadata. */
export interface OAuthSubscriptionDefinition {
  readonly profile: Exclude<OAuthSubscriptionProfile, "generic_oauth">;
  readonly provider: string;
  readonly modelEndpoint: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly publicClientId: string;
  readonly scopes: readonly string[];
  readonly authorizationParameters: Readonly<Record<string, string>>;
}

const subscriptionDefinitions: Readonly<Record<OAuthSubscriptionDefinition["profile"], OAuthSubscriptionDefinition>> = Object.freeze({
  codex_subscription: Object.freeze({ profile: "codex_subscription", provider: "OpenAI Codex", modelEndpoint: "https://chatgpt.com/backend-api/codex", authorizationEndpoint: "https://auth.openai.com/oauth/authorize", tokenEndpoint: "https://auth.openai.com/oauth/token", publicClientId: "app_EMoamEEZ73f0CkXaXp7hrann", scopes: Object.freeze(["openid", "email", "profile", "offline_access"]), authorizationParameters: Object.freeze({ prompt: "login", id_token_add_organizations: "true", codex_cli_simplified_flow: "true" }) }),
  claude_subscription: Object.freeze({ profile: "claude_subscription", provider: "Claude", modelEndpoint: "https://api.anthropic.com/v1", authorizationEndpoint: "https://claude.ai/oauth/authorize", tokenEndpoint: "https://platform.claude.com/v1/oauth/token", publicClientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e", scopes: Object.freeze(["user:profile", "user:inference", "user:sessions:claude_code", "user:mcp_servers", "user:file_upload"]), authorizationParameters: Object.freeze({ code: "true" }) }),
});

export const oauthSubscriptionDefinition = (profile: OAuthSubscriptionProfile): OAuthSubscriptionDefinition | undefined =>
  profile === "generic_oauth" ? undefined : subscriptionDefinitions[profile];
