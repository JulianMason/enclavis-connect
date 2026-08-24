import { describe, expect, it } from "vitest";
import { sourceBytesDigest } from "../../scripts/c2-source-observation.mjs";

describe("C2 source provenance observation", () => {
  it("uses GraphQL introspection POST bytes instead of an empty GET response", async () => {
    const calls: Array<{ method?: string; body?: string }> = [];
    const digest = await sourceBytesDigest({ protocol: "graphql", label: "Countries GraphQL", source: "https://countries.trevorblades.com/" }, {
      fetchImplementation: async (_url, options) => {
        calls.push({ method: options?.method, body: options?.body });
        // SAFETY: the fixture supplies exactly the Response fields consumed by sourceBytesDigest.
        return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode('{"data":{"__schema":{"queryType":{"name":"Query"}}}}').buffer } as Response;
      },
    });
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.body).toContain("__schema");
  });
});
