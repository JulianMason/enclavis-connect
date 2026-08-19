import { carriesSecret } from "../agents/egress-guard.js";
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
  listModels(endpoint: string, secret: string | undefined): Promise<readonly string[] | undefined>;
}

const probeTimeoutMs = 8_000;
const maximumProbeBytes = 256 * 1024;
const maximumModelKeyLength = 256;
const maximumModels = 512;

export const createHttpUpstreamProbe = (): UpstreamProbe => ({
  listModels: async (endpoint, secret) => {
    // A key only travels where nothing in between can read it or answer in the
    // name of the upstream. An endpoint that cannot keep a key never gets one,
    // so this reads as an endpoint that did not answer, which is what it is.
    if (secret !== undefined && !mayCarryCredential(endpoint)) return undefined;
    try {
      const response = await sendOutbound({
        url: `${endpoint}/models`,
        method: "GET",
        headers: { accept: "application/json", ...(secret === undefined ? {} : { authorization: `Bearer ${secret}` }) },
        timeoutMs: probeTimeoutMs,
        maximumBytes: maximumProbeBytes,
      });
      // A redirect is a refusal here, not something to follow: it would send the
      // owner's key to an address they never approved.
      if (response.status < 200 || response.status > 299) return undefined;
      // A list that carries the owner's key would be stored, and then shown to
      // an agent as a model name. An upstream that answers this way is not one
      // this product can read from.
      if (secret !== undefined && carriesSecret(response.body, secret)) return undefined;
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
