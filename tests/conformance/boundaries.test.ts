import { describe, expect, it } from "vitest";
import { createEmptyAgentAccess } from "../../packages/connect/src/agent-access/empty-owner.js";
import { createEmptyConnections } from "../../packages/connect/src/connections/empty-owner.js";
import { createEmptyCatalogue } from "../../packages/connect/src/catalogue/empty-owner.js";
import { C0BoundaryError } from "../../packages/connect/src/contracts/errors.js";

describe("C0 honest empty owners", () => {
  it("reject future lifecycle and invocation behavior", async () => {
    await expect(createEmptyConnections().prepare({ kind: "enable", connectionId: "x" })).rejects.toBeInstanceOf(C0BoundaryError);
    await expect(createEmptyAgentAccess().prepare({ kind: "attach", agentId: "codex" })).rejects.toBeInstanceOf(C0BoundaryError);
    await expect(createEmptyCatalogue().invoke({ schema: "InvocationRequestV1", clientRequestId: "x", address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: "x", connectionGeneration: 1, resourceKind: "tool", operationKey: "x" }, input: {} })).rejects.toBeInstanceOf(C0BoundaryError);
  });
});
