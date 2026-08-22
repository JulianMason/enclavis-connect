import { describe, expect, it } from "vitest";
import { handleInvocationResume } from "../../packages/connect/src/internal/control/invocation-commands.js";
import { validateApprovalResume } from "../../packages/connect/src/contracts/validation.js";
import type { Catalogue } from "../../packages/connect/src/catalogue/index.js";

describe("the owner invocation approval boundary", () => {
  it("constructs the content-bound approval completion and rejects invented shapes", async () => {
    const invocationId = "a".repeat(64);
    const continuationId = "b".repeat(64);
    let received: unknown;
    const catalogue = { resume: async (request: unknown) => { received = request; return { schema: "InvocationResultV1" as const, status: "failed" as const, invocationId, reason: "permission_denied" as const, message: "the owner denied this invocation" }; } } as Catalogue;
    expect(await handleInvocationResume(catalogue, JSON.stringify({ invocationId, continuationId, decision: "deny" }))).toMatchObject({ status: 200 });
    const request = received as { readonly invocationId: string; readonly continuationId: string; readonly completion: unknown };
    expect(request).toMatchObject({ schema: "ResumeRequestV1", invocationId, continuationId });
    expect(validateApprovalResume(request.completion, invocationId, continuationId)).toBe(true);
    expect(await handleInvocationResume(catalogue, JSON.stringify({ invocationId, continuationId, decision: "later" }))).toMatchObject({ status: 400 });
    expect(await handleInvocationResume(catalogue, "not json")).toMatchObject({ status: 400 });
  });
});
