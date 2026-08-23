import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProjectionOnlyAgentAccess } from "./support/package-agent-access.js";
import { createCodexPackageProjectionEffect, sealPackageAuthorization, sealPackageProjectionCommand } from "../../packages/connect/src/internal/agents/package-projection.js";
import { normalizeSkillDirectory } from "../../packages/connect/src/packages/skill-normalizer.js";

describe("sealed Package projection seam", () => {
  it("keeps Package owner free of adapter/effect dependencies", async () => {
    const source = readFileSync(new URL("../../packages/connect/src/packages/local-owner.ts", import.meta.url), "utf8");
    expect(source).not.toContain("PackageProjectionEffect");
    expect(source).not.toContain("projectionEffectFactory");
  });

  it("rejects a plain decoded object that lacks the in-process brand", async () => {
    // SAFETY: this deliberately malformed fixture is never reached by the
    // branded branch; it tests the decoder's rejection before any effect call.
    const access = createProjectionOnlyAgentAccess({} as never);
    const decoded = { kind: "install_package_fragment", packageId: "forged" };
    // SAFETY: simulate a serialized host payload at the typed seam.
    const plan = await access.prepare(decoded as never);
    expect(plan).toMatchObject({ status: "rejected", reason: "invalid_command" });
  });

  it("allows post-write inspection through AgentAccess before Package receipt persistence", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-sealed-projection-"));
    try {
      const skillRoot = join(root, "skill");
      mkdirSync(skillRoot);
      const skillDocument = "---\nname: skill\ndescription: Seam proof\n---\n# Seam proof\n";
      writeFileSync(join(skillRoot, "SKILL.md"), skillDocument);
      const installation = { agentId: "codex", displayName: "Codex", binaryPath: "/usr/local/bin/codex", binaryVersion: "0.145.0", configPath: join(root, "config.toml"), supported: true };
      const manifest = normalizeSkillDirectory({ rootPath: skillRoot, locator: "file:///seam", packageId: "seam.proof", license: "MIT" });
      const effect = createCodexPackageProjectionEffect({ installation, home: root, attachmentGeneration: 7 });
      const access = createProjectionOnlyAgentAccess(effect);
      const command = sealPackageProjectionCommand({ kind: "install_package_fragment", packageId: manifest.packageId, packageRevision: manifest.revision, installationId: "install-1", installationGeneration: 1, attachmentId: "pending", attachmentGeneration: 1, contributionId: "skill-skill", manifest, snapshotFiles: [{ path: "SKILL.md", bytes: Buffer.from(skillDocument), sha256: manifest.contributions[0]?.kind === "skill" ? manifest.contributions[0].files[0]?.sha256 ?? "" : "", size: Buffer.byteLength(skillDocument), executable: false }], desiredState: "enabled" });
      const forgedIntent = await access.prepare(sealPackageProjectionCommand({ ...command, projectionIntentId: "not-the-staged-effect" }));
      expect(forgedIntent).toMatchObject({ status: "rejected", reason: "generation_conflict" });
      const prepared = await access.prepare(command);
      if (prepared.status !== "ready" || prepared.receipt === undefined) throw new Error("expected sealed projection plan");
      const applied = await access.apply(prepared.planId, sealPackageAuthorization({ planDigest: prepared.planDigest, packageId: manifest.packageId, packageRevision: manifest.revision, installationGeneration: 1 }));
      expect(applied.status).toBe("applied");
      const inspection = await access.prepare(sealPackageProjectionCommand({ kind: "inspect_package_fragment", packageId: manifest.packageId, packageRevision: manifest.revision, installationId: "install-1", installationGeneration: 1, attachmentId: applied.attachmentId, attachmentGeneration: applied.attachmentGeneration, contributionId: applied.contributionId, manifest, snapshotFiles: command.snapshotFiles, desiredState: "enabled", receipt: applied }));
      expect(inspection).toMatchObject({ status: "ready", inspection: { state: "settled_exact" } });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
