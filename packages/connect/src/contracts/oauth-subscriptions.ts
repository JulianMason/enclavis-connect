import type { OAuthSubscriptionProfile } from "./types.js";

/** First-party subscription routes are Connect-owned, not editable UI metadata. */
export interface OAuthSubscriptionDefinition {
  readonly profile: OAuthSubscriptionProfile;
  readonly provider: string;
  /** The plan's own product name, as the person bought it: "ChatGPT", "Claude". */
  readonly product: string;
  readonly modelEndpoint: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly publicClientId: string;
  readonly scopes: readonly string[];
  readonly authorizationParameters: Readonly<Record<string, string>>;
  /** RFC 8628: authorizationEndpoint is the device authorization address and the person signs in on the page it names. */
  readonly grant?: "device_code";
}

/** The plan sign ins a person can pick. xAI and Kimi sign in with a device code as ordinary OAuth connections, so several accounts may each have one. */
export const OAUTH_SUBSCRIPTIONS: Readonly<Record<"codex_subscription" | "claude_subscription" | "xai_grok" | "kimi_code", OAuthSubscriptionDefinition>> = Object.freeze({
  codex_subscription: Object.freeze({ profile: "codex_subscription", provider: "OpenAI Codex", product: "ChatGPT", modelEndpoint: "https://chatgpt.com/backend-api/codex", authorizationEndpoint: "https://auth.openai.com/oauth/authorize", tokenEndpoint: "https://auth.openai.com/oauth/token", publicClientId: "app_EMoamEEZ73f0CkXaXp7hrann", scopes: Object.freeze(["openid", "email", "profile", "offline_access"]), authorizationParameters: Object.freeze({ prompt: "login", id_token_add_organizations: "true", codex_cli_simplified_flow: "true" }) }),
  claude_subscription: Object.freeze({ profile: "claude_subscription", provider: "Claude", product: "Claude", modelEndpoint: "https://api.anthropic.com/v1", authorizationEndpoint: "https://claude.ai/oauth/authorize", tokenEndpoint: "https://platform.claude.com/v1/oauth/token", publicClientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e", scopes: Object.freeze(["user:profile", "user:inference", "user:sessions:claude_code", "user:mcp_servers", "user:file_upload"]), authorizationParameters: Object.freeze({ code: "true" }) }),
  xai_grok: Object.freeze({ profile: "generic_oauth", provider: "xAI", product: "Grok", modelEndpoint: "https://api.x.ai/v1", authorizationEndpoint: "https://auth.x.ai/oauth2/device/code", tokenEndpoint: "https://auth.x.ai/oauth2/token", publicClientId: "b1a00492-073a-47ea-816f-4c329264a828", scopes: Object.freeze(["openid", "profile", "email", "offline_access", "grok-cli:access", "api:access"]), authorizationParameters: Object.freeze({}), grant: "device_code" }),
  kimi_code: Object.freeze({ profile: "generic_oauth", provider: "Moonshot AI", product: "Kimi Code", modelEndpoint: "https://api.kimi.com/coding/v1", authorizationEndpoint: "https://auth.kimi.com/api/oauth/device_authorization", tokenEndpoint: "https://auth.kimi.com/api/oauth/token", publicClientId: "17e5f671-d194-4dfb-9706-5516cb48c098", scopes: Object.freeze([]), authorizationParameters: Object.freeze({}), grant: "device_code" }),
});
