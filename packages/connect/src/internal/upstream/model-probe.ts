import { randomUUID } from "node:crypto";
import { carriesSecret } from "../agents/egress-guard.js";
import { isWireArray, isWireObject, isWireText, parseWireObject } from "../agents/wire-value.js";
import type { ModelWireProfile, OAuthSubscriptionProfile } from "../../contracts/types.js";
import { modelAddressOf, OAUTH_SUBSCRIPTIONS } from "../../contracts/oauth-subscriptions.js";
import { antigravityModels } from "./antigravity.js";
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
  /** The models the endpoint serves, a refusal of the credential, or nothing when it did not answer as one. */
  listModels(endpoint: string, secret: string | undefined, identity?: ModelProbeIdentity): Promise<readonly string[] | "credential_rejected" | undefined>;
}

export interface ModelProbeIdentity {
  readonly credentialKind: "api_key" | "none";
  readonly accountId?: string;
  readonly subscriptionProfile?: OAuthSubscriptionProfile;
  readonly wireProfile?: ModelWireProfile;
  /** The connection's own proxy, or "direct". Unset follows the owner's proxy. */
  readonly proxy?: string;
}

const probeTimeoutMs = 8_000;
// OpenRouter's public list alone is about 850 KB for under 500 models.
const maximumProbeBytes = 2 * 1024 * 1024;
const maximumModelKeyLength = 256;
const maximumModels = 512;
// The ChatGPT plan list answers by client version and leaves out every model
// newer than the version asked with, exactly as it does for the official Codex
// client (openai/codex models-manager: GET {base}/models?client_version=<own
// version>). So the version is read from where that client is published, at
// most hourly, and the last one read stays in use when the registry is away.
const codexReleaseUrl = "https://registry.npmjs.org/@openai/codex/latest";
const codexReleaseRecheckMs = 60 * 60 * 1000;
let codexClientVersion = "0.146.0";
let codexReleaseReadAt = Number.NEGATIVE_INFINITY;
const refreshCodexClientVersion = async (releaseUrl: string): Promise<string> => {
  if (Date.now() - codexReleaseReadAt < codexReleaseRecheckMs) return codexClientVersion;
  try {
    const response = await sendOutbound({ url: releaseUrl, method: "GET", headers: { accept: "application/json" }, timeoutMs: 3_000, maximumBytes: 64 * 1024 });
    const version = response.status === 200 ? parseWireObject(JSON.parse(response.body))?.version : undefined;
    if (isWireText(version) && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version)) { codexClientVersion = version; codexReleaseReadAt = Date.now(); }
  } catch { /* the last version read stays in use */ }
  return codexClientVersion;
};
export const codexUserAgent = (): string => `codex-tui/${codexClientVersion} (Mac OS 26.5.0; arm64) iTerm.app/3.6.10 (codex-tui; ${codexClientVersion})`;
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

/** Claude on Google Cloud's Agent Platform (Vertex AI): an Anthropic connection whose address ends at the Anthropic publisher. */
export const vertexClaudeAddress = /^https:\/\/((?:[a-z0-9]+(?:-[a-z0-9]+)*-)?aiplatform\.googleapis\.com|aiplatform\.(?:us|eu)\.rep\.googleapis\.com)\/(?:v1|v1beta1)\/projects\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/locations\/[a-z0-9]+(?:-[a-z0-9]+)*\/publishers\/anthropic$/;

/** Reads only Gemini identities that the Vertex OpenAI endpoint can name, or, for the Anthropic publisher, Claude's. */
export const parseVertexModelKeys = (body: string, publisher: "google" | "anthropic" = "google"): readonly string[] | undefined => {
  try {
    const value = parseWireObject(JSON.parse(body));
    if (value === undefined || !isWireArray(value.publisherModels) || value.publisherModels.length > maximumModels) return undefined;
    const models: string[] = [];
    for (const entry of value.publisherModels) {
      if (!isWireObject(entry) || !isWireText(entry.name) || !entry.name.startsWith(`publishers/${publisher}/models/`)) continue;
      const model = entry.name.slice(`publishers/${publisher}/models/`.length);
      if (publisher === "anthropic") { if (/^claude-[A-Za-z0-9._@-]{1,240}$/.test(model) && !models.includes(model)) models.push(model); }
      else if (vertexGeminiModelPattern.test(model)) models.push(`google/${model}`);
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
      // The official client offers only `list` models; `hide` ones are internal.
      if (entry.visibility === undefined || entry.visibility === "list") models.push(entry.slug);
    }
    return models;
  } catch { return undefined; }
};

