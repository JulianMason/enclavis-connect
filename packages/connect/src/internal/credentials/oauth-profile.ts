import type { OAuthSubscriptionProfile } from "../../contracts/types.js";

export const isOAuthSubscriptionProfile = <Value>(value: Value): value is Value & OAuthSubscriptionProfile =>
  value === "codex_subscription" || value === "claude_subscription" || value === "generic_oauth";

export const normalizeOAuthSubscriptionProfile = (value: string | undefined): OAuthSubscriptionProfile | undefined =>
  value === undefined ? "generic_oauth" : isOAuthSubscriptionProfile(value) ? value : undefined;
