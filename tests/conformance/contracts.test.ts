import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { emptyProductProjection, validateProductProjection, type ConnectionModelSummaryV1, type InvocationContinuationV1, type ResourceAddressV1 } from "enclavis-connect";

const root = new URL("../..", import.meta.url).pathname;

describe("C0 public contracts", () => {
  it("round-trips the canonical empty projection fixture byte-for-byte", () => {
    const fixture = readFileSync(join(root, "fixtures/contracts/empty-product-projection.v1.json"), "utf8");
    expect(`${JSON.stringify(emptyProductProjection(), null, 2)}\n`).toBe(fixture);
  });

  it("keeps resource identity authority-qualified", () => {
    const address: ResourceAddressV1 = JSON.parse(readFileSync(join(root, "fixtures/contracts/resource-address.v1.json"), "utf8"));
    expect(address.authorityId).toBe("local");
    expect(address.connectionGeneration).toBe(7);
    expect(address.operationKey).toBe("search");
  });

  it("keeps the V1 spine capable of non-empty C1 states", () => {
    const model: ConnectionModelSummaryV1 = { connectionId: "model-1", authorityId: "local", provider: "openai", label: "Model", enabled: true, generation: 1 };
    const continuation: InvocationContinuationV1 = { schema: "InvocationContinuationV1", status: "continuation", invocationId: "inv-1", continuationId: "continue-1", continuationKind: "approval", decisionDigest: "d".repeat(64), prompt: "approve" };
    expect(model.generation).toBe(1);
    expect(continuation.status).toBe("continuation");
  });

  it("does not expose an internal export path", () => {
    const packageJson = JSON.parse(readFileSync(join(root, "packages/connect/package.json"), "utf8"));
    expect(Object.keys(packageJson.exports).some((key: string) => key.includes("internal"))).toBe(false);
  });

  it("rejects malformed control projections without throwing", () => {
    expect(validateProductProjection({ schema: "ProductProjectionV1", daemon: {}, connections: { models: null }, catalogue: {}, agentAccess: {} })).toBe(false);
  });

  it("calls a machine with an agent installed empty, and one with an agent attached active", () => {
    const withAgent = (attached: boolean, mode: "empty" | "active") => ({
      ...emptyProductProjection(),
      daemon: { status: "healthy", mode, socketTransport: "unix-domain" },
      agentAccess: { schema: "AgentSnapshotV1", status: "ready", agents: [{ agentId: "codex", displayName: "Codex", installed: true, attached, generation: attached ? 1 : 0 }] },
    });
    // An agent Connect found is not an agent the owner connected.
    expect(validateProductProjection(withAgent(false, "empty"))).toBe(true);
    expect(validateProductProjection(withAgent(false, "active"))).toBe(false);
    // An agent they attached is, and a daemon that then calls itself empty is
    // telling the owner something that is not so.
    expect(validateProductProjection(withAgent(true, "active"))).toBe(true);
    expect(validateProductProjection(withAgent(true, "empty"))).toBe(false);
  });
});
