import { sendOutbound } from "./http-request.js";

/**
 * The one outbound check of a model upstream.
 *
 * Connect tells the owner their agents can use a model. That sentence is only
 * true if the endpoint answered and accepted the credential, so the claim is
 * measured before it is made rather than inferred from a successful local
 * write.
 */
export interface UpstreamProbe {
  /** True when the endpoint answered as an OpenAI-compatible model list. */
  checkModelEndpoint(endpoint: string, secret: string | undefined): Promise<boolean>;
}

const probeTimeoutMs = 8_000;
const maximumProbeBytes = 256 * 1024;

export const createHttpUpstreamProbe = (): UpstreamProbe => ({
  checkModelEndpoint: async (endpoint, secret) => {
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
      if (response.status < 200 || response.status > 299) return false;
      const value: unknown = JSON.parse(response.body);
      return typeof value === "object" && value !== null && Array.isArray((value as { data?: unknown }).data);
    } catch {
      return false;
    }
  },
});
