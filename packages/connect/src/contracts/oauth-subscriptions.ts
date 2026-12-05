import type { ModelWireProfile, OAuthSubscriptionProfile } from "./types.js";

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
  /** A plan whose sign in gives no model key: the signed in token is traded here for one, at sign in and at each renewal. */
  readonly keyEndpoint?: string;
  /** The user agent the plan's own client signs in with. */
  readonly signInAgent?: string;
  /** Headers the plan's own client sends with every model call, as it sends them in public. */
  readonly headers?: Readonly<Record<string, string>>;
  /** The installed app secret the plan's own client ships in public. Google's installed app clients cannot keep one, and its token address asks for it. */
  readonly clientSecret?: string;
  /** How Connect talks to the plan when that is not the OpenAI shape. */
  readonly wireProfile?: ModelWireProfile;
  /** The Trust switch that must be on before Connect signs in to this plan or calls it, because the provider's terms do not cover that use. */
  readonly ownerSwitch?: "copilot_sign_in" | "muse_code_sign_in" | "antigravity_sign_in";
}

/** The plan sign ins a person can pick. xAI, Kimi, GitHub Copilot and Muse Code sign in with a device code, and Antigravity in the browser, as ordinary OAuth connections, so several accounts may each have one. */
export const OAUTH_SUBSCRIPTIONS: Readonly<Record<"codex_subscription" | "claude_subscription" | "xai_grok" | "kimi_code" | "github_copilot" | "muse_code" | "antigravity", OAuthSubscriptionDefinition>> = Object.freeze({
  codex_subscription: Object.freeze({ profile: "codex_subscription", provider: "OpenAI Codex", product: "ChatGPT", modelEndpoint: "https://chatgpt.com/backend-api/codex", authorizationEndpoint: "https://auth.openai.com/oauth/authorize", tokenEndpoint: "https://auth.openai.com/oauth/token", publicClientId: "app_EMoamEEZ73f0CkXaXp7hrann", scopes: Object.freeze(["openid", "email", "profile", "offline_access"]), authorizationParameters: Object.freeze({ prompt: "login", id_token_add_organizations: "true", codex_cli_simplified_flow: "true" }) }),
  claude_subscription: Object.freeze({ profile: "claude_subscription", provider: "Claude", product: "Claude", modelEndpoint: "https://api.anthropic.com/v1", authorizationEndpoint: "https://claude.ai/oauth/authorize", tokenEndpoint: "https://platform.claude.com/v1/oauth/token", publicClientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e", scopes: Object.freeze(["user:profile", "user:inference", "user:sessions:claude_code", "user:mcp_servers", "user:file_upload"]), authorizationParameters: Object.freeze({ code: "true" }) }),
  xai_grok: Object.freeze({ profile: "generic_oauth", provider: "xAI", product: "Grok", modelEndpoint: "https://api.x.ai/v1", authorizationEndpoint: "https://auth.x.ai/oauth2/device/code", tokenEndpoint: "https://auth.x.ai/oauth2/token", publicClientId: "b1a00492-073a-47ea-816f-4c329264a828", scopes: Object.freeze(["openid", "profile", "email", "offline_access", "grok-cli:access", "api:access"]), authorizationParameters: Object.freeze({}), grant: "device_code" }),
  kimi_code: Object.freeze({ profile: "generic_oauth", provider: "Moonshot AI", product: "Kimi Code", modelEndpoint: "https://api.kimi.com/coding/v1", authorizationEndpoint: "https://auth.kimi.com/api/oauth/device_authorization", tokenEndpoint: "https://auth.kimi.com/api/oauth/token", publicClientId: "17e5f671-d194-4dfb-9706-5516cb48c098", scopes: Object.freeze([]), authorizationParameters: Object.freeze({}), grant: "device_code" }),
  // Business and enterprise accounts answer at the address their key exchange names; see copilotModelHosts.
  github_copilot: Object.freeze({ profile: "generic_oauth", provider: "GitHub Copilot", product: "GitHub Copilot", modelEndpoint: "https://api.githubcopilot.com", authorizationEndpoint: "https://github.com/login/device/code", tokenEndpoint: "https://github.com/login/oauth/access_token", publicClientId: "Iv1.b507a08c87ecfe98", scopes: Object.freeze(["read:user"]), authorizationParameters: Object.freeze({}), grant: "device_code", ownerSwitch: "copilot_sign_in", keyEndpoint: "https://api.github.com/copilot_internal/v2/token", signInAgent: "copilot/1.0.117 (darwin v24.22.3) term/unknown", headers: Object.freeze({ "user-agent": "copilot/1.0.117 (darwin v24.22.3) term/unknown client/github/cli", "editor-version": "copilot-cli/1.0.117", "copilot-integration-id": "copilot-developer-cli", "copilot-harness-id": "copilot-sdk", "x-github-api-version": "2026-08-01", "openai-intent": "conversation-agent" }) }),
  muse_code: Object.freeze({ profile: "generic_oauth", provider: "Meta", product: "Muse Code", modelEndpoint: "https://api.meta.ai/v1", authorizationEndpoint: "https://auth.meta.com/oidc/device/authorization/", tokenEndpoint: "https://auth.meta.com/oidc/device/token/", publicClientId: "1031625952748946", scopes: Object.freeze([]), authorizationParameters: Object.freeze({}), grant: "device_code", ownerSwitch: "muse_code_sign_in", keyEndpoint: "https://api.meta.ai/muse-code/key", signInAgent: "muse-code/1.0.2", headers: Object.freeze({ "user-agent": "muse-build/1.4.14 (non-interactive; macos-aarch64; build dec7d7497fecdad135ec5835a8161dbc92e55b58)" }) }),
  // Google's Antigravity plan, signed in the way its own client does (Hub 2.37). The consumer plan answers at the daily Cloud Code address only.
  antigravity: Object.freeze({ profile: "generic_oauth", provider: "Google", product: "Antigravity", modelEndpoint: "https://daily-cloudcode-pa.googleapis.com", authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth", tokenEndpoint: "https://oauth2.googleapis.com/token", publicClientId: "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com", clientSecret: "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", scopes: Object.freeze(["https://www.googleapis.com/auth/cloud-platform", "https://www.googleapis.com/auth/userinfo.email", "https://www.googleapis.com/auth/userinfo.profile", "https://www.googleapis.com/auth/aicode", "https://www.googleapis.com/auth/cclog", "https://www.googleapis.com/auth/experimentsandconfigs"]), authorizationParameters: Object.freeze({ access_type: "offline", prompt: "consent" }), wireProfile: "gemini_api", ownerSwitch: "antigravity_sign_in", headers: Object.freeze({ "user-agent": "antigravity/hub/2.37.0 (aidev_client; os_type=darwin; arch=arm64; cl=1033035865)" }) }),
});

/** The plan that signs in at this token address with this client, if one does. */
export const planSigningIn = (tokenEndpoint: string, clientId: string): OAuthSubscriptionDefinition | undefined =>
  Object.values(OAUTH_SUBSCRIPTIONS).find((plan) => plan.tokenEndpoint === tokenEndpoint && plan.publicClientId === clientId);

/**
 * The Copilot model hosts GitHub names per plan (docs.github.com, Copilot allowlist reference, read 2026-12-05)
 * and the only ones CLIProxyAPI sends a Copilot key to (internal/auth/copilot, TrustedAPI).
 */
export const copilotModelHosts: readonly string[] = Object.freeze(["api.githubcopilot.com", "api.individual.githubcopilot.com", "api.business.githubcopilot.com", "api.enterprise.githubcopilot.com"]);

/** Where a connection's model calls go: a Copilot sign in's own host, kept as its grant's account, or the connection's address. */
export const modelAddressOf = (endpoint: string, accountId: string | undefined): string =>
  endpoint === OAUTH_SUBSCRIPTIONS.github_copilot.modelEndpoint && accountId !== undefined && copilotModelHosts.includes(accountId) ? `https://${accountId}` : endpoint;
