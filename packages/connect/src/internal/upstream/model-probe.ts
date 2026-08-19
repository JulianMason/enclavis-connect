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
      const response = await fetch(`${endpoint}/models`, {
        method: "GET",
        // A redirect would send the owner's key to an address they never
        // approved, so one is a failure rather than something to follow.
        redirect: "error",
        headers: { accept: "application/json", ...(secret === undefined ? {} : { authorization: `Bearer ${secret}` }) },
        signal: AbortSignal.timeout(probeTimeoutMs),
      });
      if (!response.ok) return false;
      // The body is read to prove the endpoint speaks the protocol, and bounded
      // because an upstream that never stops answering must not exhaust memory.
      const reader = response.body?.getReader();
      if (reader === undefined) return false;
      let read = 0;
      let text = "";
      const decoder = new TextDecoder();
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        read += chunk.value.byteLength;
        if (read > maximumProbeBytes) { await reader.cancel(); return false; }
        text += decoder.decode(chunk.value, { stream: true });
      }
      const value: unknown = JSON.parse(text);
      return typeof value === "object" && value !== null && Array.isArray((value as { data?: unknown }).data);
    } catch {
      return false;
    }
  },
});
