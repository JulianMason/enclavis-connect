import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { createLocalPackages } from "../../packages/connect/src/packages/local-owner.js";
import { normalizeSkillDirectory } from "../../packages/connect/src/packages/skill-normalizer.js";
import { createOwnerConfirmation } from "../../packages/connect/src/contracts/validation.js";
import { canonicalProjectionTarget, isSealedPackageProjectionCommand, packageReceiptDigest, type SealedPackageProjectionCommandV1 } from "../../packages/connect/src/internal/agents/package-projection.js";
import { canonicalJson } from "../../packages/connect/src/internal/canonical-json.js";
import type { PackageManifestV1 } from "../../packages/connect/src/contracts/types.js";
import { createClaudeNativeSkillsLeaf, createCodexNativeSkillsLeaf, createOpenCodeNativeSkillsLeaf, createPiNativeSkillsLeaf } from "../../packages/connect/src/internal/agents/native-skills.js";
import { createNativeSkillsPackageProjectionEffect, createCodexPackageProjectionEffect, isSealedPackageAuthorization, type PackageProjectionEffectV1, type SealedPackageAuthorizationV1 } from "../../packages/connect/src/internal/agents/package-projection.js";
import type { AgentAccess } from "../../packages/connect/src/agent-access/index.js";
import { nativeProjectionHome } from "../../packages/connect/src/agent-access/agent-access-primitives.js";
import { findPackageInstallation, findPackageRevision, listPackageInstallations, listPackageProjectionIntents, listPackageProjectionReceipts, movePackageInstallation, settlePackageProjectionReceipt, stagePackageInstallation, stagePackageProjectionReceipt, upsertPackageProjectionIntent } from "../../packages/connect/src/internal/persistence/package-store.js";
import { createProjectionOnlyAgentAccess, createUnavailableAgentAccess } from "./support/package-agent-access.js";
import { createPiAdapter } from "../../packages/connect/src/internal/agents/adapters/pi.js";
import { writeFakeBinary } from "../support/fake-binary.js";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const undo of cleanup.splice(0).reverse()) undo(); });
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const skillDocument = (name: string, body: string): string => `---\nname: ${name}\ndescription: ${body}\n---\n# ${body}\n`;

