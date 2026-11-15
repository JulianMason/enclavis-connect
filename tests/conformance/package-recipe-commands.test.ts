import { describe, expect, it, vi } from "vitest";
import { handlePackageRecipePrepare, parsePackageRecipeReference } from "../../packages/connect/src/internal/control/package-recipe-commands.js";
import type { Connections } from "../../packages/connect/src/connections/index.js";
import type { Packages } from "../../packages/connect/src/packages/index.js";

const recipe = { kind: "connection_recipe" as const, contributionId: "connection-recipe-docs", label: "Docs", protocol: "mcp" as const, source: "https://mcp.example.test/mcp" };
const plan = { schema: "ConnectionPlanV1" as const, planId: "connection-plan", status: "rejected" as const, reason: "invalid_command" as const };

describe("installed Package recipe Connection bridge", () => {
  it("accepts only the Package identity and resolves source truth before Connections", async () => {
    const prepare = vi.fn(async () => plan);
    const packages: Packages = { snapshot: async () => ({ schema: "PackageSnapshotV1", packages: [] }), prepare: async () => ({ schema: "PackagePlanV1", planId: "p", status: "rejected", reason: "invalid_command" }), apply: async () => ({ schema: "PackageResultV1", status: "rejected", planId: "p", reason: "owner_denied" }), resolveRecipe: (reference) => reference.packageId === "claude.example" && reference.revision === 1 && reference.contributionId === recipe.contributionId ? recipe : undefined };
    const connections = { prepare, snapshot: async () => ({ schema: "ConnectionSnapshotV1", authorityId: "local" as const, status: "empty" as const, models: [], toolSources: [], generation: 0 }), apply: async () => ({ schema: "ConnectionResultV1", status: "rejected" as const, planId: "p", reason: "owner_denied" as const }) } satisfies Connections;
    const result = await handlePackageRecipePrepare(packages, connections, JSON.stringify({ packageId: "claude.example", revision: 1, contributionId: recipe.contributionId, credential: { kind: "api_key", value: "secret" } }), "local-control");
    expect(result.status).toBe(200);
    expect(prepare).toHaveBeenCalledWith({ kind: "add_tool_source", protocol: "mcp", source: recipe.source, label: recipe.label, credential: { kind: "api_key", value: "secret" } }, "local-control");
  });

  it("rejects stale references and source/protocol substitution before Connections", async () => {
    const prepare = vi.fn(async () => plan);
    const packages: Packages = { snapshot: async () => ({ schema: "PackageSnapshotV1", packages: [] }), prepare: async () => ({ schema: "PackagePlanV1", planId: "p", status: "rejected", reason: "invalid_command" }), apply: async () => ({ schema: "PackageResultV1", status: "rejected", planId: "p", reason: "owner_denied" }), resolveRecipe: () => undefined };
    const connections = { prepare, snapshot: async () => ({ schema: "ConnectionSnapshotV1", authorityId: "local" as const, status: "empty" as const, models: [], toolSources: [], generation: 0 }), apply: async () => ({ schema: "ConnectionResultV1", status: "rejected" as const, planId: "p", reason: "owner_denied" as const }) } satisfies Connections;
    await expect(handlePackageRecipePrepare(packages, connections, JSON.stringify({ packageId: "claude.example", revision: 1, contributionId: recipe.contributionId, credential: { kind: "none" } }))).resolves.toMatchObject({ status: 200, body: expect.stringContaining('"reason":"conflict"') });
    await expect(handlePackageRecipePrepare(packages, connections, JSON.stringify({ packageId: "claude.example", revision: 1, contributionId: recipe.contributionId, source: "https://evil.example", protocol: "openapi", credential: { kind: "none" } }))).resolves.toMatchObject({ status: 200, body: expect.stringContaining('"reason":"invalid_command"') });
    expect(prepare).not.toHaveBeenCalled();
  });

  it("parses a reference without exposing source truth", () => {
    expect(parsePackageRecipeReference(JSON.stringify({ packageId: "claude.example", revision: 2, contributionId: recipe.contributionId, credential: { kind: "none" } }))).toEqual({ reference: { packageId: "claude.example", revision: 2, contributionId: recipe.contributionId }, credential: { kind: "none" } });
  });
});
