import { randomUUID } from "node:crypto";
import { carriesSecret } from "../agents/egress-guard.js";
import type { ModelWireProfile, OAuthSubscriptionProfile } from "../../contracts/types.js";
import { mayCarryCredential, sendOutbound } from "./http-request.js";

/**
 * The one outbound reader of a model upstream.
 *
 * Connect tells the owner their agents can use a model. That sentence is only
 * true if the endpoint answered and accepted the credential, so the claim is
 * measured before it is made rather than inferred from a successful local
 * write. The same call returns what the upstream serves, because a list that
 * proves the connection is also the catalogue the owner then sees.
 */
export interface UpstreamProbe {
  /** The models the endpoint serves, or nothing when it did not answer as one. */
  listModels(endpoint: string, secret: string | undefined, identity?: ModelProbeIdentity): Promise<readonly string[] | undefined>;
}

export interface ModelProbeIdentity {
  readonly credentialKind: "api_key" | "none";
  readonly accountId?: string;
  readonly subscriptionProfile?: OAuthSubscriptionProfile;
  readonly wireProfile?: ModelWireProfile;
}

const probeTimeoutMs = 8_000;
const maximumProbeBytes = 256 * 1024;
const maximumModelKeyLength = 256;
const maximumModels = 512;
const maximumCodexProbeBytes = 512 * 1024;
const codexClientVersion = "0.146.0";
export const codexUserAgent = "codex-tui/0.146.0 (Mac OS 26.5.0; arm64) iTerm.app/3.6.10 (codex-tui; 0.146.0)";
export const claudeOAuthIdentity = { "anthropic-dangerous-direct-browser-access": "true", "x-app": "cli", "x-stainless-retry-count": "0", "x-stainless-runtime": "node", "x-stainless-lang": "js", "x-stainless-package-version": "0.94.0", "x-stainless-runtime-version": "v26.3.0", "x-stainless-os": "MacOS", "x-stainless-arch": "arm64", "x-stainless-timeout": "600", "user-agent": "claude-cli/2.1.220 (external, cli)" } as const;
const subscriptionKind = (identity: ModelProbeIdentity | undefined): "codex" | "claude" | undefined => identity?.credentialKind !== "api_key" ? undefined : identity.subscriptionProfile === "codex_subscription" ? "codex" : identity.subscriptionProfile === "claude_subscription" ? "claude" : undefined;
const parseCodexModelKeys = (body: string): readonly string[] | undefined => {
  try {
    const value: unknown = JSON.parse(body);
    if (typeof value !== "object" || value === null || !Array.isArray((value as { models?: unknown }).models) || (value as { models: unknown[] }).models.length > maximumModels) return undefined;
    const models: string[] = [];
    for (const entry of (value as { models: unknown[] }).models) {
      if (typeof entry !== "object" || entry === null || typeof (entry as { slug?: unknown }).slug !== "string" || (entry as { slug: string }).slug.length === 0 || (entry as { slug: string }).slug.length > maximumModelKeyLength) return undefined;
      models.push((entry as { slug: string }).slug);
    }
    return models;
  } catch { return undefined; }
};

export const createHttpUpstreamProbe = (): UpstreamProbe => ({
  listModels: async (endpoint, secret, identity) => {
    // A key only travels where nothing in between can read it or answer in the
    // name of the upstream. An endpoint that cannot keep a key never gets one,
    // so this reads as an endpoint that did not answer, which is what it is.
    if (secret !== undefined && !mayCarryCredential(endpoint)) return undefined;
    try {
      const subscription = subscriptionKind(identity);
      const anthropicApi = identity?.wireProfile === "anthropic_api";
      const headers = new Map<string, string>([["accept", "application/json"]]);
      if (secret !== undefined) {
        if (anthropicApi) { headers.set("x-api-key", secret); headers.set("anthropic-version", "2023-06-01"); }
        else if (subscription === "claude") { headers.set("authorization", `Bearer ${secret}`); headers.set("anthropic-version", "2023-06-01"); headers.set("anthropic-beta", "oauth-2025-04-20,extended-cache-ttl-2025-04-11"); for (const [name, value] of Object.entries(claudeOAuthIdentity)) headers.set(name, value); headers.set("x-claude-code-session-id", randomUUID()); headers.set("x-client-request-id", randomUUID()); }
        else headers.set("authorization", `Bearer ${secret}`);
        if (subscription === "codex") { headers.set("originator", "codex-tui"); headers.set("user-agent", codexUserAgent); if (identity?.accountId !== undefined) headers.set("chatgpt-account-id", identity.accountId); }
      }
      const response = await sendOutbound({
        url: subscription === "codex" ? `${endpoint}/models?client_version=${codexClientVersion}` : `${endpoint}/models`,
        method: "GET",
        headers: Object.fromEntries(headers),
        timeoutMs: probeTimeoutMs,
        maximumBytes: subscription === "codex" ? maximumCodexProbeBytes : maximumProbeBytes,
      });
      // A redirect is a refusal here, not something to follow: it would send the
      // owner's key to an address they never approved.
      if (response.status < 200 || response.status > 299) return undefined;
      // A list that carries the owner's key would be stored, and then shown to
      // an agent as a model name. An upstream that answers this way is not one
      // this product can read from.
      if (secret !== undefined && carriesSecret(response.body, secret)) return undefined;
      if (subscription === "codex") return parseCodexModelKeys(response.body);
      const value: unknown = JSON.parse(response.body);
      if (typeof value !== "object" || value === null) return undefined;
      const listed = (value as { data?: unknown }).data;
      if (!Array.isArray(listed) || listed.length > maximumModels) return undefined;
      const models: string[] = [];
      for (const entry of listed) {
        const id: unknown = typeof entry === "object" && entry !== null ? (entry as { id?: unknown }).id : undefined;
        // A model this product cannot name is not silently dropped: half a list
        // would read as the whole one.
        if (typeof id !== "string" || id.length === 0 || id.length > maximumModelKeyLength) return undefined;
        models.push(id);
      }
      return models;
    } catch {
      return undefined;
    }
  },
});
