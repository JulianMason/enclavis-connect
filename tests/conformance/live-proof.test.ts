import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = new URL("../..", import.meta.url).pathname;
const validator = join(root, "scripts/validate-live-proof.mjs");
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const runFails = (proofRoot: string) => expect(() => execFileSync(process.execPath, [validator, proofRoot], { stdio: "pipe" })).toThrow();
const makeBundle = (mutate: (manifest: Record<string, unknown>, inventory: Record<string, unknown>) => void = () => {}, withArtifacts = false) => {
  const directory = join(tmpdir(), `enclavis-connect-proof-${process.pid}-${Math.random().toString(16).slice(2)}`);
  const artifactText = "release artifact bytes\n";
  const artifacts = [{ name: "connectd-macos-arm64", sha256: sha(artifactText) }, { name: "enclavis-connect-0.1.0.tgz", sha256: sha("npm release bytes\n") }];
  const bundle = join(directory, "C0-LIVE", artifacts[0].sha256);
  mkdirSync(bundle, { recursive: true });
  if (withArtifacts) {
    writeFileSync(join(bundle, artifacts[0].name), artifactText);
    writeFileSync(join(bundle, artifacts[1].name), "npm release bytes\n");
  }
  const manifest: Record<string, unknown> = {
    schema: "LiveProofV1", milestone: "C0-LIVE", commit_sha: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(), artifact_sha256: artifacts.map((artifact) => artifact.sha256), signature_status: withArtifacts ? "signed" : "not_available", signature_identity: withArtifacts ? "Developer ID Application: Example" : null, macos_version: "14.0", cpu_architecture: "arm64", clean_environment_id: withArtifacts ? "fresh-disposable-macos-001" : "worker-host-not-clean", agent_versions: [], upstream_versions_or_account_kinds: ["none"], started_at: "2026-08-14T10:00:00.000Z", finished_at: "2026-08-14T10:01:00.000Z", operator: "operator", exact_public_actions: ["Finder Desktop launched packaged connectd", "packaged CLI status reached connectd", "launched Desktop and CLI concurrently", "terminated connectd and restarted it", "rebooted the user session", "uninstalled once preserving state", "uninstalled once removing state"], expected_visible_outcomes: ["healthy offline-empty"], observed_visible_outcomes: ["healthy offline-empty"], redacted_screenshots_or_recording: withArtifacts ? [`screenshot sha256:${sha("screenshot")}`] : [], redacted_cli_transcript: "packed CLI status transcript", redacted_daemon_logs: "connectd ready transport=unix-domain", restart_or_fault_injection: "process-level SIGKILL termination and one bounded restart completed", post_recovery_state: "CLI and Desktop agreed after reboot", cleanup_result: "uninstall preserve and uninstall remove both completed", owner_snapshot_digests: { product_projection: sha("projection") }, verdict: withArtifacts ? "pass" : "blocked",
  };
  const inventory: Record<string, unknown> = { schema: "ReleaseArtifactInventoryV1", artifacts };
  mutate(manifest, inventory);
  writeFileSync(join(bundle, "manifest.json"), `${JSON.stringify(manifest)}\n`);
  writeFileSync(join(bundle, "artifact_inventory.json"), `${JSON.stringify(inventory)}\n`);
  return directory;
};

describe("LiveProofV1 fail-closed validation", () => {
  it("accepts a structurally valid blocked bundle without release binaries", () => {
    const directory = makeBundle();
    try { execFileSync(process.execPath, [validator, directory], { stdio: "pipe" }); } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  it("rejects schema, digest, commit and directory binding failures", () => {
    for (const mutation of [
      (manifest: Record<string, unknown>) => { delete manifest.operator; },
      (_manifest: Record<string, unknown>, inventory: Record<string, unknown>) => { inventory.artifacts = [{ name: "connectd-macos-arm64", sha256: "0".repeat(64) }]; },
      (manifest: Record<string, unknown>) => { manifest.commit_sha = "0".repeat(40); },
      (manifest: Record<string, unknown>) => { manifest.artifact_sha256 = ["f".repeat(64)]; },
    ]) {
      const directory = makeBundle(mutation);
      try { runFails(directory); } finally { rmSync(directory, { recursive: true, force: true }); }
    }
  });
  it("rejects pass evidence for fixture, clean-environment, screenshot, signing, recovery and cleanup failures", () => {
    const mutations = [
      (manifest: Record<string, unknown>) => { manifest.verdict = "pass"; manifest.redacted_cli_transcript = "source tree fixture demo"; },
      (manifest: Record<string, unknown>) => { manifest.verdict = "pass"; manifest.clean_environment_id = "worker-host-not-clean"; },
      (manifest: Record<string, unknown>) => { manifest.verdict = "pass"; manifest.redacted_screenshots_or_recording = []; },
      (manifest: Record<string, unknown>) => { manifest.verdict = "pass"; manifest.signature_status = "not_available"; },
      (manifest: Record<string, unknown>) => { manifest.verdict = "pass"; manifest.restart_or_fault_injection = "not run"; },
      (manifest: Record<string, unknown>) => { manifest.verdict = "pass"; manifest.cleanup_result = "not run"; },
    ];
    for (const mutation of mutations) {
      const directory = makeBundle(mutation, true);
      try { runFails(directory); } finally { rmSync(directory, { recursive: true, force: true }); }
    }
  });
  it("rejects secret-bearing evidence", () => {
    const fakeSecret = ["sk-", "12345678901234567890"].join("");
    const directory = makeBundle((manifest) => { manifest.redacted_cli_transcript = `api_key=${fakeSecret}`; });
    try { runFails(directory); } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
