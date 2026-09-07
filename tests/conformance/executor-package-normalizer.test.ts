import { describe, expect, it } from "vitest";
import directory from "../../fixtures/executor/PackageSourceCandidateManifestV1.json";
import { normalizePackageSourceCandidate } from "../../packages/connect/src/packages/package-source-candidate-normalizer.js";
import type { PackageSourceCandidateDescriptorV1 } from "../../packages/connect/src/contracts/types.js";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { createLocalPackages } from "../../packages/connect/src/packages/local-owner.js";
import { createOwnerConfirmation } from "../../packages/connect/src/contracts/validation.js";
import { createUnavailableAgentAccess } from "./support/package-agent-access.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("the source-pinned Package candidate normalizer", () => {
  it("closes one generated record as an immutable inert connection recipe", () => {
    const record = directory.records.find((candidate) => candidate.capability_id === "graphql:anilist");
    if (record === undefined) throw new Error("fixture record missing");
    const descriptor: PackageSourceCandidateDescriptorV1 = { schema: "PackageSourceCandidateDescriptorV1", source_repository: directory.source_repository, source_commit: directory.source_commit, source_license_digest: directory.source_license_digest, license: "MIT", record };
    const manifest = normalizePackageSourceCandidate(descriptor);
    expect(manifest.packageId).toBe("executor.anilist");
    expect(manifest.source.kind).toBe("generated_descriptor");
    expect(manifest.contributions).toEqual([{ kind: "connection_recipe", contributionId: "connection-recipe-anilist", label: "AniList", protocol: "graphql", source: "https://graphql.anilist.co" }]);
    expect(manifest.rootSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(manifest)).not.toContain("oauth");
  });

  it("rejects unsupported or repinned records before a Package revision exists", () => {
    const record = directory.records.find((candidate) => candidate.capability_id === "graphql:anilist");
    if (record === undefined) throw new Error("fixture record missing");
    const descriptor: PackageSourceCandidateDescriptorV1 = { schema: "PackageSourceCandidateDescriptorV1", source_repository: directory.source_repository, source_commit: directory.source_commit, source_license_digest: directory.source_license_digest, license: "MIT", record };
    expect(() => normalizePackageSourceCandidate({ ...descriptor, source_commit: "" })).toThrow(/pin/);
    expect(() => normalizePackageSourceCandidate({ ...descriptor, record: { ...record, status: "unsupported" } })).toThrow(/installable/);
    expect(() => normalizePackageSourceCandidate({ ...descriptor, record: { ...record, source: "http://example.test/graphql" } })).toThrow(/installable/);
  });

  it("routes a generated descriptor through Packages and never mutates AgentAccess", async () => {
    const record = directory.records.find((candidate) => candidate.capability_id === "graphql:anilist");
    if (record === undefined) throw new Error("fixture record missing");
    const root = mkdtempSync(join(tmpdir(), "enclavis-executor-package-"));
    const owner = openOwnerDatabase(join(root, "connect.sqlite"));
    try {
      const packages = createLocalPackages({ database: owner.database, agentAccess: createUnavailableAgentAccess(), now: () => "2026-08-22T12:00:00.000Z" });
      const plan = await packages.prepare({ kind: "install", source: { kind: "generated_descriptor", capabilityId: record.capability_id }, label: "AniList", license: "MIT", desiredState: "enabled" });
      expect(plan.status).toBe("ready");
      if (plan.status !== "ready") throw new Error("expected generated Package plan");
      const result = await packages.apply(plan.planId, createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: "package-source-candidate", confirmedAt: "2026-08-22T12:00:01.000Z" }));
      expect(result).toMatchObject({ status: "applied", lifecycleState: "enabled" });
    } finally { owner.close(); rmSync(root, { recursive: true, force: true }); }
  });
});