describe("C2 Package and native projection foundation", () => {
  it("keeps native Pi and OpenCode projections inside their selected profile", () => {
    expect(nativeProjectionHome("pi", "/tmp/fixture-home/.pi/agent/models.json")).toBe("/tmp/fixture-home");
    expect(nativeProjectionHome("pi", "/tmp/connect-data/agent-homes/pi/models.json")).toBe("/tmp/connect-data/agent-homes");
    expect(nativeProjectionHome("opencode", "/tmp/fixture-home/.config/opencode/opencode.jsonc")).toBe("/tmp/fixture-home");
    expect(nativeProjectionHome("opencode", "/tmp/connect-data/agent-homes/opencode.json")).toBe("/tmp/connect-data/agent-homes");
  });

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

  it.skipIf(process.platform === "win32")("preserves reviewed executable helper mode through projection and refuses mode drift (POSIX executable bit, so not on Windows)", async () => {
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
    expect(statSync(join(root, "codex", "skills", "exec", "helper.sh")).mode & 0o111).not.toBe(0);
    expect(statSync(join(root, "codex", "skills", "exec", "SKILL.md")).mode & 0o111).toBe(0);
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
    expect(readFileSync(join(root, "codex", "skills", "example", "SKILL.md"), "utf8")).toBe(skillDocument("example", "Claude skill"));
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
    expect(readFileSync(join(root, "codex", "skills", "portable", "SKILL.md"), "utf8")).toBe(skillDocument("portable", "Portable skill"));
    const beforeDigest = digest("native-before"); const afterDigest = digest("native-after"); const rollbackDigest = digest("native-rollback");
    const unsigned = { packageId: result.packageId, packageRevision: result.revision, installationGeneration: installation?.generation ?? 1, installationId: result.installationId, attachmentId: "codex", attachmentGeneration: 4, contributionId: "skill:portable", beforeDigest, afterDigest, rollbackDigest } as const;
    stagePackageProjectionReceipt(owner.database, unsigned, "2026-08-22T12:00:02.000Z");
    const receiptDigest = packageReceiptDigest({ ...unsigned, status: "applied" });
    settlePackageProjectionReceipt(owner.database, { installationId: result.installationId, attachmentId: "codex", contributionId: "skill:portable", status: "applied", receiptDigest }, "2026-08-22T12:00:03.000Z");
    expect(listPackageProjectionReceipts(owner.database, result.installationId)[0]?.status).toBe("applied");
    movePackageInstallation(owner.database, "hold", result.installationId, "recovery_required", result.revision, "2026-08-22T12:00:04.000Z");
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
    expect(readFileSync(join(root, "codex", "skills", "portable", "SKILL.md"), "utf8")).toBe(skillDocument("portable", "Updated"));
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

  it("rejects an enabled install when no eligible projection target exists", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-no-target-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "portable"); mkdirSync(skillRoot); writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("portable", "No target"));
    const owner = openOwnerDatabase(join(root, "connect.sqlite")); cleanup.push(() => owner.close());
    let targetQueries = 0;
    const unavailable = createUnavailableAgentAccess();
    const access: AgentAccess = { ...unavailable, packageProjectionTargets: async () => { targetQueries += 1; return []; } };
    const packages = createLocalPackages({ database: owner.database, agentAccess: access, now: () => "2026-08-22T12:00:00.000Z" });
    const strictPackages = createLocalPackages({ database: owner.database, agentAccess: unavailable, now: () => "2026-08-22T12:00:00.000Z" });
    await expect(strictPackages.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///no-provider" }, label: "No provider", license: "MIT", desiredState: "enabled" })).resolves.toMatchObject({ status: "rejected", reason: "conflict" });
    await expect(packages.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///no-target" }, label: "No target", license: "MIT", desiredState: "enabled" })).resolves.toMatchObject({ status: "rejected", reason: "conflict" });
    const disabledPlan = await packages.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///no-target" }, label: "No target", license: "MIT", desiredState: "disabled" });
    if (disabledPlan.status !== "ready") throw new Error("expected disabled no-target plan");
    const disabled = await packages.apply(disabledPlan.planId, createOwnerConfirmation({ planId: disabledPlan.planId, planDigest: disabledPlan.planDigest, decision: "approve", confirmationContext: "no-target", confirmedAt: "2026-08-22T12:00:01.000Z" }));
    if (disabled.status !== "applied") throw new Error("expected disabled no-target install");
    await expect(packages.prepare({ kind: "enable", packageId: disabled.packageId, revision: disabled.revision })).resolves.toMatchObject({ status: "rejected", reason: "conflict" });
    expect(targetQueries).toBe(2);
    expect(listPackageInstallations(owner.database)).toHaveLength(1);
    expect(listPackageProjectionReceipts(owner.database, disabled.installationId)).toEqual([]);
  });

  it("keeps a disabled install valid without projection targets", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-disabled-no-target-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "portable"); mkdirSync(skillRoot); writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("portable", "Disabled no target"));
    const owner = openOwnerDatabase(join(root, "connect.sqlite")); cleanup.push(() => owner.close());
    let targetQueries = 0;
    const unavailable = createUnavailableAgentAccess();
    const access: AgentAccess = { ...unavailable, packageProjectionTargets: async () => { targetQueries += 1; return []; } };
    const packages = createLocalPackages({ database: owner.database, agentAccess: access, now: () => "2026-08-22T12:00:00.000Z" });
    const plan = await packages.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///disabled-no-target" }, label: "Disabled no target", license: "MIT", desiredState: "disabled" });
    if (plan.status !== "ready") throw new Error("expected disabled install plan");
    const result = await packages.apply(plan.planId, createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: "disabled-no-target", confirmedAt: "2026-08-22T12:00:01.000Z" }));
    expect(result).toMatchObject({ status: "applied", lifecycleState: "disabled" });
    expect(targetQueries).toBe(0);
    expect(listPackageProjectionReceipts(owner.database, result.status === "applied" ? result.installationId : "missing")).toEqual([]);
  });

  it("rejects a frozen projection target generation before durable staging", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-target-drift-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "portable"); mkdirSync(skillRoot); writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("portable", "Target drift"));
    const owner = openOwnerDatabase(join(root, "connect.sqlite")); cleanup.push(() => owner.close());
    const effect = createCodexPackageProjectionEffect({ installation: { agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.145.0", configPath: "/tmp/codex/config.toml", supported: true }, home: join(root, "codex"), attachmentGeneration: 1 });
    const baseAccess = createProjectionOnlyAgentAccess(effect);
    let attachmentGeneration = 1;
    const access: AgentAccess = { ...baseAccess, packageProjectionTargets: async () => [{ attachmentId: "codex", attachmentGeneration, consumerAttachmentGenerations: [{ attachmentId: "codex", generation: attachmentGeneration }] }] };
    const packages = createLocalPackages({ database: owner.database, agentAccess: access, now: () => "2026-08-22T12:00:00.000Z" });
    const plan = await packages.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///target-drift" }, label: "Target drift", license: "MIT", desiredState: "enabled" });
    if (plan.status !== "ready") throw new Error("expected target-drift install plan");
    expect(plan.projectionTargets).toMatchObject([{ contributionId: "skill-portable", attachmentId: "codex", attachmentGeneration: 1 }]);
    attachmentGeneration = 2;
    const result = await packages.apply(plan.planId, createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: "target-drift", confirmedAt: "2026-08-22T12:00:01.000Z" }));
    expect(result).toMatchObject({ status: "rejected", reason: "generation_conflict" });
    expect(listPackageInstallations(owner.database)).toEqual([]);
    expect(listPackageProjectionReceipts(owner.database, "missing")).toEqual([]);
  });

  it("projects every Skill contribution from a Codex plugin", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-multi-skill-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const pluginRoot = join(root, "plugin"); mkdirSync(join(pluginRoot, ".codex-plugin"), { recursive: true });
    mkdirSync(join(pluginRoot, "skills", "first"), { recursive: true }); mkdirSync(join(pluginRoot, "skills", "second"), { recursive: true });
    writeFileSync(join(pluginRoot, ".codex-plugin", "plugin.json"), JSON.stringify({ name: "multi", license: "MIT" }));
    writeFileSync(join(pluginRoot, "skills", "first", "SKILL.md"), skillDocument("first", "First plugin skill"));
    writeFileSync(join(pluginRoot, "skills", "second", "SKILL.md"), skillDocument("second", "Second plugin skill"));
    const owner = openOwnerDatabase(join(root, "connect.sqlite")); cleanup.push(() => owner.close());
    const preparedCommands: SealedPackageProjectionCommandV1[] = [];
    const appliedContributions = new Set<string>();
    const effectFor = (contributionId: string): PackageProjectionEffectV1 => {
      const prepare = async (manifest: PackageManifestV1, installationId: string, installationGeneration: number) => {
        const receipt = { packageId: manifest.packageId, packageRevision: manifest.revision, installationGeneration, installationId, attachmentId: "codex", attachmentGeneration: 1, contributionId, beforeDigest: digest(`before:${contributionId}`), afterDigest: digest(`after:${contributionId}`), rollbackDigest: digest(`rollback:${contributionId}`) };
        const targetRoot = join(root, "native", contributionId);
        const rollbackArtifact = { schema: "ProjectionRollbackArtifactV1" as const, reference: digest(canonicalJson({ state: "present", files: [] }) ?? ""), state: "present" as const, files: [] };
        return { receipt, files: [], beforeFiles: [], targetRoot, operation: "install" as const, intent: { schema: "ProjectionIntentV1" as const, effectIdentity: digest(JSON.stringify(receipt)), canonicalTarget: canonicalProjectionTarget(targetRoot), preimageDigest: receipt.beforeDigest, preimageState: "present" as const, desiredDigest: receipt.afterDigest, rollbackReference: receipt.rollbackDigest, rollbackArtifact, consumerAttachmentGenerations: [{ attachmentId: "codex", generation: 1 }] } };
      };
      return {
        prepare,
        prepareRemoval: async (manifest, installationId, installationGeneration) => {
          const prepared = await prepare(manifest, installationId, installationGeneration);
          const previousReceipt = { ...prepared.receipt, installationGeneration: Math.max(1, installationGeneration - 1) };
          return { ...prepared, operation: "remove" as const, intent: { ...prepared.intent, effectIdentity: digest(JSON.stringify(previousReceipt)) } };
        },
        apply: async (prepared) => {
          const key = `${prepared.receipt.packageRevision}\u0000${contributionId}`;
          if (prepared.operation === "remove") appliedContributions.delete(key); else appliedContributions.add(key);
          const status = prepared.operation === "remove" ? "removed" as const : "applied" as const;
          return { ...prepared.receipt, status, receiptDigest: packageReceiptDigest({ ...prepared.receipt, status }) };
        },
        inspect: async (_manifest, receipt) => ({ observedDigest: receipt.afterDigest, state: receipt.status === "removed" ? appliedContributions.has(`${receipt.packageRevision}\u0000${contributionId}`) ? "conflict" : "settled_exact" : receipt.status === "applied" ? appliedContributions.has(`${receipt.packageRevision}\u0000${contributionId}`) ? "settled_exact" : "not_applied" : "not_applied" }),
        rollback: async () => "rolled_back",
      };
    };
    const effects = new Map<string, PackageProjectionEffectV1>();
    const baseAccess = createProjectionOnlyAgentAccess(effectFor("unused"), (command) => effects.get(command.contributionId) ?? effectFor(command.contributionId));
    const access: AgentAccess = {
      ...baseAccess,
      packageProjectionTargets: async () => [{ attachmentId: "codex", attachmentGeneration: 1, consumerAttachmentGenerations: [{ attachmentId: "codex", generation: 1 }] }],
      // SAFETY: this fixture records only branded Package commands and forwards the same private-brand overload.
      prepare: (async (command) => {
        if (isSealedPackageProjectionCommand(command)) preparedCommands.push(command);
        // SAFETY: the sealed-command guard above proves this is the private overload accepted by the fixture.
        return baseAccess.prepare(command as never);
      }) as AgentAccess["prepare"],
    };
    let projectionApplyCount = 0;
    let failAtApply: number | undefined;
    // SAFETY: the sealed authorization guard below proves this fixture only narrows the private apply overload.
    access.apply = (async (planId: string, authorization: SealedPackageAuthorizationV1) => {
      if (isSealedPackageAuthorization(authorization)) {
        projectionApplyCount += 1;
        if (failAtApply === projectionApplyCount) throw new Error("bounded projection fault");
      }
      return baseAccess.apply(planId, authorization);
    }) as AgentAccess["apply"];
    const packages = createLocalPackages({ database: owner.database, agentAccess: access, now: () => "2026-08-22T12:00:00.000Z" });
    const plan = await packages.prepare({ kind: "install", source: { kind: "codex_plugin_directory", rootPath: pluginRoot, locator: "file:///multi" }, label: "Multi", license: "MIT", desiredState: "enabled" });
    if (plan.status !== "ready") throw new Error("expected multi-Skill plugin plan");
    const contributions = plan.manifest.contributions.filter((entry): entry is Extract<typeof entry, { readonly kind: "skill" }> => entry.kind === "skill");
    expect(contributions).toHaveLength(2);
    for (const contribution of contributions) effects.set(contribution.contributionId, effectFor(contribution.contributionId));
    const result = await packages.apply(plan.planId, createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: "multi-skill", confirmedAt: "2026-08-22T12:00:01.000Z" }));
    expect(result).toMatchObject({ status: "applied", lifecycleState: "enabled" });
    expect(preparedCommands.filter((command) => command.kind === "install_package_fragment").map((command) => command.contributionId).sort()).toEqual(contributions.map((contribution) => contribution.contributionId).sort());
    const initialPreparedCommandCount = preparedCommands.length;
    if (result.status === "applied") {
      expect(listPackageProjectionReceipts(owner.database, result.installationId).map((receipt) => receipt.contributionId).sort()).toEqual(contributions.map((contribution) => contribution.contributionId).sort());
      expect(listPackageProjectionIntents(owner.database, result.installationId).map((intent) => intent.contributionId).sort()).toEqual(contributions.map((contribution) => contribution.contributionId).sort());
      writeFileSync(join(pluginRoot, "skills", "first", "SKILL.md"), skillDocument("first", "First plugin skill updated"));
      rmSync(join(pluginRoot, "skills", "second"), { recursive: true, force: true });
      mkdirSync(join(pluginRoot, "skills", "third"), { recursive: true });
      writeFileSync(join(pluginRoot, "skills", "third", "SKILL.md"), skillDocument("third", "Third plugin skill"));
      const update = await packages.prepare({ kind: "update", packageId: result.packageId, revision: result.revision, source: { kind: "codex_plugin_directory", rootPath: pluginRoot, locator: "file:///multi" }, label: "Multi updated", license: "MIT" });
      if (update.status !== "ready") throw new Error("expected multi-Skill update plan");
      const updatedContributions = update.manifest.contributions.filter((entry): entry is Extract<typeof entry, { readonly kind: "skill" }> => entry.kind === "skill");
      expect(updatedContributions.map((contribution) => contribution.name).sort()).toEqual(["first", "third"]);
      effects.set("skill-third", effectFor("skill-third"));
      const updated = await packages.apply(update.planId, createOwnerConfirmation({ planId: update.planId, planDigest: update.planDigest, decision: "approve", confirmationContext: "multi-skill-update", confirmedAt: "2026-08-22T12:00:02.000Z" }));
      expect(updated).toMatchObject({ status: "applied", lifecycleState: "enabled", revision: 2 });
      expect(preparedCommands.slice(initialPreparedCommandCount).map((command) => `${command.kind}:${command.contributionId}`).sort()).toEqual(["inspect_package_fragment:skill-first", "inspect_package_fragment:skill-first", "inspect_package_fragment:skill-second", "inspect_package_fragment:skill-second", "install_package_fragment:skill-first", "install_package_fragment:skill-third", "remove_package_fragment:skill-second"].sort());
      if (updated.status !== "applied") throw new Error("expected updated multi-Skill Package");
      expect(listPackageProjectionReceipts(owner.database, updated.installationId).map((receipt) => [receipt.contributionId, receipt.status]).sort()).toEqual([["skill-first", "applied"], ["skill-second", "removed"], ["skill-third", "applied"]]);
      expect(listPackageProjectionIntents(owner.database, updated.installationId).map((intent) => [intent.contributionId, intent.desiredState]).sort()).toEqual([["skill-first", "present"], ["skill-second", "absent"], ["skill-third", "present"]]);
      const disable = await packages.prepare({ kind: "disable", packageId: updated.packageId, revision: updated.revision });
      if (disable.status !== "ready") throw new Error("expected multi-Skill disable plan");
      failAtApply = projectionApplyCount + 2;
      const failedDisable = await packages.apply(disable.planId, createOwnerConfirmation({ planId: disable.planId, planDigest: disable.planDigest, decision: "approve", confirmationContext: "multi-skill-disable", confirmedAt: "2026-08-22T12:00:02.000Z" }));
      expect(failedDisable).toMatchObject({ status: "rejected", reason: "apply_failed" });
      expect(listPackageProjectionReceipts(owner.database, updated.installationId).filter((receipt) => receipt.status === "removed")).toHaveLength(2);
      expect(listPackageProjectionIntents(owner.database, updated.installationId).every((intent) => intent.desiredState === "absent")).toBe(true);
      failAtApply = undefined;
      const disableRecovery = await packages.prepare({ kind: "recover", packageId: updated.packageId, revision: updated.revision });
      if (disableRecovery.status !== "ready") throw new Error("expected multi-Skill disable recovery plan");
      expect(await packages.apply(disableRecovery.planId, createOwnerConfirmation({ planId: disableRecovery.planId, planDigest: disableRecovery.planDigest, decision: "approve", recoveryChoice: "complete_original_generation", confirmationContext: "multi-skill-disable-recovery", confirmedAt: "2026-08-22T12:00:03.000Z" }))).toMatchObject({ status: "applied", lifecycleState: "disabled" });
      const enable = await packages.prepare({ kind: "enable", packageId: updated.packageId, revision: updated.revision });
      if (enable.status !== "ready") throw new Error("expected multi-Skill enable plan");
      const enabled = await packages.apply(enable.planId, createOwnerConfirmation({ planId: enable.planId, planDigest: enable.planDigest, decision: "approve", confirmationContext: "multi-skill-enable", confirmedAt: "2026-08-22T12:00:03.000Z" }));
      expect(enabled).toMatchObject({ status: "applied", lifecycleState: "enabled" });
      const uninstall = await packages.prepare({ kind: "uninstall", packageId: updated.packageId, revision: updated.revision });
      if (uninstall.status !== "ready") throw new Error("expected multi-Skill uninstall plan");
      failAtApply = projectionApplyCount + 2;
      const failedUninstall = await packages.apply(uninstall.planId, createOwnerConfirmation({ planId: uninstall.planId, planDigest: uninstall.planDigest, decision: "approve", confirmationContext: "multi-skill-uninstall", confirmedAt: "2026-08-22T12:00:04.000Z" }));
      expect(failedUninstall).toMatchObject({ status: "rejected", reason: "apply_failed" });
      failAtApply = undefined;
      const uninstallRecovery = await packages.prepare({ kind: "recover", packageId: updated.packageId, revision: updated.revision });
      if (uninstallRecovery.status !== "ready") throw new Error("expected multi-Skill uninstall recovery plan");
      const recoveredUninstall = await packages.apply(uninstallRecovery.planId, createOwnerConfirmation({ planId: uninstallRecovery.planId, planDigest: uninstallRecovery.planDigest, decision: "approve", recoveryChoice: "complete_original_generation", confirmationContext: "multi-skill-uninstall-recovery", confirmedAt: "2026-08-22T12:00:05.000Z" }));
      expect(recoveredUninstall).toMatchObject({ status: "applied", lifecycleState: "uninstalled" });
      expect(listPackageProjectionReceipts(owner.database, updated.installationId).every((receipt) => receipt.status === "removed")).toBe(true);
    }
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
    const packages = createLocalPackages({ database: owner.database, agentAccess: createProjectionOnlyAgentAccess(codex, (command) => command.attachmentId === "claude-code" ? claude : codex, [{ attachmentId: "codex", attachmentGeneration: 1, consumerAttachmentGenerations: [{ attachmentId: "claude-code", generation: 3 }, { attachmentId: "codex", generation: 1 }] }]), now: () => "2026-08-22T12:00:00.000Z" });
    const install = await packages.prepare({ kind: "install", source: { kind: "local_directory", rootPath: skillRoot, locator: "file:///retarget" }, label: "Retarget", license: "MIT", desiredState: "enabled" });
    if (install.status !== "ready") throw new Error("expected install plan");
    const first = await packages.apply(install.planId, createOwnerConfirmation({ planId: install.planId, planDigest: install.planDigest, decision: "approve", confirmationContext: "retarget", confirmedAt: "2026-08-22T12:00:01.000Z" }));
    if (first.status !== "applied") throw new Error("expected installed Package");
    const retarget = await packages.prepare({ kind: "retarget", packageId: first.packageId, revision: first.revision, targetAttachmentId: "claude-code", targetAttachmentGeneration: 3 });
    if (retarget.status !== "ready") throw new Error("expected retarget plan");
    const moved = await packages.apply(retarget.planId, createOwnerConfirmation({ planId: retarget.planId, planDigest: retarget.planDigest, decision: "approve", confirmationContext: "retarget", confirmedAt: "2026-08-22T12:00:02.000Z" }));
    expect(moved).toMatchObject({ status: "applied", packageId: first.packageId, revision: 1, installationId: first.installationId, lifecycleState: "enabled" });
    expect(() => readFileSync(join(root, "codex", "skills", "portable", "SKILL.md"))).toThrow();
    expect(readFileSync(join(root, "claude", "skills", "portable", "SKILL.md"), "utf8")).toBe(skillDocument("portable", "Retarget"));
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
    const base = createProjectionOnlyAgentAccess(codex, (command) => command.attachmentId === "claude-code" ? claude : codex, [{ attachmentId: "codex", attachmentGeneration: 1, consumerAttachmentGenerations: [{ attachmentId: "claude-code", generation: 3 }, { attachmentId: "codex", generation: 1 }] }]);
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
    expect(() => readFileSync(join(root, "codex", "skills", "portable", "SKILL.md"))).toThrow();
    expect(readFileSync(join(root, "claude", "skills", "portable", "SKILL.md"), "utf8")).toBe(skillDocument("portable", "Retarget recovery"));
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
    expect(readFileSync(join(root, "codex", "skills", "portable", "SKILL.md"), "utf8")).toBe(skillDocument("portable", "Original"));
    expect(findPackageInstallation(owner.database, first.installationId)).toMatchObject({ revision: 1, currentRevision: undefined, generation: 2, lifecycleState: "enabled" });
  });

  it("claims the Codex native Skills folder from the version that proved it", () => {
    const leaf = createCodexNativeSkillsLeaf({ agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.145.0", configPath: "/tmp/codex/config.toml", supported: true }, "/tmp/codex");
    expect(leaf?.discoveryRoot).toBe(join("/tmp/codex/skills"));
    expect(leaf?.reload).toBe("new_process");
    expect(leaf?.invocation).toBe("agent_prompt");
    expect(leaf?.projectionPath("portable.example", "skill-portable")).toBe(join("/tmp/codex/skills/portable/SKILL.md"));
    expect(createCodexNativeSkillsLeaf({ agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.166.0", configPath: "/tmp/codex/config.toml", supported: true }, "/tmp/codex")?.discoveryRoot).toBe(join("/tmp/codex/skills"));
    expect(createCodexNativeSkillsLeaf({ agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.144.0", configPath: "/tmp/codex/config.toml", supported: true }, "/tmp/codex")).toBeUndefined();
    expect(createCodexNativeSkillsLeaf({ agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "1.0.0", configPath: "/tmp/codex/config.toml", supported: true }, "/tmp/codex")?.discoveryRoot).toBe(join("/tmp/codex/skills"));
  });

  it("refuses foreign byte-identical content and parent symlink targets", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-integrity-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const skillRoot = join(root, "source"); mkdirSync(skillRoot); writeFileSync(join(skillRoot, "SKILL.md"), skillDocument("source", "Same bytes"));
    const manifest = normalizeSkillDirectory({ rootPath: skillRoot, locator: "file:///integrity", packageId: "integrity.example", license: "MIT" });
    const installation = { agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.145.0", configPath: "/tmp/codex/config.toml", supported: true };
    const effect = createCodexPackageProjectionEffect({ installation, home: join(root, "codex"), attachmentGeneration: 1 });
    const target = join(root, "codex", "skills", "source"); mkdirSync(target, { recursive: true }); writeFileSync(join(target, "SKILL.md"), skillDocument("source", "Same bytes"));
    await expect(effect.prepare(manifest, "foreign", 1)).rejects.toThrow(/that Connect did not write/);
    rmSync(join(root, "codex"), { recursive: true, force: true });
    const realSkills = join(root, "real-skills"); mkdirSync(realSkills, { recursive: true }); mkdirSync(join(root, "codex")); symlinkSync(realSkills, join(root, "codex", "skills"));
    const symlinkPrepared = await effect.prepare(manifest, "symlink", 1);
    await expect(effect.apply(symlinkPrepared)).rejects.toThrow(/symlink/);
  });

  it("claims Claude Code's documented personal Skills leaf from its proved version", () => {
    const installation = { agentId: "claude-code", displayName: "Claude Code", binaryPath: "/usr/local/bin/claude", binaryVersion: "2.1.235", configPath: "/tmp/claude/settings.json", supported: true };
    const leaf = createClaudeNativeSkillsLeaf(installation, "/tmp/claude");
    expect(leaf?.discoveryRoot).toBe(join("/tmp/claude/skills"));
    expect(leaf?.reload).toBe("live");
    expect(leaf?.projectionPath("portable.example", "skill-portable")).toBe(join("/tmp/claude/skills/portable/SKILL.md"));
    expect(createClaudeNativeSkillsLeaf({ ...installation, binaryVersion: "2.1.234" }, "/tmp/claude")).toBeUndefined();
    expect(createClaudeNativeSkillsLeaf({ ...installation, binaryVersion: "3.0.0" }, "/tmp/claude")?.discoveryRoot).toBe(join("/tmp/claude/skills"));
    expect(createClaudeNativeSkillsLeaf({ ...installation, binaryVersion: "unknown" }, "/tmp/claude")).toBeUndefined();
  });

  it("claims Pi's own Skills root in its agent folder across the versions Connect attaches", async () => {
    const installation = { agentId: "pi", displayName: "Pi", binaryPath: "/opt/homebrew/bin/pi", binaryVersion: "0.80.3", configPath: "/tmp/custom-pi-agent/models.json", supported: true };
    const leaf = createPiNativeSkillsLeaf(installation, "/tmp/shared-home");
    expect(leaf?.discoveryRoot).toBe(join("/tmp/custom-pi-agent/skills"));
    expect(leaf?.legacyDiscoveryRoots).toEqual([join("/tmp/shared-home/.agents/skills")]);
    expect(leaf?.reload).toBe("new_process");
    expect(leaf?.invocation).toBe("agent_prompt");
    expect(leaf?.projectionPath("portable.example", "skill-portable")).toBe(join("/tmp/custom-pi-agent/skills/portable/SKILL.md"));
    expect(createPiNativeSkillsLeaf({ ...installation, supported: false }, "/tmp/shared-home")).toBeUndefined();
    expect(createPiNativeSkillsLeaf({ ...installation, agentId: "opencode" }, "/tmp/shared-home")).toBeUndefined();
    // The leaf follows Pi's proved attach range, which Pi's own detection decides from the binary.
    const root = mkdtempSync(join(tmpdir(), "enclavis-connect-pi-skills-"));
    try {
      for (const [printed, claimed] of [["0.80.3", true], ["1.10.0", true], ["0.79.9", false], ["2.0.0", true], ["pi dev build", false]] as const) {
        writeFakeBinary(join(root, "pi"), `#!/bin/sh\necho "${printed}"\n`);
        const found = createPiNativeSkillsLeaf((await createPiAdapter({ searchPath: root, agentDir: root }).detect())!, "/tmp/shared-home");
        expect([found?.binaryVersion, found?.discoveryRoot], printed).toEqual(claimed ? [printed, join(root, "skills")] : [undefined, undefined]);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("claims OpenCode's own global Skills root across the loader's version range", () => {
    const installation = { agentId: "opencode", displayName: "OpenCode", binaryPath: "/opt/homebrew/bin/opencode", binaryVersion: "1.18.30", configPath: "/tmp/home/.config/opencode/opencode.jsonc", supported: true };
    const leaf = createOpenCodeNativeSkillsLeaf(installation, "/tmp/home");
    expect(leaf?.discoveryRoot).toBe(join("/tmp/home/.config/opencode/skills"));
    expect(leaf?.alsoReads).toContain(join("/tmp/home/.claude/skills"));
    expect(leaf?.reload).toBe("new_process");
    expect(leaf?.projectionPath("portable.example", "skill-portable")).toBe(join("/tmp/home/.config/opencode/skills/portable/SKILL.md"));
    expect(createOpenCodeNativeSkillsLeaf({ ...installation, binaryVersion: "1.18.20" }, "/tmp/home")?.discoveryRoot).toBe(join("/tmp/home/.config/opencode/skills"));
    expect(createOpenCodeNativeSkillsLeaf({ ...installation, binaryVersion: "1.14.9" }, "/tmp/home")).toBeUndefined();
    expect(createOpenCodeNativeSkillsLeaf({ ...installation, binaryVersion: "2.5.1" }, "/tmp/home")?.discoveryRoot).toBe(join("/tmp/home/.config/opencode/skills"));
    expect(createOpenCodeNativeSkillsLeaf({ ...installation, configPath: "/tmp/elsewhere/opencode.json" }, "/tmp/elsewhere")).toBeUndefined();
  });

  it("projects a Pi Skill into Pi's own agent folder", async () => {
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
    expect(readFileSync(join(root, "pi-agent", "skills", "portable", "SKILL.md"), "utf8")).toContain("# Portable Pi");
    expect(() => readFileSync(join(root, "wrong-home", "skills", "portable", "SKILL.md"))).toThrow();
    expect(() => readFileSync(join(root, ".agents", "skills", "portable", "SKILL.md"))).toThrow();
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
    expect(readFileSync(join(root, "claude", "skills", "portable", "SKILL.md"), "utf8")).toContain("# Portable");
    expect(await effect.inspect?.(manifest, applied)).toEqual({ state: "settled_exact", observedDigest: applied.afterDigest });
    rmSync(join(root, "claude", "skills", "portable", ".enclavis-connect-ownership.json"));
    expect(await effect.inspect?.(manifest, applied)).toMatchObject({ state: "conflict" });
    rmSync(join(root, "claude", "skills", "portable"), { recursive: true, force: true });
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
    rmSync(join(root, "codex", "skills", "portable"), { recursive: true, force: true });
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
    movePackageInstallation(owner.database, "hold", result.installationId, "recovery_required", result.revision, "2026-08-22T12:00:02.000Z");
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
    movePackageInstallation(owner.database, "hold", result.installationId, "recovery_required", result.revision, "2026-08-22T12:00:02.000Z");
    const recovery = await packages.prepare({ kind: "recover", packageId: result.packageId, revision: result.revision });
    if (recovery.status !== "ready") throw new Error("expected recovery plan");
    const rolledBack = await packages.apply(recovery.planId, createOwnerConfirmation({ planId: recovery.planId, planDigest: recovery.planDigest, decision: "approve", recoveryChoice: "rollback_original_generation", confirmationContext: "recover", confirmedAt: "2026-08-22T12:00:03.000Z" }));
    expect(rolledBack).toMatchObject({ status: "applied", lifecycleState: "disabled", installationId: result.installationId });
    expect(findPackageInstallation(owner.database, result.installationId)?.generation).toBe(1);
    expect(listPackageProjectionReceipts(owner.database, result.installationId)[0]?.status).toBe("rolled_back");
    expect(() => readFileSync(join(root, "codex", "skills", "recover-rollback", "SKILL.md"))).toThrow();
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
    const unavailable = createUnavailableAgentAccess();
    const access: AgentAccess = { ...unavailable, packageProjectionTargets: async () => [{ attachmentId: "codex", attachmentGeneration: 1, consumerAttachmentGenerations: [{ attachmentId: "codex", generation: 1 }] }] };
    const packages = createLocalPackages({ database: owner.database, agentAccess: access, now: () => "2026-08-22T12:00:00.000Z" });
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
        files: [], beforeFiles: [], targetRoot: join(root, "codex", "skills", "failing"),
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
    const target = join(root, "codex", "skills", "portable");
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
    const target = join(root, "codex", "skills", "portable"); mkdirSync(target, { recursive: true }); writeFileSync(join(target, "user.md"), "user-owned after disable\n");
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
