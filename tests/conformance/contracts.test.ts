import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { emptyProductProjection, validateProductProjection, type ConnectionModelSummaryV1, type InvocationContinuationV1, type ResourceAddressV1 } from "enclavis-connect";

const root = fileURLToPath(new URL("../..", import.meta.url));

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
    expect(validateProductProjection({ ...emptyProductProjection(), channels: { schema: "ChannelDeliverySnapshotV1", status: "empty", deliveries: [{ deliveryId: "unexpected" }] } })).toBe(false);
  });

  it("lets ChannelDelivery state decide whether the product is empty, and leaves a degraded channel to say so itself", () => {
    const readyChannel = { deliveryId: "delivery-1", provider: "telegram", connectionId: "connection-1", connectionGeneration: 1, accountId: "account-1", conversationId: "conversation-1", senderId: "sender-1", agentId: "pi", attachmentGeneration: 1, toolkitId: "default", status: "ready", routing: { senderConversationPairing: "supported", allFanout: { status: "supported", limit: 10 }, quietHours: { status: "disabled" }, rateLimit: "20_per_minute" } } as const;
    expect(validateProductProjection({ ...emptyProductProjection(), daemon: { ...emptyProductProjection().daemon, status: "healthy", mode: "active", socketTransport: "unix-domain" }, channels: { schema: "ChannelDeliverySnapshotV1", status: "ready", deliveries: [readyChannel] } })).toBe(true);
    expect(validateProductProjection({ ...emptyProductProjection(), daemon: { ...emptyProductProjection().daemon, status: "healthy", mode: "empty", socketTransport: "unix-domain" }, channels: { schema: "ChannelDeliverySnapshotV1", status: "ready", deliveries: [readyChannel] } })).toBe(false);
    expect(validateProductProjection({ ...emptyProductProjection(), daemon: { ...emptyProductProjection().daemon, status: "healthy", mode: "active", socketTransport: "unix-domain" }, channels: { schema: "ChannelDeliverySnapshotV1", status: "degraded", deliveries: [{ ...readyChannel, status: "degraded" }] } })).toBe(true);
  });

  it("calls a machine with an agent installed empty, and one with an agent attached active", () => {
    const withAgent = (attached: boolean, mode: "empty" | "active") => ({
      ...emptyProductProjection(),
      daemon: { ...emptyProductProjection().daemon, status: "healthy", mode, socketTransport: "unix-domain" },
      agentAccess: { schema: "AgentSnapshotV1", status: "ready", agents: [{ agentId: "codex", displayName: "Codex", installed: true, attached, generation: attached ? 1 : 0 }] },
    });
    // An agent Connect found is not an agent the owner connected.
    expect(validateProductProjection(withAgent(false, "empty"))).toBe(true);
    expect(validateProductProjection(withAgent(false, "active"))).toBe(false);
    // An agent they attached is, and a daemon that then calls itself empty is
    // telling the owner something that is not so.
    expect(validateProductProjection(withAgent(true, "active"))).toBe(true);
    expect(validateProductProjection(withAgent(true, "empty"))).toBe(false);

    const attached = withAgent(true, "active");
    expect(validateProductProjection(attached)).toBe(true);
    expect(validateProductProjection({
      ...attached,
      agentAccess: { ...attached.agentAccess, agents: [{ ...attached.agentAccess.agents[0], toolkitId: "engineering" }] },
    })).toBe(true);
    expect(validateProductProjection({
      ...attached,
      agentAccess: { ...attached.agentAccess, agents: [{ ...attached.agentAccess.agents[0], toolkitId: "" }] },
    })).toBe(false);
    expect(validateProductProjection({
      ...attached,
      agentAccess: { ...attached.agentAccess, agents: [{ ...attached.agentAccess.agents[0], toolkitId: 42 }] },
    })).toBe(false);
  });
});
