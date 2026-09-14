import { randomUUID } from "node:crypto";
import { carriesSecret } from "../agents/egress-guard.js";
import { isWireArray, isWireObject, isWireText, parseWireObject } from "../agents/wire-value.js";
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
const vertexProjectPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const vertexLocationPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const vertexGeminiModelPattern = /^gemini-[A-Za-z0-9._-]{1,240}$/;
const geminiModelPattern = /^gemini-[A-Za-z0-9._-]{1,240}$/;

interface VertexModelGardenDiscovery { readonly url: string; readonly project: string }

/** Vertex uses Model Garden, rather than `GET /models`, for its authenticated catalogue. */
export const vertexModelGardenDiscovery = (endpoint: string): VertexModelGardenDiscovery | undefined => {
  try {
    const parsed = new URL(endpoint);
    if (parsed.protocol !== "https:" || parsed.search || parsed.hash) return undefined;
    const match = /^\/(v1|v1beta1)\/projects\/([^/]+)\/locations\/([^/]+)\/endpoints\/openapi\/?$/.exec(parsed.pathname);
    if (match === null) return undefined;
    const [, version, project, location] = match;
    if (!vertexProjectPattern.test(project) || !vertexLocationPattern.test(location) || parsed.hostname !== `${location}-aiplatform.googleapis.com`) return undefined;
    return { url: `https://${location}-aiplatform.googleapis.com/${version}/publishers/google/models?listAllVersions=true&pageSize=${maximumModels}`, project };
  } catch { return undefined; }
};

/** Reads only Gemini identities that the Vertex OpenAI endpoint can name. */
export const parseVertexModelKeys = (body: string): readonly string[] | undefined => {
  try {
    const value = parseWireObject(JSON.parse(body));
    if (value === undefined || !isWireArray(value.publisherModels) || value.publisherModels.length > maximumModels) return undefined;
    const models: string[] = [];
    for (const entry of value.publisherModels) {
      if (!isWireObject(entry) || !isWireText(entry.name) || !entry.name.startsWith("publishers/google/models/")) continue;
      const model = entry.name.slice("publishers/google/models/".length);
      if (vertexGeminiModelPattern.test(model)) models.push(`google/${model}`);
    }
    return models;
  } catch { return undefined; }
};

/** Gemini's native API names models as `models/gemini-*`, not OpenAI `data` rows. */
export const parseGeminiModelKeys = (body: string): readonly string[] | undefined => {
  try {
    const value = parseWireObject(JSON.parse(body));
    if (value === undefined || !isWireArray(value.models) || value.models.length > maximumModels) return undefined;
    const models: string[] = [];
    for (const entry of value.models) {
      if (!isWireObject(entry) || !isWireText(entry.name) || !entry.name.startsWith("models/")) return undefined;
      const model = entry.name.slice("models/".length);
      if (!geminiModelPattern.test(model)) return undefined;
      models.push(model);
    }
    return models;
  } catch { return undefined; }
};

const parseCodexModelKeys = (body: string): readonly string[] | undefined => {
  try {
    const value = parseWireObject(JSON.parse(body));
    if (value === undefined || !isWireArray(value.models) || value.models.length > maximumModels) return undefined;
    const models: string[] = [];
    for (const entry of value.models) {
      if (!isWireObject(entry) || !isWireText(entry.slug) || entry.slug.length === 0 || entry.slug.length > maximumModelKeyLength) return undefined;
      models.push(entry.slug);
    }
    return models;
  } catch { return undefined; }
};

export const createHttpUpstreamProbe = (): UpstreamProbe => ({
  listModels: async (endpoint, secret, identity) => {
    try {
      const subscription = subscriptionKind(identity);
      const anthropicApi = identity?.wireProfile === "anthropic_api";
      const geminiApi = identity?.wireProfile === "gemini_api";
      const vertex = subscription === undefined && !geminiApi ? vertexModelGardenDiscovery(endpoint) : undefined;
      const probeUrl = vertex?.url ?? (subscription === "codex" ? `${endpoint}/models?client_version=${codexClientVersion}` : `${endpoint}/models`);
      // A key only travels where nothing in between can read it or answer in the
      // name of the upstream. Vertex has a documented catalogue route, so check
      // that exact derived destination rather than trusting the chat endpoint.
      if (secret !== undefined && !mayCarryCredential(probeUrl)) return undefined;
      const headers = new Map<string, string>([["accept", "application/json"]]);
      if (secret !== undefined) {
        if (geminiApi) { headers.set("x-goog-api-key", secret); headers.set("x-goog-api-client", "enclavis-connect/0.1"); }
        else if (anthropicApi) { headers.set("x-api-key", secret); headers.set("anthropic-version", "2023-06-01"); }
        else if (subscription === "claude") { headers.set("authorization", `Bearer ${secret}`); headers.set("anthropic-version", "2023-06-01"); headers.set("anthropic-beta", "oauth-2025-04-20,extended-cache-ttl-2025-04-11"); for (const [name, value] of Object.entries(claudeOAuthIdentity)) headers.set(name, value); headers.set("x-claude-code-session-id", randomUUID()); headers.set("x-client-request-id", randomUUID()); }
        else headers.set("authorization", `Bearer ${secret}`);
        if (subscription === "codex") { headers.set("originator", "codex-tui"); headers.set("user-agent", codexUserAgent); if (identity?.accountId !== undefined) headers.set("chatgpt-account-id", identity.accountId); }
      }
      if (vertex !== undefined) headers.set("x-goog-user-project", vertex.project);
      const response = await sendOutbound({
        url: probeUrl,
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
      if (vertex !== undefined) return parseVertexModelKeys(response.body);
      if (geminiApi) return parseGeminiModelKeys(response.body);
      const value = parseWireObject(JSON.parse(response.body));
      if (value === undefined || !isWireArray(value.data) || value.data.length > maximumModels) return undefined;
      const models: string[] = [];
      for (const entry of value.data) {
        // A model this product cannot name is not silently dropped: half a list
        // would read as the whole one.
        if (!isWireObject(entry) || !isWireText(entry.id) || entry.id.length === 0 || entry.id.length > maximumModelKeyLength) return undefined;
        models.push(entry.id);
      }
      return models;
    } catch {
      return undefined;
    }
  },
});
