import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { normalizeExternalPackageDescriptor } from "../../packages/connect/src/packages/external-descriptor-normalizer.js";
import { createLocalPackages } from "../../packages/connect/src/packages/local-owner.js";
import { createProjectionOnlyAgentAccess, createUnavailableAgentAccess } from "./support/package-agent-access.js";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { createOwnerConfirmation } from "../../packages/connect/src/contracts/validation.js";
import { parsePackageCommand } from "../../packages/connect/src/internal/control/package-commands.js";
import { createCodexPackageProjectionEffect } from "../../packages/connect/src/internal/agents/package-projection.js";

const descriptor = (root: string) => join(root, "package.json");
const writeDescriptor = (root: string, recipes: unknown[] = []) => writeFileSync(descriptor(root), JSON.stringify({ schema: "ExternalPackageDescriptorV1", packageId: "external.example", skillPath: "skill/", connectionRecipes: recipes }));
const skillDocument = (description: string) => `---\nname: skill\ndescription: ${description}\n---\n# ${description}\n`;

describe("external Package descriptors", () => {
  it("accepts only an absolute descriptor path at the public command boundary", () => {
    expect(parsePackageCommand({ kind: "install", source: { kind: "external_descriptor", descriptorPath: "/tmp/package.json" }, label: "External", license: "MIT", desiredState: "disabled" })).toEqual({ kind: "install", source: { kind: "external_descriptor", descriptorPath: "/tmp/package.json" }, label: "External", license: "MIT", desiredState: "disabled" });
    expect(parsePackageCommand({ kind: "install", source: { kind: "external_descriptor", descriptorPath: "relative/package.json", manifest: {} }, label: "External", license: "MIT", desiredState: "disabled" })).toBeUndefined();
  });

  it("normalizes a descriptor and rechecks its immutable source before apply", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-external-package-")); const skill = join(root, "skill"); mkdirSync(skill); writeFileSync(join(skill, "SKILL.md"), skillDocument("External")); writeDescriptor(root, [{ contributionId: "docs", label: "Docs", protocol: "mcp", source: "https://docs.example.test/mcp" }]);
    const owner = openOwnerDatabase(join(root, "connect.sqlite"));
    try {
      const normalized = normalizeExternalPackageDescriptor({ kind: "external_descriptor", descriptorPath: descriptor(root) }, { label: "External", license: "MIT" });
      expect(normalized.packageId).toBe("external.example"); expect(normalized.sourceDigest).toMatch(/^[0-9a-f]{64}$/); expect(normalized.contributions.map((entry) => entry.kind)).toEqual(["skill", "connection_recipe"]);
      const packages = createLocalPackages({ database: owner.database, agentAccess: createUnavailableAgentAccess() });
      const plan = await packages.prepare({ kind: "install", source: { kind: "external_descriptor", descriptorPath: descriptor(root) }, label: "External", license: "MIT", desiredState: "disabled" });
      expect(plan.status).toBe("ready"); if (plan.status !== "ready") throw new Error("expected descriptor plan");
      writeDescriptor(root, [{ contributionId: "docs", label: "Docs", protocol: "mcp", source: "http://evil.example.test/mcp" }]);
      await expect(packages.apply(plan.planId, createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: "external-descriptor", confirmedAt: new Date().toISOString() }))).resolves.toMatchObject({ status: "rejected", reason: "source_changed" });
    } finally { owner.close(); rmSync(root, { recursive: true, force: true }); }
  });

  it("projects an enabled external Skill while keeping its recipe inert", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-external-enabled-")); const skill = join(root, "skill"); mkdirSync(skill); writeFileSync(join(skill, "SKILL.md"), skillDocument("External enabled")); writeDescriptor(root, [{ contributionId: "docs", label: "Docs", protocol: "mcp", source: "https://docs.example.test/mcp" }]);
    const owner = openOwnerDatabase(join(root, "connect.sqlite"));
    try {
      const effect = createCodexPackageProjectionEffect({ installation: { agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.145.0", configPath: "/tmp/codex/config.toml", supported: true }, home: join(root, "codex"), attachmentGeneration: 1 });
      const packages = createLocalPackages({ database: owner.database, agentAccess: createProjectionOnlyAgentAccess(effect), now: () => "2026-08-22T12:00:00.000Z" });
      const plan = await packages.prepare({ kind: "install", source: { kind: "external_descriptor", descriptorPath: descriptor(root) }, label: "External", license: "MIT", desiredState: "enabled" });
      expect(plan.status).toBe("ready"); if (plan.status !== "ready") throw new Error("expected external Package plan");
      expect(plan.manifest.source).toMatchObject({ kind: "external_descriptor", descriptorPath: descriptor(root) });
      const result = await packages.apply(plan.planId, createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: "external-enabled", confirmedAt: "2026-08-22T12:00:01.000Z" }));
      expect(result).toMatchObject({ status: "applied", lifecycleState: "enabled" });
      expect(readFileSync(join(root, "codex", "skills", "skill-skill", "SKILL.md"), "utf8")).toBe(skillDocument("External enabled"));
      const snapshot = await packages.snapshot();
      expect(snapshot.packages[0]?.recipeRefs).toEqual([{ packageId: "external.example", revision: 1, contributionId: "docs", label: "Docs", protocol: "mcp" }]);
    } finally { owner.close(); rmSync(root, { recursive: true, force: true }); }
  });

  it("rejects traversal, userinfo, executable-looking unknown fields, and unsafe recipe URLs", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-external-reject-")); const skill = join(root, "skill"); mkdirSync(skill); writeFileSync(join(skill, "SKILL.md"), skillDocument("External"));
    try {
      writeFileSync(descriptor(root), JSON.stringify({ schema: "ExternalPackageDescriptorV1", packageId: "external.example", skillPath: "../skill/", connectionRecipes: [] })); expect(() => normalizeExternalPackageDescriptor({ kind: "external_descriptor", descriptorPath: descriptor(root) }, { label: "External", license: "MIT" })).toThrow(/escapes/);
      writeDescriptor(root, [{ contributionId: "docs", label: "Docs", protocol: "mcp", source: "https://user:pass@example.test/mcp" }]); expect(() => normalizeExternalPackageDescriptor({ kind: "external_descriptor", descriptorPath: descriptor(root) }, { label: "External", license: "MIT" })).toThrow(/recipe/);
      writeFileSync(descriptor(root), JSON.stringify({ schema: "ExternalPackageDescriptorV1", packageId: "external.example", skillPath: "skill/", executable: "run.sh" })); expect(() => normalizeExternalPackageDescriptor({ kind: "external_descriptor", descriptorPath: descriptor(root) }, { label: "External", license: "MIT" })).toThrow(/shape/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
