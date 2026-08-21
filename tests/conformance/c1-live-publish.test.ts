import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createState, inventoryDigest, recordLeg } from "../../scripts/c1-live-state.mjs";
import { publishC1Proof } from "../../scripts/c1-live-publish.mjs";

const root = new URL("../..", import.meta.url).pathname;
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const fixtureFacts = {
  preflight: { existing_state: false, source_checkout_present: false, disposable_data_and_agent_homes: true },
  install: { npm_sha256: sha("npm"), dmg_sha256: sha("dmg"), daemon_status: "healthy" },
  model_connection: { upstream: "loopback-model", models_before: 0, models_after: 1, surface: "desktop" },
  tool_source: { upstream: "first-loopback-mcp", tools_before: 0, tools_after: 1, surface: "desktop" },
  agent_attachment: { agents: [{ name: "codex", version: "1", executable_sha256: sha("codex"), before_digest: sha("codex-before"), after_digest: sha("codex-after") }, { name: "claude-code", version: "1", executable_sha256: sha("claude"), before_digest: sha("claude-before"), after_digest: sha("claude-after") }], shared_transition: true },
  native_exchange: { agents: [{ name: "codex", version: "1", executable_sha256: sha("codex"), model_reply: "model", tool_witness: "codex-witness" }, { name: "claude-code", version: "1", executable_sha256: sha("claude"), model_reply: "model", tool_witness: "claude-witness" }] },
  second_source: { upstream: "second-loopback-mcp", agents: [{ name: "codex", version: "1", executable_sha256: sha("codex"), saw_new_tool: true, model_reply: "model", tool_witness: "codex-second", digest_before: sha("codex-after"), digest_after: sha("codex-after") }, { name: "claude-code", version: "1", executable_sha256: sha("claude"), saw_new_tool: true, model_reply: "model", tool_witness: "claude-second", digest_before: sha("claude-after"), digest_after: sha("claude-after") }] },
  restart: { desktop_reopened: true, daemon_restarted: true, session_rebooted: true, surfaces_agree: true },
  mid_attach_recovery: { killed_after_fragment: true, killed_before_canaries: true, outcome: "activated", generation_before: "12", generation_after: "12", other_agent_digest_before: sha("claude-after"), other_agent_digest_after: sha("claude-after") },
  detach: { surface: "desktop", detached_agent: "codex", other_agent: "claude-code", settings_restored: true, restored_config_digest: sha("codex-before"), grant_revoked: true, other_agent_digest_before: sha("claude-after"), other_agent_digest_after: sha("claude-after") },
};

describe("C1-LIVE proof publication", () => {
  it("publishes one validated, immutable bundle from a completed durable run", async () => {
    const temp = mkdtempSync(join(tmpdir(), "enclavis-c1-publish-"));
    try {
      const sourceCommit = readFileSync(join(root, ".git", "HEAD"), "utf8").startsWith("ref:")
        ? (await import("node:child_process")).execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim()
        : readFileSync(join(root, ".git", "HEAD"), "utf8").trim();
      const artifacts = join(temp, "artifacts");
      (await import("node:fs")).mkdirSync(artifacts, { recursive: true });
      writeFileSync(join(artifacts, "preview.dmg"), "dmg");
      writeFileSync(join(artifacts, "preview.tgz"), "npm");
      const inventory = { schema: "ReleaseArtifactInventoryV3", platform: "darwin-arm64", source_commit: sourceCommit, release_status: "Developer Preview — not notarized", signing: "ad-hoc", notarization: "not_run", resource_profile_sha256: sha(readFileSync(join(root, "docs/live-proof/resource-profile-v1.json"))), artifacts: [{ relative_path: "artifacts/preview.dmg", sha256: sha("dmg") }, { relative_path: "artifacts/preview.tgz", sha256: sha("npm") }], app_executable_sha256: sha("app"), daemon_sidecar_sha256: sha("sidecar"), ui_build_sha256: sha("ui"), sizes: {} };
      inventory.artifact_set_sha256 = inventoryDigest(inventory);
      const inventoryPath = join(artifacts, "release-inventory.json");
      writeFileSync(inventoryPath, JSON.stringify(inventory));
      const stateRoot = join(temp, "state");
      createState({ stateRoot, runId: "accepted-run", commitSha: sourceCommit, inventory });
      for (const [name, fact] of Object.entries(fixtureFacts)) recordLeg({ stateRoot, runId: "accepted-run", name, status: "passed", fact });

      const proof = await publishC1Proof({ root, stateRoot, runId: "accepted-run", inventoryPath, artifactRoot: temp, proofContainer: join(temp, "docs/live-proof/C1"), operator: "test", now: () => "2026-08-21T12:00:00.000Z" });

      expect(proof.verdict).toBe("pass");
      expect(existsSync(join(proof.path, "manifest.json"))).toBe(true);
      expect(JSON.parse(readFileSync(join(proof.path, "manifest.json"), "utf8")).artifact_set_sha256).toBe(inventory.artifact_set_sha256);
      await expect(publishC1Proof({ root, stateRoot, runId: "accepted-run", inventoryPath, artifactRoot: temp, proofContainer: join(temp, "docs/live-proof/C1"), operator: "test" })).rejects.toThrow(/immutable C1-LIVE proof already exists/);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });
});
