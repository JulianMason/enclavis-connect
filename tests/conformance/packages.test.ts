import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { createLocalPackages } from "../../packages/connect/src/packages/local-owner.js";
import { normalizeSkillDirectory } from "../../packages/connect/src/packages/skill-normalizer.js";
import { createOwnerConfirmation } from "../../packages/connect/src/contracts/validation.js";
import { packageReceiptDigest } from "../../packages/connect/src/internal/agents/package-projection.js";
import { createCodexNativeSkillsLeaf } from "../../packages/connect/src/internal/agents/native-skills.js";
import { createCodexPackageProjectionEffect, type PackageProjectionEffectV1 } from "../../packages/connect/src/internal/agents/package-projection.js";
import { findPackageInstallation, listPackageInstallations, listPackageProjectionReceipts, setPackageInstallationState, settlePackageProjectionReceipt, stagePackageProjectionReceipt } from "../../packages/connect/src/internal/persistence/package-store.js";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const undo of cleanup.splice(0).reverse()) undo(); });
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");

describe("C2 Package and native projection foundation", () => {
  it("normalizes one Skill directory into canonical content-addressed files", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-skill-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(join(root, "SKILL.md"), "# Portable skill\n\nUse this safely.\n");
    mkdirSync(join(root, "references")); writeFileSync(join(root, "references", "guide.md"), "guide\n");
    const first = normalizeSkillDirectory({ rootPath: root, locator: "file:///skill", packageId: "portable.example", license: "MIT" });
    const second = normalizeSkillDirectory({ rootPath: root, locator: "file:///skill", packageId: "portable.example", license: "MIT" });
    expect(first).toEqual(second);
    expect(first.contributions).toHaveLength(1);
    expect(first.contributions[0]?.kind).toBe("skill");
    expect(first.contributions[0]?.files.map((file) => file.path)).toEqual(["SKILL.md", "references/guide.md"]);
    expect(first.rootSha256).toMatch(/^[0-9a-f]{64}$/);
    symlinkSync(join(root, "SKILL.md"), join(root, "escape"));
    expect(() => normalizeSkillDirectory({ rootPath: root, locator: "file:///skill" })).toThrow(/symlinks/);
  });

  it("stages and settles a Package generation with content-bound projection recovery", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "portable"); mkdirSync(skillRoot);
    const dbPath = join(root, "connect.sqlite");
    const owner = openOwnerDatabase(dbPath); cleanup.push(() => owner.close());
    writeFileSync(join(skillRoot, "SKILL.md"), "# Portable skill\n");
    const projectionEffect = createCodexPackageProjectionEffect({ installation: { agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.145.0", configPath: "/tmp/codex/config.toml", supported: true }, home: join(root, "codex"), attachmentGeneration: 4 });
    const packages = createLocalPackages({ database: owner.database, projectionEffect, now: () => "2026-08-22T12:00:00.000Z" });
    const plan = await packages.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///portable" }, label: "Portable", license: "MIT", desiredState: "enabled" });
    expect(plan.status).toBe("ready");
    if (plan.status !== "ready") throw new Error("expected a ready Package plan");
    const result = await packages.apply(plan.planId, createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: "package-test", confirmedAt: "2026-08-22T12:00:01.000Z" }));
    expect(result.status).toBe("applied");
    if (result.status !== "applied") throw new Error("expected an applied Package");
    const installation = findPackageInstallation(owner.database, result.installationId);
    expect(installation?.lifecycleState).toBe("enabled");
    expect(readFileSync(join(root, "codex", "skills", "skill-portable", "SKILL.md"), "utf8")).toBe("# Portable skill\n");
    const beforeDigest = digest("native-before"); const afterDigest = digest("native-after"); const rollbackDigest = digest("native-rollback");
    const unsigned = { packageId: result.packageId, packageRevision: result.revision, installationGeneration: installation?.generation ?? 1, installationId: result.installationId, attachmentId: "codex", attachmentGeneration: 4, contributionId: "skill:portable", beforeDigest, afterDigest, rollbackDigest } as const;
    stagePackageProjectionReceipt(owner.database, unsigned, "2026-08-22T12:00:02.000Z");
    const receiptDigest = packageReceiptDigest({ ...unsigned, status: "applied" });
    settlePackageProjectionReceipt(owner.database, { installationId: result.installationId, attachmentId: "codex", contributionId: "skill:portable", status: "applied", receiptDigest }, "2026-08-22T12:00:03.000Z");
    expect(listPackageProjectionReceipts(owner.database, result.installationId)[0]?.status).toBe("applied");
    setPackageInstallationState(owner.database, result.installationId, "recovery_required", result.revision, "2026-08-22T12:00:04.000Z");
    expect(findPackageInstallation(owner.database, result.installationId)?.lifecycleState).toBe("recovery_required");
  });

  it("only claims the grounded Codex 0.145.0 native Skills leaf", () => {
    const leaf = createCodexNativeSkillsLeaf({ agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.145.0", configPath: "/tmp/codex/config.toml", supported: true }, "/tmp/codex");
    expect(leaf?.discoveryRoot).toBe("/tmp/codex/skills");
    expect(leaf?.reload).toBe("new_process");
    expect(leaf?.invocation).toBe("agent_prompt");
    expect(leaf?.projectionPath("portable.example", "skill-portable")).toBe("/tmp/codex/skills/skill-portable/SKILL.md");
    expect(createCodexNativeSkillsLeaf({ agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.146.0", configPath: "/tmp/codex/config.toml", supported: true }, "/tmp/codex")).toBeUndefined();
  });

  it("refuses approval when the reviewed Skill source changes", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-drift-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "skill"); mkdirSync(skillRoot);
    const owner = openOwnerDatabase(join(root, "connect.sqlite")); cleanup.push(() => owner.close());
    writeFileSync(join(skillRoot, "SKILL.md"), "# Original\n");
    const packages = createLocalPackages({ database: owner.database, now: () => "2026-08-22T12:00:00.000Z" });
    const plan = await packages.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///drift" }, label: "Drift", license: "MIT", desiredState: "enabled" });
    if (plan.status !== "ready") throw new Error("expected a ready Package plan");
    writeFileSync(join(skillRoot, "SKILL.md"), "# Changed\n");
    const result = await packages.apply(plan.planId, createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: "package-drift-test", confirmedAt: "2026-08-22T12:00:01.000Z" }));
    expect(result).toEqual({ schema: "PackageResultV1", status: "rejected", planId: plan.planId, reason: "source_changed" });
  });

  it("never reports enabled when the native projection write fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-fail-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "portable"); mkdirSync(skillRoot); writeFileSync(join(skillRoot, "SKILL.md"), "# Failing projection\n");
    const owner = openOwnerDatabase(join(root, "connect.sqlite")); cleanup.push(() => owner.close());
    const effect: PackageProjectionEffectV1 = {
      prepare: async (manifest, installationId, installationGeneration) => ({
        receipt: { packageId: manifest.packageId, packageRevision: manifest.revision, installationGeneration, installationId, attachmentId: "codex", attachmentGeneration: 1, contributionId: "skill-failing", beforeDigest: digest("before"), afterDigest: digest("after"), rollbackDigest: digest("before") },
        files: [], beforeFiles: [], targetRoot: join(root, "codex", "skills", "skill-failing"),
      }),
      apply: async () => { throw new Error("simulated native write failure"); },
      rollback: async () => "rolled_back",
    };
    const packages = createLocalPackages({ database: owner.database, projectionEffect: effect, now: () => "2026-08-22T12:00:00.000Z" });
    const plan = await packages.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///fail" }, label: "Failing", license: "MIT", desiredState: "enabled" });
    if (plan.status !== "ready") throw new Error("expected a ready Package plan");
    const result = await packages.apply(plan.planId, createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: "package-failure-test", confirmedAt: "2026-08-22T12:00:01.000Z" }));
    expect(result.status).toBe("rejected");
    if (result.status !== "rejected") throw new Error("expected a rejected Package");
    const installation = listPackageInstallations(owner.database)[0];
    expect(installation?.lifecycleState).toBe("failed");
    expect(listPackageProjectionReceipts(owner.database, installation?.installationId ?? "")[0]?.status).toBe("rolled_back");
  });
});