export const createHttpUpstreamProbe = (codexRelease = codexReleaseUrl): UpstreamProbe => ({
  listModels: async (endpoint, secret, identity) => {
    try {
      const subscription = subscriptionKind(identity);
      const anthropicApi = identity?.wireProfile === "anthropic_api";
      const geminiApi = identity?.wireProfile === "gemini_api";
      // Antigravity lists the plan's models for the Cloud Code project its sign in was given.
      const antigravity = geminiApi && endpoint === OAUTH_SUBSCRIPTIONS.antigravity.modelEndpoint;
      if (antigravity && identity?.accountId === undefined) return undefined;
      const vertex = subscription === undefined && !geminiApi ? vertexModelGardenDiscovery(endpoint) : undefined;
      // A Vertex API key speaks Gemini at the global address; its catalogue is the Model Garden list.
      const vertexKey = geminiApi && /^https:\/\/aiplatform\.googleapis\.com\/(v1|v1beta1)\/publishers\/google$/.test(endpoint);
      // Claude on Vertex has no Models API; its catalogue is the Anthropic publisher's Model Garden list, which is v1beta1 only.
      const vertexClaude = anthropicApi ? vertexClaudeAddress.exec(endpoint) ?? undefined : undefined;
      // Anthropic pages its list at 20 by default; one page of up to 1000 is the whole list.
      const probeUrl = antigravity ? `${endpoint}/v1internal:fetchAvailableModels` : vertexClaude !== undefined ? `https://${vertexClaude[1]}/v1beta1/publishers/anthropic/models?pageSize=${maximumModels}` : vertex?.url ?? (vertexKey ? `${endpoint}/models?listAllVersions=true&pageSize=${maximumModels}` : subscription === "codex" ? `${endpoint}/models?client_version=${await refreshCodexClientVersion(codexRelease)}` : new URL(endpoint).hostname === "api.anthropic.com" ? `${endpoint}/models?limit=1000` : `${modelAddressOf(endpoint, identity?.accountId)}/models`);
      // A key only travels where nothing in between can read it or answer in the
      // name of the upstream. Vertex has a documented catalogue route, so check
      // that exact derived destination rather than trusting the chat endpoint.
      if (secret !== undefined && !mayCarryCredential(probeUrl)) return undefined;
      const headers = new Map<string, string>([["accept", "application/json"]]);
      if (secret !== undefined) {
        if (geminiApi && !antigravity) { headers.set("x-goog-api-key", secret); headers.set("x-goog-api-client", "enclavis-connect/0.1"); }
        else if (anthropicApi && vertexClaude === undefined) { headers.set("x-api-key", secret); headers.set("anthropic-version", "2023-06-01"); }
        else if (subscription === "claude") { headers.set("authorization", `Bearer ${secret}`); headers.set("anthropic-version", "2023-06-01"); headers.set("anthropic-beta", "oauth-2025-04-20"); for (const [name, value] of Object.entries(claudeOAuthIdentity)) headers.set(name, value); headers.set("x-claude-code-session-id", randomUUID()); headers.set("x-client-request-id", randomUUID()); }
        else headers.set("authorization", `Bearer ${secret}`);
        for (const [name, value] of Object.entries(Object.values(OAUTH_SUBSCRIPTIONS).find((plan) => plan.modelEndpoint === endpoint)?.headers ?? {})) headers.set(name, value);
        if (subscription === "codex") { headers.set("originator", "codex-tui"); headers.set("user-agent", codexUserAgent()); if (identity?.accountId !== undefined) headers.set("chatgpt-account-id", identity.accountId); }
      }
      if (vertex !== undefined || vertexClaude !== undefined) headers.set("x-goog-user-project", vertex?.project ?? vertexClaude![2]!);
      const response = await sendOutbound({
        url: probeUrl,
        method: antigravity ? "POST" : "GET",
        headers: antigravity ? { ...Object.fromEntries(headers), "content-type": "application/json" } : Object.fromEntries(headers),
        ...(antigravity ? { body: JSON.stringify({ project: identity?.accountId }) } : {}),
        timeoutMs: probeTimeoutMs,
        maximumBytes: maximumProbeBytes,
        ...(identity?.proxy === undefined ? {} : { proxy: identity.proxy }),
      });
      // A redirect is a refusal here, not something to follow: it would send the
      // owner's key to an address they never approved.
      // A bodiless list read that is refused while it carries a credential was
      // refused for that credential: Gemini and xAI answer 400, the rest 401 or 403.
      if (secret !== undefined && [400, 401, 403].includes(response.status)) return "credential_rejected";
      if (response.status < 200 || response.status > 299) return undefined;
      // A list that carries the owner's key would be stored, and then shown to
      // an agent as a model name. An upstream that answers this way is not one
      // this product can read from.
      if (secret !== undefined && carriesSecret(response.body, secret)) return undefined;
      if (antigravity) return antigravityModels(response.body);
      if (subscription === "codex") return parseCodexModelKeys(response.body);
      if (vertex !== undefined) return parseVertexModelKeys(response.body);
      if (vertexClaude !== undefined) return parseVertexModelKeys(response.body, "anthropic");
      if (vertexKey) return parseVertexModelKeys(response.body)?.map((model) => model.slice("google/".length));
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
