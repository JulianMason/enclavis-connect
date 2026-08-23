import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { createLocalPackages } from "../../packages/connect/src/packages/local-owner.js";
import { normalizeSkillDirectory } from "../../packages/connect/src/packages/skill-normalizer.js";
import { createOwnerConfirmation } from "../../packages/connect/src/contracts/validation.js";
import { isSealedPackageProjectionCommand, packageReceiptDigest, type SealedPackageProjectionCommandV1 } from "../../packages/connect/src/internal/agents/package-projection.js";
import { createClaudeNativeSkillsLeaf, createCodexNativeSkillsLeaf, createOpenCodeNativeSkillsLeaf, createPiNativeSkillsLeaf } from "../../packages/connect/src/internal/agents/native-skills.js";
import { createNativeSkillsPackageProjectionEffect, createCodexPackageProjectionEffect, isSealedPackageAuthorization, type PackageProjectionEffectV1, type SealedPackageAuthorizationV1 } from "../../packages/connect/src/internal/agents/package-projection.js";
import type { AgentAccess } from "../../packages/connect/src/agent-access/index.js";
import { findPackageInstallation, findPackageRevision, listPackageInstallations, listPackageProjectionIntents, listPackageProjectionReceipts, setPackageInstallationState, settlePackageProjectionReceipt, stagePackageInstallation, stagePackageProjectionReceipt, upsertPackageProjectionIntent } from "../../packages/connect/src/internal/persistence/package-store.js";
import { createProjectionOnlyAgentAccess, createUnavailableAgentAccess } from "./support/package-agent-access.js";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const undo of cleanup.splice(0).reverse()) undo(); });
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const skillDocument = (name: string, body: string): string => `---\nname: ${name}\ndescription: ${body}\n---\n# ${body}\n`;

describe("C2 Package and native projection foundation", () => {
  it("normalizes one Skill directory into canonical content-addressed files", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-skill-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "portable-skill"); mkdirSync(skillRoot);
    writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("portable-skill", "Portable skill"));
    mkdirSync(join(skillRoot, "references")); writeFileSync(join(skillRoot, "references", "guide.md"), "guide\n");
    const first = normalizeSkillDirectory({ rootPath: skillRoot, locator: "file:///skill", packageId: "portable.example", license: "MIT" });
    const second = normalizeSkillDirectory({ rootPath: skillRoot, locator: "file:///skill", packageId: "portable.example", license: "MIT" });
    expect(first).toEqual(second);
    expect(first.contributions).toHaveLength(1);
    expect(first.contributions[0]?.kind).toBe("skill");
    expect(first.contributions[0]?.files.map((file) => file.path)).toEqual(["SKILL.md", "references/guide.md"]);
    expect(first.rootSha256).toMatch(/^[0-9a-f]{64}$/);
    symlinkSync(join(skillRoot, "SKILL.md"), join(skillRoot, "escape"));
    expect(() => normalizeSkillDirectory({ rootPath: skillRoot, locator: "file:///skill" })).toThrow(/symlinks/);
  });

  it("rejects a Skill without the native discovery metadata", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-invalid-skill-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "portable"); mkdirSync(skillRoot);
    writeFileSync(join(skillRoot, "SKILL.md"), "# Portable\n");
    expect(() => normalizeSkillDirectory({ rootPath: skillRoot, locator: "file:///portable" })).toThrow(/frontmatter/);
    writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("wrong-name", "Portable"));
    expect(() => normalizeSkillDirectory({ rootPath: skillRoot, locator: "file:///portable" })).toThrow(/match its directory/);
  });

  it("preserves reviewed executable helper mode through projection and refuses mode drift", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-executable-skill-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "exec"); mkdirSync(skillRoot); writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("exec", "Executable skill")); const helper = join(skillRoot, "helper.sh"); writeFileSync(helper, "#!/bin/sh\nprintf ok\n"); chmodSync(helper, 0o755);
    const owner = openOwnerDatabase(join(root, "connect.sqlite")); cleanup.push(() => owner.close());
    const effect = createCodexPackageProjectionEffect({ installation: { agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.145.0", configPath: "/tmp/codex/config.toml", supported: true }, home: join(root, "codex"), attachmentGeneration: 1 });
    const packages = createLocalPackages({ database: owner.database, agentAccess: createProjectionOnlyAgentAccess(effect), now: () => "2026-08-22T12:00:00.000Z" });
    const plan = await packages.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///exec" }, label: "Executable", license: "MIT", desiredState: "enabled" });
    expect(plan.status).toBe("ready"); if (plan.status !== "ready") throw new Error("expected executable Package plan");
    const files = plan.manifest.contributions[0]?.kind === "skill" ? plan.manifest.contributions[0].files : [];
    expect(files.find((file) => file.path === "helper.sh")?.executable).toBe(true);
    expect(files.find((file) => file.path === "SKILL.md")?.executable).toBe(false);
    chmodSync(helper, 0o644);
    await expect(packages.apply(plan.planId, createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: "executable-mode", confirmedAt: "2026-08-22T12:00:01.000Z" }))).resolves.toMatchObject({ status: "rejected", reason: "source_changed" });
    chmodSync(helper, 0o755);
    const reapplied = await packages.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///exec" }, label: "Executable", license: "MIT", desiredState: "enabled" });
    expect(reapplied.status).toBe("ready"); if (reapplied.status !== "ready") throw new Error("expected reapplied executable Package plan");
    const applied = await packages.apply(reapplied.planId, createOwnerConfirmation({ planId: reapplied.planId, planDigest: reapplied.planDigest, decision: "approve", confirmationContext: "executable-mode", confirmedAt: "2026-08-22T12:00:02.000Z" }));
    expect(applied.status).toBe("applied");
    expect(statSync(join(root, "codex", "skills", "skill-exec", "helper.sh")).mode & 0o111).not.toBe(0);
    expect(statSync(join(root, "codex", "skills", "skill-exec", "SKILL.md")).mode & 0o111).toBe(0);
    if (applied.status !== "applied" || effect.inspect === undefined) throw new Error("expected an inspectable applied projection");
    const receipt = listPackageProjectionReceipts(owner.database, applied.installationId)[0];
    if (receipt === undefined) throw new Error("expected a durable projection receipt");
    expect(await effect.inspect(reapplied.manifest, receipt)).toMatchObject({ state: "settled_exact" });
  });

  it("imports a Claude plugin through Packages, exposes refusals, and projects only its Skill", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-claude-plugin-package-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const pluginRoot = join(root, "plugin"); mkdirSync(join(pluginRoot, ".claude-plugin"), { recursive: true }); mkdirSync(join(pluginRoot, "skills", "example"), { recursive: true }); mkdirSync(join(pluginRoot, "hooks"));
    writeFileSync(join(pluginRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "example", license: "MIT" }));
    writeFileSync(join(pluginRoot, "skills", "example", "SKILL.md"), skillDocument("example", "Claude skill"));
    writeFileSync(join(pluginRoot, ".mcp.json"), JSON.stringify({ mcpServers: { docs: { url: "https://mcp.example.test/mcp" } } }));
    const owner = openOwnerDatabase(join(root, "connect.sqlite")); cleanup.push(() => owner.close());
    const effect = createCodexPackageProjectionEffect({ installation: { agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.145.0", configPath: "/tmp/codex/config.toml", supported: true }, home: join(root, "codex"), attachmentGeneration: 1 });
    const packages = createLocalPackages({ database: owner.database, agentAccess: createProjectionOnlyAgentAccess(effect), now: () => "2026-08-22T12:00:00.000Z" });
    const plan = await packages.prepare({ kind: "install", source: { kind: "claude_plugin_directory", rootPath: pluginRoot, locator: "claude://example" }, label: "Ignored display label", license: "MIT", desiredState: "enabled" });
    expect(plan.status).toBe("ready");
    if (plan.status !== "ready") throw new Error("expected Claude Package plan");
    expect(plan.manifest.unsupported).toEqual([{ kind: "hook", id: "hooks" }]);
    expect(plan.manifest.contributions.map((entry) => entry.kind)).toEqual(["skill", "connection_recipe"]);
    writeFileSync(join(pluginRoot, "hooks", "run.sh"), "echo forbidden\n");
    const changed = await packages.apply(plan.planId, createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: "claude-plugin", confirmedAt: "2026-08-22T12:00:01.000Z" }));
    expect(changed).toMatchObject({ status: "rejected", reason: "source_changed" });
    const refreshed = await packages.prepare({ kind: "install", source: { kind: "claude_plugin_directory", rootPath: pluginRoot, locator: "claude://example" }, label: "Ignored display label", license: "MIT", desiredState: "enabled" });
    expect(refreshed.status).toBe("ready");
    if (refreshed.status !== "ready") throw new Error("expected refreshed Claude Package plan");
    writeFileSync(join(pluginRoot, ".mcp.json"), JSON.stringify({ mcpServers: { docs: { url: "https://mcp.example.test/changed" } } }));
    const mcpChanged = await packages.prepare({ kind: "install", source: { kind: "claude_plugin_directory", rootPath: pluginRoot, locator: "claude://example" }, label: "Ignored display label", license: "MIT", desiredState: "enabled" });
    expect(mcpChanged.status).toBe("ready");
    if (mcpChanged.status !== "ready") throw new Error("expected MCP-refreshed Claude Package plan");
    expect(mcpChanged.manifest.rootSha256).not.toBe(refreshed.manifest.rootSha256);
    writeFileSync(join(pluginRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "example", description: "changed", license: "MIT" }));
    const manifestChanged = await packages.prepare({ kind: "install", source: { kind: "claude_plugin_directory", rootPath: pluginRoot, locator: "claude://example" }, label: "Ignored display label", license: "MIT", desiredState: "enabled" });
    expect(manifestChanged.status).toBe("ready");
    if (manifestChanged.status !== "ready") throw new Error("expected manifest-refreshed Claude Package plan");
    expect(manifestChanged.manifest.rootSha256).not.toBe(mcpChanged.manifest.rootSha256);
    const result = await packages.apply(manifestChanged.planId, createOwnerConfirmation({ planId: manifestChanged.planId, planDigest: manifestChanged.planDigest, decision: "approve", confirmationContext: "claude-plugin", confirmedAt: "2026-08-22T12:00:02.000Z" }));
    expect(result.status).toBe("applied");
    const snapshot = await packages.snapshot();
    expect(snapshot.packages[0]?.recipeRefs).toEqual([{ packageId: "claude.example", revision: 1, contributionId: "connection-recipe-docs", label: "docs", protocol: "mcp" }]);
    expect(readFileSync(join(root, "codex", "skills", "skill-example", "SKILL.md"), "utf8")).toBe(skillDocument("example", "Claude skill"));
    if (result.status === "applied") expect(listPackageProjectionReceipts(owner.database, result.installationId).map((receipt) => receipt.contributionId)).toEqual(["skill-example"]);
  });

  it("stages and settles a Package generation with content-bound projection recovery", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "portable"); mkdirSync(skillRoot);
    const dbPath = join(root, "connect.sqlite");
    const owner = openOwnerDatabase(dbPath); cleanup.push(() => owner.close());
    writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("portable", "Portable skill"));
    const projectionEffect = createCodexPackageProjectionEffect({ installation: { agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.145.0", configPath: "/tmp/codex/config.toml", supported: true }, home: join(root, "codex"), attachmentGeneration: 4 });
    const packages = createLocalPackages({ database: owner.database, agentAccess: createProjectionOnlyAgentAccess(projectionEffect), now: () => "2026-08-22T12:00:00.000Z" });
    const plan = await packages.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///portable" }, label: "Portable", license: "MIT", desiredState: "enabled" });
    expect(plan.status).toBe("ready");
    if (plan.status !== "ready") throw new Error("expected a ready Package plan");
    const result = await packages.apply(plan.planId, createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: "package-test", confirmedAt: "2026-08-22T12:00:01.000Z" }));
    expect(result.status).toBe("applied");
    if (result.status !== "applied") throw new Error("expected an applied Package");
    const installation = findPackageInstallation(owner.database, result.installationId);
    expect(installation?.lifecycleState).toBe("enabled");
    expect(readFileSync(join(root, "codex", "skills", "skill-portable", "SKILL.md"), "utf8")).toBe(skillDocument("portable", "Portable skill"));
    const beforeDigest = digest("native-before"); const afterDigest = digest("native-after"); const rollbackDigest = digest("native-rollback");
    const unsigned = { packageId: result.packageId, packageRevision: result.revision, installationGeneration: installation?.generation ?? 1, installationId: result.installationId, attachmentId: "codex", attachmentGeneration: 4, contributionId: "skill:portable", beforeDigest, afterDigest, rollbackDigest } as const;
    stagePackageProjectionReceipt(owner.database, unsigned, "2026-08-22T12:00:02.000Z");
    const receiptDigest = packageReceiptDigest({ ...unsigned, status: "applied" });
    settlePackageProjectionReceipt(owner.database, { installationId: result.installationId, attachmentId: "codex", contributionId: "skill:portable", status: "applied", receiptDigest }, "2026-08-22T12:00:03.000Z");
    expect(listPackageProjectionReceipts(owner.database, result.installationId)[0]?.status).toBe("applied");
    setPackageInstallationState(owner.database, result.installationId, "recovery_required", result.revision, "2026-08-22T12:00:04.000Z");
    expect(findPackageInstallation(owner.database, result.installationId)?.lifecycleState).toBe("recovery_required");
  });

  it("updates an installed Package through a new immutable revision and the sealed projection seam", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-update-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "portable"); mkdirSync(skillRoot); writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("portable", "Original"));
    const owner = openOwnerDatabase(join(root, "connect.sqlite")); cleanup.push(() => owner.close());
    const effect = createCodexPackageProjectionEffect({ installation: { agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.145.0", configPath: "/tmp/codex/config.toml", supported: true }, home: join(root, "codex"), attachmentGeneration: 1 });
    const packages = createLocalPackages({ database: owner.database, agentAccess: createProjectionOnlyAgentAccess(effect), now: () => "2026-08-22T12:00:00.000Z" });
    const install = await packages.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///update" }, label: "Portable", license: "MIT", desiredState: "enabled" });
    if (install.status !== "ready") throw new Error("expected install plan");
    const first = await packages.apply(install.planId, createOwnerConfirmation({ planId: install.planId, planDigest: install.planDigest, decision: "approve", confirmationContext: "update", confirmedAt: "2026-08-22T12:00:01.000Z" }));
    if (first.status !== "applied") throw new Error("expected installed Package");
    writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("portable", "Updated"));
    const update = await packages.prepare({ kind: "update", packageId: first.packageId, revision: first.revision, source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///update" }, label: "Portable v2", license: "MIT" });
    expect(update.status).toBe("ready");
    if (update.status !== "ready") throw new Error("expected update plan");
    expect(update.manifest.revision).toBe(2);
    const second = await packages.apply(update.planId, createOwnerConfirmation({ planId: update.planId, planDigest: update.planDigest, decision: "approve", confirmationContext: "update", confirmedAt: "2026-08-22T12:00:02.000Z" }));
    expect(second).toMatchObject({ status: "applied", packageId: first.packageId, revision: 2, installationId: first.installationId, lifecycleState: "enabled" });
    expect(readFileSync(join(root, "codex", "skills", "skill-portable", "SKILL.md"), "utf8")).toBe(skillDocument("portable", "Updated"));
    expect(findPackageInstallation(owner.database, first.installationId)).toMatchObject({ revision: 2, currentRevision: 2, generation: 2, lifecycleState: "enabled" });
    expect(findPackageRevision(owner.database, first.packageId, 1)?.manifest.label).toBe("Portable");
    expect(findPackageRevision(owner.database, first.packageId, 2)?.manifest.label).toBe("Portable v2");
  });

  it("stores a disabled install without probing a native projection", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-disabled-install-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "portable"); mkdirSync(skillRoot); writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("portable", "Disabled"));
    const owner = openOwnerDatabase(join(root, "connect.sqlite")); cleanup.push(() => owner.close());
    const packages = createLocalPackages({ database: owner.database, agentAccess: createUnavailableAgentAccess(), now: () => "2026-08-22T12:00:00.000Z" });
    const plan = await packages.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///disabled" }, label: "Disabled", license: "MIT", desiredState: "disabled" });
    if (plan.status !== "ready") throw new Error("expected disabled install plan");
    const result = await packages.apply(plan.planId, createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: "disabled", confirmedAt: "2026-08-22T12:00:01.000Z" }));
    expect(result).toMatchObject({ status: "applied", lifecycleState: "disabled" });
    expect(listPackageProjectionReceipts(owner.database, result.status === "applied" ? result.installationId : "missing")).toEqual([]);
    if (result.status !== "applied") throw new Error("expected disabled install result");
    writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("portable", "Disabled v2"));
    const update = await packages.prepare({ kind: "update", packageId: result.packageId, revision: result.revision, source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///disabled" }, label: "Disabled v2", license: "MIT" });
    if (update.status !== "ready") throw new Error("expected disabled update plan");
    const updated = await packages.apply(update.planId, createOwnerConfirmation({ planId: update.planId, planDigest: update.planDigest, decision: "approve", confirmationContext: "disabled", confirmedAt: "2026-08-22T12:00:02.000Z" }));
    expect(updated).toMatchObject({ status: "applied", revision: 2, lifecycleState: "disabled" });
    expect(listPackageProjectionReceipts(owner.database, result.installationId)).toEqual([]);
  });

  it("retargets an enabled Package through a certified attachment and retains the old receipt", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-retarget-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "portable"); mkdirSync(skillRoot); writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("portable", "Retarget"));
    const owner = openOwnerDatabase(join(root, "connect.sqlite")); cleanup.push(() => owner.close());
    const installation = { agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.145.0", configPath: "/tmp/codex/config.toml", supported: true };
    const codex = createCodexPackageProjectionEffect({ installation, home: join(root, "codex"), attachmentGeneration: 1 });
    const claudeInstallation = { ...installation, agentId: "claude-code", displayName: "Claude Code", binaryPath: "/usr/local/bin/claude", binaryVersion: "2.1.235", configPath: "/tmp/claude/settings.json" };
    const claudeLeaf = createClaudeNativeSkillsLeaf(claudeInstallation, join(root, "claude"));
    if (claudeLeaf === undefined) throw new Error("expected grounded Claude leaf");
    const claude = createNativeSkillsPackageProjectionEffect({ installation: claudeInstallation, home: join(root, "claude"), leaf: claudeLeaf, attachmentGeneration: 3 });
    const packages = createLocalPackages({ database: owner.database, agentAccess: createProjectionOnlyAgentAccess(codex, (command) => command.attachmentId === "claude-code" ? claude : codex), now: () => "2026-08-22T12:00:00.000Z" });
    const install = await packages.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///retarget" }, label: "Retarget", license: "MIT", desiredState: "enabled" });
    if (install.status !== "ready") throw new Error("expected install plan");
    const first = await packages.apply(install.planId, createOwnerConfirmation({ planId: install.planId, planDigest: install.planDigest, decision: "approve", confirmationContext: "retarget", confirmedAt: "2026-08-22T12:00:01.000Z" }));
    if (first.status !== "applied") throw new Error("expected installed Package");
    const retarget = await packages.prepare({ kind: "retarget", packageId: first.packageId, revision: first.revision, targetAttachmentId: "claude-code", targetAttachmentGeneration: 3 });
    if (retarget.status !== "ready") throw new Error("expected retarget plan");
    const moved = await packages.apply(retarget.planId, createOwnerConfirmation({ planId: retarget.planId, planDigest: retarget.planDigest, decision: "approve", confirmationContext: "retarget", confirmedAt: "2026-08-22T12:00:02.000Z" }));
    expect(moved).toMatchObject({ status: "applied", packageId: first.packageId, revision: 1, installationId: first.installationId, lifecycleState: "enabled" });
    expect(() => readFileSync(join(root, "codex", "skills", "skill-portable", "SKILL.md"))).toThrow();
    expect(readFileSync(join(root, "claude", "skills", "skill-portable", "SKILL.md"), "utf8")).toBe(skillDocument("portable", "Retarget"));
    expect(listPackageProjectionReceipts(owner.database, first.installationId).map((receipt) => receipt.attachmentId).sort()).toEqual(["claude-code", "codex"]);
    expect(listPackageProjectionIntents(owner.database, first.installationId).map((intent) => intent.targetId).sort()).toEqual(["claude-code", "codex"]);
  });

  it("records both retarget sides before native apply so recovery can finish a pre-removal crash", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-retarget-recovery-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "portable"); mkdirSync(skillRoot); writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("portable", "Retarget recovery"));
    const owner = openOwnerDatabase(join(root, "connect.sqlite")); cleanup.push(() => owner.close());
    const codexInstallation = { agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.145.0", configPath: "/tmp/codex/config.toml", supported: true };
    const claudeInstallation = { ...codexInstallation, agentId: "claude-code", displayName: "Claude Code", binaryPath: "/usr/local/bin/claude", binaryVersion: "2.1.235", configPath: "/tmp/claude/settings.json" };
    const claudeLeaf = createClaudeNativeSkillsLeaf(claudeInstallation, join(root, "claude"));
    if (claudeLeaf === undefined) throw new Error("expected grounded Claude leaf");
    const codex = createCodexPackageProjectionEffect({ installation: codexInstallation, home: join(root, "codex"), attachmentGeneration: 1 });
    const claude = createNativeSkillsPackageProjectionEffect({ installation: claudeInstallation, home: join(root, "claude"), leaf: claudeLeaf, attachmentGeneration: 3 });
    const base = createProjectionOnlyAgentAccess(codex, (command) => command.attachmentId === "claude-code" ? claude : codex);
    let retargetApplyCount = 0;
    // SAFETY: this fixture only narrows the private sealed authorization overload;
    // the public owner confirmation path remains unavailable by construction.
    const failing = { ...base, apply: (async (planId: string, authorization: SealedPackageAuthorizationV1) => {
      if (isSealedPackageAuthorization(authorization) && ++retargetApplyCount === 2) throw new Error("crash before old target removal");
      return base.apply(planId, authorization);
    }) as AgentAccess["apply"] };
    const packages = createLocalPackages({ database: owner.database, agentAccess: base, now: () => "2026-08-22T12:00:00.000Z" });
    const install = await packages.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///retarget-recovery" }, label: "Retarget recovery", license: "MIT", desiredState: "enabled" });
    if (install.status !== "ready") throw new Error("expected install plan");
    const first = await packages.apply(install.planId, createOwnerConfirmation({ planId: install.planId, planDigest: install.planDigest, decision: "approve", confirmationContext: "retarget-recovery", confirmedAt: "2026-08-22T12:00:01.000Z" }));
    if (first.status !== "applied") throw new Error("expected installed Package");
    const retargeting = createLocalPackages({ database: owner.database, agentAccess: failing, now: () => "2026-08-22T12:00:00.000Z" });
    const plan = await retargeting.prepare({ kind: "retarget", packageId: first.packageId, revision: first.revision, targetAttachmentId: "claude-code", targetAttachmentGeneration: 3 });
    if (plan.status !== "ready") throw new Error("expected retarget plan");
    const failed = await retargeting.apply(plan.planId, createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: "retarget-recovery", confirmedAt: "2026-08-22T12:00:02.000Z" }));
    expect(failed).toMatchObject({ status: "rejected", reason: "apply_failed" });
    expect(findPackageInstallation(owner.database, first.installationId)?.lifecycleState).toBe("recovery_required");
    expect(listPackageProjectionIntents(owner.database, first.installationId).find((intent) => intent.targetId === "codex")?.desiredState).toBe("absent");
    const recovery = await packages.prepare({ kind: "recover", packageId: first.packageId, revision: first.revision });
    if (recovery.status !== "ready") throw new Error("expected retarget recovery plan");
    const completed = await packages.apply(recovery.planId, createOwnerConfirmation({ planId: recovery.planId, planDigest: recovery.planDigest, decision: "approve", recoveryChoice: "complete_original_generation", confirmationContext: "retarget-recovery", confirmedAt: "2026-08-22T12:00:03.000Z" }));
    expect(completed).toMatchObject({ status: "applied", lifecycleState: "enabled", installationId: first.installationId });
    expect(() => readFileSync(join(root, "codex", "skills", "skill-portable", "SKILL.md"))).toThrow();
    expect(readFileSync(join(root, "claude", "skills", "skill-portable", "SKILL.md"), "utf8")).toBe(skillDocument("portable", "Retarget recovery"));
  });

  it("keeps the old revision anchor while an update requires same-generation recovery", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-update-recovery-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "portable"); mkdirSync(skillRoot); writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("portable", "Original"));
    const owner = openOwnerDatabase(join(root, "connect.sqlite")); cleanup.push(() => owner.close());
    const effect = createCodexPackageProjectionEffect({ installation: { agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.145.0", configPath: "/tmp/codex/config.toml", supported: true }, home: join(root, "codex"), attachmentGeneration: 1 });
    const base = createProjectionOnlyAgentAccess(effect);
    // SAFETY: this fixture supplies only sealed Package authorization to the
    // overload cast below; host confirmation is never passed here.
    const failAfterEffect = { ...base, apply: (async (planId: string, authorization: SealedPackageAuthorizationV1) => {
      if (isSealedPackageAuthorization(authorization) && authorization.packageRevision === 2) {
        await base.apply(planId, authorization);
        throw new Error("response lost after update effect");
      }
      return base.apply(planId, authorization);
    }) as AgentAccess["apply"] };
    const packages = createLocalPackages({ database: owner.database, agentAccess: base, now: () => "2026-08-22T12:00:00.000Z" });
    const install = await packages.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///update-recovery" }, label: "Portable", license: "MIT", desiredState: "enabled" });
    if (install.status !== "ready") throw new Error("expected install plan");
    const first = await packages.apply(install.planId, createOwnerConfirmation({ planId: install.planId, planDigest: install.planDigest, decision: "approve", confirmationContext: "update-recovery", confirmedAt: "2026-08-22T12:00:01.000Z" }));
    if (first.status !== "applied") throw new Error("expected installed Package");
    writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("portable", "Updated"));
    const updating = createLocalPackages({ database: owner.database, agentAccess: failAfterEffect, now: () => "2026-08-22T12:00:00.000Z" });
    const plan = await updating.prepare({ kind: "update", packageId: first.packageId, revision: first.revision, source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///update-recovery" }, label: "Portable v2", license: "MIT" });
    if (plan.status !== "ready") throw new Error("expected update plan");
    const failed = await updating.apply(plan.planId, createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: "update-recovery", confirmedAt: "2026-08-22T12:00:02.000Z" }));
    expect(failed).toMatchObject({ status: "rejected", reason: "apply_failed" });
    expect(findPackageInstallation(owner.database, first.installationId)).toMatchObject({ revision: 2, currentRevision: 1, generation: 2, lifecycleState: "recovery_required" });
    expect(listPackageProjectionIntents(owner.database, first.installationId)[0]).toMatchObject({ packageRevision: 2, inspectionState: "not_applied" });
    const recovery = await packages.prepare({ kind: "recover", packageId: first.packageId, revision: 2 });
    expect(recovery.status).toBe("ready");
    if (recovery.status !== "ready") throw new Error("expected same-generation recovery");
    const completed = await packages.apply(recovery.planId, createOwnerConfirmation({ planId: recovery.planId, planDigest: recovery.planDigest, decision: "approve", recoveryChoice: "rollback_original_generation", confirmationContext: "update-recovery", confirmedAt: "2026-08-22T12:00:03.000Z" }));
    expect(completed).toMatchObject({ status: "applied", revision: 1, installationId: first.installationId, lifecycleState: "enabled" });
    expect(readFileSync(join(root, "codex", "skills", "skill-portable", "SKILL.md"), "utf8")).toBe(skillDocument("portable", "Original"));
    expect(findPackageInstallation(owner.database, first.installationId)).toMatchObject({ revision: 1, currentRevision: undefined, generation: 2, lifecycleState: "enabled" });
  });

  it("only claims the grounded Codex 0.145.0 native Skills leaf", () => {
    const leaf = createCodexNativeSkillsLeaf({ agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.145.0", configPath: "/tmp/codex/config.toml", supported: true }, "/tmp/codex");
    expect(leaf?.discoveryRoot).toBe("/tmp/codex/skills");
    expect(leaf?.reload).toBe("new_process");
    expect(leaf?.invocation).toBe("agent_prompt");
    expect(leaf?.projectionPath("portable.example", "skill-portable")).toBe("/tmp/codex/skills/skill-portable/SKILL.md");
    expect(createCodexNativeSkillsLeaf({ agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.146.0", configPath: "/tmp/codex/config.toml", supported: true }, "/tmp/codex")).toBeUndefined();
  });

  it("refuses foreign byte-identical content and parent symlink targets", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-integrity-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "source"); mkdirSync(skillRoot); writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("source", "Same bytes"));
    const manifest = normalizeSkillDirectory({ rootPath: skillRoot, locator: "file:///integrity", packageId: "integrity.example", license: "MIT" });
    const installation = { agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.145.0", configPath: "/tmp/codex/config.toml", supported: true };
    const effect = createCodexPackageProjectionEffect({ installation, home: join(root, "codex"), attachmentGeneration: 1 });
    const target = join(root, "codex", "skills", "skill-source"); mkdirSync(target, { recursive: true }); writeFileSync(join(target, "SKILL.md"), skillDocument("source", "Same bytes"));
    await expect(effect.prepare(manifest, "foreign", 1)).rejects.toThrow(/foreign content/);
    rmSync(join(root, "codex"), { recursive: true, force: true });
    const realSkills = join(root, "real-skills"); mkdirSync(realSkills, { recursive: true }); mkdirSync(join(root, "codex")); symlinkSync(realSkills, join(root, "codex", "skills"));
    const symlinkPrepared = await effect.prepare(manifest, "symlink", 1);
    await expect(effect.apply(symlinkPrepared)).rejects.toThrow(/symlink/);
  });

  it("claims Claude Code's documented personal Skills leaf only in its proved version range", () => {
    const installation = { agentId: "claude-code", displayName: "Claude Code", binaryPath: "/usr/local/bin/claude", binaryVersion: "2.1.235", configPath: "/tmp/claude/settings.json", supported: true };
    const leaf = createClaudeNativeSkillsLeaf(installation, "/tmp/claude");
    expect(leaf?.discoveryRoot).toBe("/tmp/claude/skills");
    expect(leaf?.reload).toBe("live");
    expect(leaf?.projectionPath("portable.example", "skill-portable")).toBe("/tmp/claude/skills/skill-portable/SKILL.md");
    expect(createClaudeNativeSkillsLeaf({ ...installation, binaryVersion: "2.1.234" }, "/tmp/claude")).toBeUndefined();
    expect(createClaudeNativeSkillsLeaf({ ...installation, binaryVersion: "3.0.0" }, "/tmp/claude")).toBeUndefined();
    expect(createClaudeNativeSkillsLeaf({ ...installation, binaryVersion: "unknown" }, "/tmp/claude")).toBeUndefined();
  });

  it("claims Pi 0.80.3's compatible global Agent Skills leaf", () => {
    const installation = { agentId: "pi", displayName: "Pi", binaryPath: "/opt/homebrew/bin/pi", binaryVersion: "0.80.3", configPath: "/tmp/custom-pi-agent/models.json", supported: true };
    const leaf = createPiNativeSkillsLeaf(installation, "/tmp/shared-home");
    expect(leaf?.discoveryRoot).toBe("/tmp/shared-home/.agents/skills");
    expect(leaf?.reload).toBe("new_process");
    expect(leaf?.invocation).toBe("agent_prompt");
    expect(leaf?.projectionPath("portable.example", "skill-portable")).toBe("/tmp/shared-home/.agents/skills/skill-portable/SKILL.md");
    expect(createPiNativeSkillsLeaf({ ...installation, binaryVersion: "0.80.2" }, "/tmp/shared-home")).toBeUndefined();
    expect(createPiNativeSkillsLeaf({ ...installation, binaryVersion: "0.80.4" }, "/tmp/shared-home")).toBeUndefined();
    expect(createPiNativeSkillsLeaf({ ...installation, supported: false }, "/tmp/shared-home")).toBeUndefined();
  });

  it("claims OpenCode 1.14.50's compatible global Agent Skills leaf", () => {
    const installation = { agentId: "opencode", displayName: "OpenCode", binaryPath: "/opt/homebrew/bin/opencode", binaryVersion: "1.14.50", configPath: "/tmp/opencode/opencode.jsonc", supported: true };
    const leaf = createOpenCodeNativeSkillsLeaf(installation, "/tmp/opencode");
    expect(leaf?.discoveryRoot).toBe("/tmp/opencode/.agents/skills");
    expect(leaf?.reload).toBe("new_process");
    expect(leaf?.projectionPath("portable.example", "skill-portable")).toBe("/tmp/opencode/.agents/skills/skill-portable/SKILL.md");
    expect(createOpenCodeNativeSkillsLeaf({ ...installation, binaryVersion: "1.14.49" }, "/tmp/opencode")).toBeUndefined();
    expect(createOpenCodeNativeSkillsLeaf({ ...installation, binaryVersion: "1.14.51" }, "/tmp/opencode")).toBeUndefined();
  });

  it("projects a Pi Skill through the compatible shared Agent Skills root", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-pi-package-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "portable"); mkdirSync(skillRoot); writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("portable", "Portable Pi"));
    const installation = { agentId: "pi", displayName: "Pi", binaryPath: "/opt/homebrew/bin/pi", binaryVersion: "0.80.3", configPath: join(root, "pi-agent", "models.json"), supported: true };
    const leaf = createPiNativeSkillsLeaf(installation, root);
    if (leaf === undefined) throw new Error("expected Pi native Skills leaf");
    const effect = createNativeSkillsPackageProjectionEffect({ installation, home: join(root, "wrong-home"), attachmentGeneration: 2, leaf });
    const manifest = normalizeSkillDirectory({ rootPath: skillRoot, locator: "file:///pi", packageId: "portable.pi", license: "MIT" });
    const prepared = await effect.prepare(manifest, "install-pi", 1);
    const applied = await effect.apply(prepared);
    expect(applied.status).toBe("applied");
    expect(readFileSync(join(root, ".agents", "skills", "skill-portable", "SKILL.md"), "utf8")).toContain("# Portable Pi");
    expect(() => readFileSync(join(root, "wrong-home", "skills", "skill-portable", "SKILL.md"))).toThrow();
    expect(() => readFileSync(join(root, "pi-agent", "skills", "skill-portable", "SKILL.md"))).toThrow();
  });

  it("uses the same durable projection effect for Claude Skills", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-claude-package-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "portable"); mkdirSync(skillRoot); writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("portable", "Portable"));
    const manifest = normalizeSkillDirectory({ rootPath: skillRoot, locator: "file:///claude", packageId: "portable.claude", license: "MIT" });
    const installation = { agentId: "claude-code", displayName: "Claude Code", binaryPath: "/usr/local/bin/claude", binaryVersion: "2.1.235", configPath: "/tmp/claude/settings.json", supported: true };
    const leaf = createClaudeNativeSkillsLeaf(installation, join(root, "claude"));
    if (leaf === undefined) throw new Error("expected Claude native Skills leaf");
    const effect = createNativeSkillsPackageProjectionEffect({ installation, home: join(root, "claude"), attachmentGeneration: 2, leaf });
    const prepared = await effect.prepare(manifest, "install-claude", 1);
    const applied = await effect.apply(prepared);
    expect(applied.status).toBe("applied");
    expect(readFileSync(join(root, "claude", "skills", "skill-portable", "SKILL.md"), "utf8")).toContain("# Portable");
    expect(await effect.inspect?.(manifest, applied)).toEqual({ state: "settled_exact", observedDigest: applied.afterDigest });
    rmSync(join(root, "claude", "skills", "skill-portable", ".enclavis-connect-ownership.json"));
    expect(await effect.inspect?.(manifest, applied)).toMatchObject({ state: "conflict" });
    rmSync(join(root, "claude", "skills", "skill-portable"), { recursive: true, force: true });
    expect(await effect.inspect?.(manifest, applied)).toMatchObject({ state: "not_applied" });
  });

  it("reprojects from the durable snapshot after the source directory is gone", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-snapshot-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "portable"); mkdirSync(skillRoot); writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("portable", "Durable"));
    const owner = openOwnerDatabase(join(root, "connect.sqlite")); cleanup.push(() => owner.close());
    const effect = createCodexPackageProjectionEffect({ installation: { agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.145.0", configPath: "/tmp/codex/config.toml", supported: true }, home: join(root, "codex"), attachmentGeneration: 1 });
    const packages = createLocalPackages({ database: owner.database, agentAccess: createProjectionOnlyAgentAccess(effect), now: () => "2026-08-22T12:00:00.000Z" });
    const install = await packages.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///snapshot" }, label: "Durable", license: "MIT", desiredState: "enabled" });
    if (install.status !== "ready") throw new Error("expected install plan");
    const applied = await packages.apply(install.planId, createOwnerConfirmation({ planId: install.planId, planDigest: install.planDigest, decision: "approve", confirmationContext: "snapshot", confirmedAt: "2026-08-22T12:00:01.000Z" }));
    if (applied.status !== "applied") throw new Error("expected install result");
    expect(listPackageProjectionIntents(owner.database, applied.installationId)[0]).toMatchObject({ targetId: "codex", ownershipMarker: "enclavis-connect:package-projection:v1", inspectionState: "settled_exact", desiredState: "present" });
    rmSync(skillRoot, { recursive: true, force: true });
    const disable = await packages.prepare({ kind: "disable", packageId: applied.packageId, revision: applied.revision });
    if (disable.status !== "ready") throw new Error("expected disable plan");
    expect(await packages.apply(disable.planId, createOwnerConfirmation({ planId: disable.planId, planDigest: disable.planDigest, decision: "approve", confirmationContext: "snapshot", confirmedAt: "2026-08-22T12:00:02.000Z" }))).toMatchObject({ status: "applied", lifecycleState: "disabled" });
    expect(listPackageProjectionIntents(owner.database, applied.installationId)[0]?.inspectionState).toBe("settled_exact");
    const enable = await packages.prepare({ kind: "enable", packageId: applied.packageId, revision: applied.revision });
    if (enable.status !== "ready") throw new Error("expected enable plan");
    expect(await packages.apply(enable.planId, createOwnerConfirmation({ planId: enable.planId, planDigest: enable.planDigest, decision: "approve", confirmationContext: "snapshot", confirmedAt: "2026-08-22T12:00:03.000Z" }))).toMatchObject({ status: "applied", lifecycleState: "enabled" });
  });

  it("marks a missing target as not_applied during restart reconciliation", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-reconcile-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "portable"); mkdirSync(skillRoot); writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("portable", "Reconcile"));
    const owner = openOwnerDatabase(join(root, "connect.sqlite")); cleanup.push(() => owner.close());
    const effect = createCodexPackageProjectionEffect({ installation: { agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.145.0", configPath: "/tmp/codex/config.toml", supported: true }, home: join(root, "codex"), attachmentGeneration: 1 });
    const first = createLocalPackages({ database: owner.database, agentAccess: createProjectionOnlyAgentAccess(effect), now: () => "2026-08-22T12:00:00.000Z" });
    const plan = await first.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///reconcile" }, label: "Reconcile", license: "MIT", desiredState: "enabled" });
    if (plan.status !== "ready") throw new Error("expected install plan");
    const result = await first.apply(plan.planId, createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: "reconcile", confirmedAt: "2026-08-22T12:00:01.000Z" }));
    if (result.status !== "applied") throw new Error("expected install result");
    rmSync(join(root, "codex", "skills", "skill-portable"), { recursive: true, force: true });
    const restarted = createLocalPackages({ database: owner.database, agentAccess: createProjectionOnlyAgentAccess(effect), now: () => "2026-08-22T12:00:02.000Z" });
    await restarted.reconcile?.();
    expect(listPackageProjectionIntents(owner.database, result.installationId)[0]?.inspectionState).toBe("not_applied");
    expect(findPackageInstallation(owner.database, result.installationId)?.lifecycleState).toBe("recovery_required");
  });

  it("recovers the same generation by completing a post-write/pre-receipt target", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-recover-complete-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "portable"); mkdirSync(skillRoot); writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("portable", "Recover complete"));
    const owner = openOwnerDatabase(join(root, "connect.sqlite")); cleanup.push(() => owner.close());
    const effect = createCodexPackageProjectionEffect({ installation: { agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.145.0", configPath: "/tmp/codex/config.toml", supported: true }, home: join(root, "codex"), attachmentGeneration: 1 });
    const packages = createLocalPackages({ database: owner.database, agentAccess: createProjectionOnlyAgentAccess(effect), now: () => "2026-08-22T12:00:00.000Z" });
    const plan = await packages.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///recover-complete" }, label: "Recover", license: "MIT", desiredState: "enabled" });
    if (plan.status !== "ready") throw new Error("expected install plan");
    const result = await packages.apply(plan.planId, createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: "recover", confirmedAt: "2026-08-22T12:00:01.000Z" }));
    if (result.status !== "applied") throw new Error("expected installed Package");
    // Model the precise response-loss boundary: AgentAccess wrote and verified
    // the marker-bearing native object, but Package receipt settlement did not
    // reach SQLite before the process crashed.
    owner.database.prepare("UPDATE package_projection_receipts SET status = 'staged', receipt_digest = ? WHERE installation_id = ?").run("0".repeat(64), result.installationId);
    setPackageInstallationState(owner.database, result.installationId, "recovery_required", result.revision, "2026-08-22T12:00:02.000Z");
    const recovery = await packages.prepare({ kind: "recover", packageId: result.packageId, revision: result.revision });
    expect(recovery.status).toBe("ready");
    if (recovery.status !== "ready") throw new Error("expected recovery plan");
    expect(recovery.recoveryChoices).toEqual(["complete_original_generation", "rollback_original_generation"]);
    const completed = await packages.apply(recovery.planId, createOwnerConfirmation({ planId: recovery.planId, planDigest: recovery.planDigest, decision: "approve", recoveryChoice: "complete_original_generation", confirmationContext: "recover", confirmedAt: "2026-08-22T12:00:03.000Z" }));
    expect(completed).toMatchObject({ status: "applied", lifecycleState: "enabled", installationId: result.installationId });
    expect(findPackageInstallation(owner.database, result.installationId)?.generation).toBe(1);
    expect(listPackageProjectionReceipts(owner.database, result.installationId)[0]?.status).toBe("applied");
  });

  it("rolls back the same generation without deleting its durable receipt", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-recover-rollback-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "portable"); mkdirSync(skillRoot); writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("portable", "Recover rollback"));
    const owner = openOwnerDatabase(join(root, "connect.sqlite")); cleanup.push(() => owner.close());
    const effect = createCodexPackageProjectionEffect({ installation: { agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.145.0", configPath: "/tmp/codex/config.toml", supported: true }, home: join(root, "codex"), attachmentGeneration: 1 });
    const packages = createLocalPackages({ database: owner.database, agentAccess: createProjectionOnlyAgentAccess(effect), now: () => "2026-08-22T12:00:00.000Z" });
    const plan = await packages.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///recover-rollback" }, label: "Recover rollback", license: "MIT", desiredState: "enabled" });
    if (plan.status !== "ready") throw new Error("expected install plan");
    const result = await packages.apply(plan.planId, createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: "recover", confirmedAt: "2026-08-22T12:00:01.000Z" }));
    if (result.status !== "applied") throw new Error("expected installed Package");
    setPackageInstallationState(owner.database, result.installationId, "recovery_required", result.revision, "2026-08-22T12:00:02.000Z");
    const recovery = await packages.prepare({ kind: "recover", packageId: result.packageId, revision: result.revision });
    if (recovery.status !== "ready") throw new Error("expected recovery plan");
    const rolledBack = await packages.apply(recovery.planId, createOwnerConfirmation({ planId: recovery.planId, planDigest: recovery.planDigest, decision: "approve", recoveryChoice: "rollback_original_generation", confirmationContext: "recover", confirmedAt: "2026-08-22T12:00:03.000Z" }));
    expect(rolledBack).toMatchObject({ status: "applied", lifecycleState: "disabled", installationId: result.installationId });
    expect(findPackageInstallation(owner.database, result.installationId)?.generation).toBe(1);
    expect(listPackageProjectionReceipts(owner.database, result.installationId)[0]?.status).toBe("rolled_back");
    expect(() => readFileSync(join(root, "codex", "skills", "skill-recover-rollback", "SKILL.md"))).toThrow();
  });

  it("persists exact present preimage bytes and restores them after a restart", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-preimage-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const source = join(root, "source"); mkdirSync(source); writeFileSync(join(source, "SKILL.md"), skillDocument("source", "Original"));
    const owner = openOwnerDatabase(join(root, "connect.sqlite")); let ownerClosed = false; cleanup.push(() => { if (!ownerClosed) owner.close(); });
    const installation = { agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.145.0", configPath: "/tmp/codex/config.toml", supported: true };
    const effect = createCodexPackageProjectionEffect({ installation, home: join(root, "codex"), attachmentGeneration: 1 });
    const manifest = normalizeSkillDirectory({ rootPath: source, locator: "file:///preimage", packageId: "preimage.example", license: "MIT" });
    const first = await effect.prepare(manifest, "install-preimage", 1);
    await effect.apply(first);
    const originalMarker = readFileSync(join(first.targetRoot, ".enclavis-connect-ownership.json"), "utf8");
    const before = await effect.prepare(manifest, "install-preimage", 2);
    if (before.intent === undefined) throw new Error("expected durable rollback intent");
    writeFileSync(join(source, "SKILL.md"), skillDocument("source", "Replacement"));
    const replacement = normalizeSkillDirectory({ rootPath: source, locator: "file:///preimage", packageId: "preimage.example", license: "MIT" });
    const replacementPlan = await effect.prepare(replacement, "install-preimage", 1);
    await effect.apply(replacementPlan);
    expect(readFileSync(join(before.targetRoot, "SKILL.md"), "utf8")).toBe(skillDocument("source", "Replacement"));
    // Store the exact artifact in the existing Package intent store, then
    // reopen that store to model the crash/restart boundary.
    const dbPath = join(root, "connect.sqlite");
    stagePackageInstallation(owner.database, { installationId: "install-preimage", packageId: manifest.packageId, revision: manifest.revision, generation: 1, desiredState: "enabled" }, "2026-08-22T12:00:00.000Z");
    const rollbackIntent = { installationId: "install-preimage", packageId: manifest.packageId, packageRevision: manifest.revision, installationGeneration: 1, targetId: "codex", contributionId: manifest.contributions[0]?.contributionId ?? "skill:preimage", ownershipMarker: "enclavis-connect:package-projection:v1", desiredState: "present" as const, expectedDigest: before.receipt.afterDigest, inspectionState: "settled_exact" as const, ...before.intent };
    upsertPackageProjectionIntent(owner.database, rollbackIntent, "2026-08-22T12:00:00.000Z");
    const storedReference = before.intent.rollbackArtifact.reference;
    const storedBytes = before.intent.rollbackArtifact.files.map((file) => file.bytesBase64);
    owner.close(); ownerClosed = true;
    const restarted = openOwnerDatabase(dbPath);
    const stored = listPackageProjectionIntents(restarted.database, "install-preimage")[0];
    expect(stored?.rollbackArtifact.reference).toBe(storedReference);
    expect(stored?.rollbackArtifact.files.map((file) => file.bytesBase64)).toEqual(storedBytes);
    restarted.close();
    const restoredPlan = await effect.prepare(manifest, "install-preimage", 1, undefined, stored?.rollbackArtifact);
    const restored = await effect.apply(restoredPlan);
    expect(restored.status).toBe("applied");
    expect(readFileSync(join(before.targetRoot, "SKILL.md"), "utf8")).toBe(skillDocument("source", "Original"));
    expect(readFileSync(join(before.targetRoot, ".enclavis-connect-ownership.json"), "utf8")).toBe(originalMarker);
  });

  it("refuses approval when the reviewed Skill source changes", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-drift-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "skill"); mkdirSync(skillRoot);
    const owner = openOwnerDatabase(join(root, "connect.sqlite")); cleanup.push(() => owner.close());
    writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("skill", "Original"));
    const packages = createLocalPackages({ database: owner.database, agentAccess: createUnavailableAgentAccess(), now: () => "2026-08-22T12:00:00.000Z" });
    const plan = await packages.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///drift" }, label: "Drift", license: "MIT", desiredState: "enabled" });
    if (plan.status !== "ready") throw new Error("expected a ready Package plan");
    writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("skill", "Changed"));
    const result = await packages.apply(plan.planId, createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: "package-drift-test", confirmedAt: "2026-08-22T12:00:01.000Z" }));
    expect(result).toEqual({ schema: "PackageResultV1", status: "rejected", planId: plan.planId, reason: "source_changed" });
  });

  it("never reports enabled when the native projection write fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-fail-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "portable"); mkdirSync(skillRoot); writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("portable", "Failing projection"));
    const owner = openOwnerDatabase(join(root, "connect.sqlite")); cleanup.push(() => owner.close());
    const effect: PackageProjectionEffectV1 = {
      prepare: async (manifest, installationId, installationGeneration) => ({
        receipt: { packageId: manifest.packageId, packageRevision: manifest.revision, installationGeneration, installationId, attachmentId: "codex", attachmentGeneration: 1, contributionId: "skill-failing", beforeDigest: digest("before"), afterDigest: digest("after"), rollbackDigest: digest("before") },
        files: [], beforeFiles: [], targetRoot: join(root, "codex", "skills", "skill-failing"),
      }),
      apply: async () => { throw new Error("simulated native write failure"); },
      rollback: async () => "rolled_back",
    };
    const packages = createLocalPackages({ database: owner.database, agentAccess: createProjectionOnlyAgentAccess(effect), now: () => "2026-08-22T12:00:00.000Z" });
    const plan = await packages.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///fail" }, label: "Failing", license: "MIT", desiredState: "enabled" });
    if (plan.status !== "ready") throw new Error("expected a ready Package plan");
    const result = await packages.apply(plan.planId, createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: "package-failure-test", confirmedAt: "2026-08-22T12:00:01.000Z" }));
    expect(result.status).toBe("rejected");
    if (result.status !== "rejected") throw new Error("expected a rejected Package");
    const installation = listPackageInstallations(owner.database)[0];
    expect(installation?.lifecycleState).toBe("failed");
    expect(listPackageProjectionReceipts(owner.database, installation?.installationId ?? "")[0]?.status).toBe("rolled_back");
  });

  it("disables and uninstalls through an owner-approved removal without touching a user skill", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-remove-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "portable"); mkdirSync(skillRoot); writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("portable", "Removable"));
    const owner = openOwnerDatabase(join(root, "connect.sqlite")); cleanup.push(() => owner.close());
    const effect = createCodexPackageProjectionEffect({ installation: { agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.145.0", configPath: "/tmp/codex/config.toml", supported: true }, home: join(root, "codex"), attachmentGeneration: 1 });
    const packages = createLocalPackages({ database: owner.database, agentAccess: createProjectionOnlyAgentAccess(effect), now: () => "2026-08-22T12:00:00.000Z" });
    const install = await packages.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///remove" }, label: "Removable", license: "MIT", desiredState: "enabled" });
    if (install.status !== "ready") throw new Error("expected install plan");
    const applied = await packages.apply(install.planId, createOwnerConfirmation({ planId: install.planId, planDigest: install.planDigest, decision: "approve", confirmationContext: "package-remove-test", confirmedAt: "2026-08-22T12:00:01.000Z" }));
    if (applied.status !== "applied") throw new Error("expected install result");
    const target = join(root, "codex", "skills", "skill-portable");
    expect(readFileSync(join(target, "SKILL.md"), "utf8")).toBe(skillDocument("portable", "Removable"));

    const denied = await packages.prepare({ kind: "disable", packageId: applied.packageId, revision: applied.revision });
    if (denied.status !== "ready") throw new Error("expected disable plan");
    expect(await packages.apply(denied.planId, createOwnerConfirmation({ planId: denied.planId, planDigest: denied.planDigest, decision: "deny", confirmationContext: "package-remove-test", confirmedAt: "2026-08-22T12:00:02.000Z" }))).toMatchObject({ status: "rejected", reason: "owner_denied" });
    expect(readFileSync(join(target, "SKILL.md"), "utf8")).toBe(skillDocument("portable", "Removable"));

    const disable = await packages.prepare({ kind: "disable", packageId: applied.packageId, revision: applied.revision });
    if (disable.status !== "ready") throw new Error("expected second disable plan");
    expect((await packages.apply(disable.planId, createOwnerConfirmation({ planId: disable.planId, planDigest: disable.planDigest, decision: "approve", confirmationContext: "package-remove-test", confirmedAt: "2026-08-22T12:00:03.000Z" })))).toMatchObject({ status: "applied", lifecycleState: "disabled" });
    expect(() => readFileSync(join(target, "SKILL.md"))).toThrow();
    expect(listPackageProjectionReceipts(owner.database, applied.installationId)[0]?.status).toBe("removed");

    const enable = await packages.prepare({ kind: "enable", packageId: applied.packageId, revision: applied.revision });
    if (enable.status !== "ready") throw new Error("expected enable plan");
    expect((await packages.apply(enable.planId, createOwnerConfirmation({ planId: enable.planId, planDigest: enable.planDigest, decision: "approve", confirmationContext: "package-remove-test", confirmedAt: "2026-08-22T12:00:04.000Z" })))).toMatchObject({ status: "applied", lifecycleState: "enabled" });
    expect(readFileSync(join(target, "SKILL.md"), "utf8")).toBe(skillDocument("portable", "Removable"));

    writeFileSync(join(target, "user.md"), "owner content\n");
    const uninstall = await packages.prepare({ kind: "uninstall", packageId: applied.packageId, revision: applied.revision });
    if (uninstall.status !== "ready") throw new Error("expected uninstall plan");
    expect(await packages.apply(uninstall.planId, createOwnerConfirmation({ planId: uninstall.planId, planDigest: uninstall.planDigest, decision: "approve", confirmationContext: "package-remove-test", confirmedAt: "2026-08-22T12:00:05.000Z" }))).toMatchObject({ status: "rejected", reason: "apply_failed" });
    expect(readFileSync(join(target, "user.md"), "utf8")).toBe("owner content\n");
    expect(listPackageInstallations(owner.database)[0]?.lifecycleState).not.toBe("uninstalled");
  });

  it("uninstalls a disabled Package without issuing a second native removal", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-disabled-uninstall-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "portable"); mkdirSync(skillRoot); writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("portable", "Disabled cleanup"));
    const owner = openOwnerDatabase(join(root, "connect.sqlite")); cleanup.push(() => owner.close());
    const effect = createCodexPackageProjectionEffect({ installation: { agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.145.0", configPath: "/tmp/codex/config.toml", supported: true }, home: join(root, "codex"), attachmentGeneration: 1 });
    const packages = createLocalPackages({ database: owner.database, agentAccess: createProjectionOnlyAgentAccess(effect), now: () => "2026-08-22T12:00:00.000Z" });
    const install = await packages.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///disabled-uninstall" }, label: "Disabled cleanup", license: "MIT", desiredState: "enabled" });
    if (install.status !== "ready") throw new Error("expected install plan");
    const installed = await packages.apply(install.planId, createOwnerConfirmation({ planId: install.planId, planDigest: install.planDigest, decision: "approve", confirmationContext: "disabled-uninstall", confirmedAt: "2026-08-22T12:00:01.000Z" }));
    if (installed.status !== "applied") throw new Error("expected installed Package");
    const disable = await packages.prepare({ kind: "disable", packageId: installed.packageId, revision: installed.revision });
    if (disable.status !== "ready") throw new Error("expected disable plan");
    expect(await packages.apply(disable.planId, createOwnerConfirmation({ planId: disable.planId, planDigest: disable.planDigest, decision: "approve", confirmationContext: "disabled-uninstall", confirmedAt: "2026-08-22T12:00:02.000Z" }))).toMatchObject({ status: "applied", lifecycleState: "disabled" });
    const target = join(root, "codex", "skills", "skill-portable"); mkdirSync(target, { recursive: true }); writeFileSync(join(target, "user.md"), "user-owned after disable\n");
    const uninstall = await packages.prepare({ kind: "uninstall", packageId: installed.packageId, revision: installed.revision });
    if (uninstall.status !== "ready") throw new Error("expected uninstall plan");
    expect(await packages.apply(uninstall.planId, createOwnerConfirmation({ planId: uninstall.planId, planDigest: uninstall.planDigest, decision: "approve", confirmationContext: "disabled-uninstall", confirmedAt: "2026-08-22T12:00:03.000Z" }))).toMatchObject({ status: "applied", lifecycleState: "uninstalled" });
    expect(readFileSync(join(target, "user.md"), "utf8")).toBe("user-owned after disable\n");
    expect(listPackageInstallations(owner.database)).toEqual([]);
    expect(findPackageRevision(owner.database, installed.packageId, installed.revision)).toBeUndefined();
    expect(listPackageProjectionReceipts(owner.database, installed.installationId)).toEqual([]);
    expect(listPackageProjectionIntents(owner.database, installed.installationId)).toEqual([]);
  });

  it("updates a Package against the current attachment generation", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-current-attachment-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "portable"); mkdirSync(skillRoot); writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("portable", "Current attachment"));
    const owner = openOwnerDatabase(join(root, "connect.sqlite")); cleanup.push(() => owner.close());
    const effect = createCodexPackageProjectionEffect({ installation: { agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.145.0", configPath: "/tmp/codex/config.toml", supported: true }, home: join(root, "codex"), attachmentGeneration: 1 });
    const baseAccess = createProjectionOnlyAgentAccess(effect);
    let attachmentGeneration = 1;
    const prepared: SealedPackageProjectionCommandV1[] = [];
    const access: AgentAccess = {
      ...baseAccess,
      packageProjectionTargets: async () => [{ attachmentId: "codex", attachmentGeneration, consumerAttachmentGenerations: [{ attachmentId: "codex", generation: attachmentGeneration }] }],
      // SAFETY: this fixture records only sealed Package commands, then forwards the same runtime union to its proven private-brand dispatcher.
      prepare: (async (command) => {
        if (isSealedPackageProjectionCommand(command)) prepared.push(command);
        // SAFETY: the fixture's dispatcher accepts this overloaded AgentAccess command union at runtime.
        return baseAccess.prepare(command as never);
      }) as AgentAccess["prepare"],
    };
    const packages = createLocalPackages({ database: owner.database, agentAccess: access, now: () => "2026-08-22T12:00:00.000Z" });
    const install = await packages.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///current-attachment" }, label: "Current attachment", license: "MIT", desiredState: "enabled" });
    if (install.status !== "ready") throw new Error("expected install plan");
    const installed = await packages.apply(install.planId, createOwnerConfirmation({ planId: install.planId, planDigest: install.planDigest, decision: "approve", confirmationContext: "current-attachment", confirmedAt: "2026-08-22T12:00:01.000Z" }));
    if (installed.status !== "applied") throw new Error("expected installed Package");
    attachmentGeneration = 2;
    writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("portable", "Current attachment revision two"));
    const update = await packages.prepare({ kind: "update", packageId: installed.packageId, revision: installed.revision, source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///current-attachment" }, label: "Current attachment v2", license: "MIT" });
    if (update.status !== "ready") throw new Error("expected update plan");
    expect(await packages.apply(update.planId, createOwnerConfirmation({ planId: update.planId, planDigest: update.planDigest, decision: "approve", confirmationContext: "current-attachment", confirmedAt: "2026-08-22T12:00:02.000Z" }))).toMatchObject({ status: "applied", revision: 2 });
    expect(prepared.filter((command) => command.packageRevision === 2 && command.kind === "install_package_fragment").map((command) => command.attachmentGeneration)).toEqual([2]);
  });
});
