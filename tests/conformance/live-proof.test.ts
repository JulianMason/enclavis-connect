import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = new URL("../..", import.meta.url).pathname;
const validator = join(root, "scripts/validate-live-proof.mjs");
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const run = (directory: string, artifactRoot?: string) => execFileSync(process.execPath, [validator, directory, ...(artifactRoot ? [artifactRoot] : [])], { cwd: root, stdio: "pipe" });
const runFails = (directory: string, artifactRoot?: string) => expect(() => run(directory, artifactRoot)).toThrow();

const makeBundle = (mutate: (manifest: Record<string, any>, inventory: Record<string, any>) => void = () => {}, withArtifacts = false) => {
  const directory = join(tmpdir(), `enclavis-connect-proof-${process.pid}-${Math.random().toString(16).slice(2)}`);
  const artifactRoot = join(directory, "release");
  const daemon = Buffer.from("release daemon bytes\n");
  const npm = Buffer.from("npm release bytes\n");
  const artifacts = [{ name: "connectd-macos-arm64", relative_path: "connectd-macos-arm64", sha256: sha(daemon) }, { name: "enclavis-connect-0.1.0.tgz", relative_path: "enclavis-connect-0.1.0.tgz", sha256: sha(npm) }];
  const bundle = join(directory, "C0-LIVE", artifacts[0].sha256);
  mkdirSync(bundle, { recursive: true });
  if (withArtifacts) { mkdirSync(artifactRoot, { recursive: true }); writeFileSync(join(artifactRoot, artifacts[0].relative_path), daemon); writeFileSync(join(artifactRoot, artifacts[1].relative_path), npm); }
  const evidence = [
    ["transcript.txt", "packed CLI status transcript\n", "transcript"], ["daemon.log", "connectd ready transport=unix-domain\n", "logs"], ["command-output.txt", "codesign --verify --strict pass\n", "command-output"],
    ...(withArtifacts ? [["screenshot.png", "real screenshot bytes\n", "screenshot"], ["recording.txt", "real recording evidence\n", "recording"]] : []),
  ];
  for (const [path, content] of evidence) writeFileSync(join(bundle, path), content);
  const evidenceFiles = evidence.map(([path, content, kind]) => ({ path, sha256: sha(content), kind }));
  const releaseCommit = execFileSync("git", ["rev-parse", "HEAD^"], { cwd: root, encoding: "utf8" }).trim();
  const manifest: Record<string, any> = {
    schema: "LiveProofV1", milestone: "C0-LIVE", commit_sha: releaseCommit, artifact_sha256: artifacts.map((artifact) => artifact.sha256), signature_status: withArtifacts ? "signed" : "not_available", signature_identity: withArtifacts ? "Developer ID Application: Enclavis Connect" : null, macos_version: "14.0", cpu_architecture: "arm64", clean_environment_id: withArtifacts ? "fresh-disposable-macos-001" : "worker-host-not-clean", agent_versions: [], upstream_versions_or_account_kinds: ["none"], started_at: "2026-08-14T10:00:00.000Z", finished_at: "2026-08-14T10:01:00.000Z", operator: "operator", exact_public_actions: ["Finder Desktop launched packaged connectd", "packaged CLI status reached connectd", "launched Desktop and CLI concurrently", "terminated connectd and restarted it", "rebooted the user session", "uninstalled once preserving state", "uninstalled once removing state"], expected_visible_outcomes: ["healthy offline-empty"], observed_visible_outcomes: ["healthy offline-empty"], redacted_screenshots_or_recording: [], redacted_cli_transcript: "packed CLI status transcript", redacted_daemon_logs: "connectd ready transport=unix-domain", evidence_files: evidenceFiles, environment: { machine_id: withArtifacts ? "fresh-macos-001" : "worker-host", user_id: "501", boot_identity_before: withArtifacts ? "boot-a" : "worker-boot", boot_identity_after: withArtifacts ? "boot-b" : "worker-boot", fresh: withArtifacts, reboot_verified: withArtifacts, process_identities: withArtifacts ? [{ name: "connectd", pid: 42, executable_sha256: sha("daemon executable") }] : [] }, release_verification: { commands: [{ command: "codesign --verify --strict", output_path: "command-output.txt", output_sha256: sha("codesign --verify --strict pass\n"), status: withArtifacts ? "pass" : "fail" }], outcomes: { codesign: withArtifacts ? "pass" : "not_run", notarization: withArtifacts ? "pass" : "not_run", stapler: withArtifacts ? "pass" : "not_run", gatekeeper: withArtifacts ? "pass" : "not_run" } }, restart_or_fault_injection: "process-level SIGKILL termination and one bounded restart completed", post_recovery_state: "CLI and Desktop agreed after reboot", cleanup_result: "uninstall preserve and uninstall remove both completed", owner_snapshot_digests: { product_projection: sha("projection") }, verdict: withArtifacts ? "pass" : "blocked",
  };
  const inventory: Record<string, any> = { schema: "ReleaseArtifactInventoryV1", artifacts };
  mutate(manifest, inventory);
  writeFileSync(join(bundle, "manifest.json"), `${JSON.stringify(manifest)}\n`); writeFileSync(join(bundle, "artifact_inventory.json"), `${JSON.stringify(inventory)}\n`);
  return { directory, artifactRoot };
};

describe("LiveProofV1 fail-closed validation", () => {
  it("accepts a structurally valid blocked bundle without release binaries", () => { const { directory } = makeBundle(); try { run(directory); } finally { rmSync(directory, { recursive: true, force: true }); } });
  it("accepts a pass bound to an ancestor release commit only with external rehashed artifacts", () => { const { directory, artifactRoot } = makeBundle(() => {}, true); try { run(directory, artifactRoot); } finally { rmSync(directory, { recursive: true, force: true }); } });
  it("rejects schema, digest, commit and directory binding failures", () => {
    for (const mutation of [(manifest: Record<string, any>) => { delete manifest.operator; }, (_manifest: Record<string, any>, inventory: Record<string, any>) => { inventory.artifacts[0].sha256 = "0".repeat(64); }, (manifest: Record<string, any>) => { manifest.commit_sha = "0".repeat(40); }, (manifest: Record<string, any>) => { manifest.artifact_sha256 = ["f".repeat(64)]; }]) { const { directory } = makeBundle(mutation); try { runFails(directory); } finally { rmSync(directory, { recursive: true, force: true }); } }
  });
  it("rejects pass evidence for fixture, clean-environment, screenshot, signing, recovery, cleanup and artifact failures", () => {
    const mutations = [
      (manifest: Record<string, any>) => { manifest.redacted_cli_transcript = "source tree fixture demo"; },
      (manifest: Record<string, any>) => { manifest.clean_environment_id = "worker-host-not-clean"; },
      (manifest: Record<string, any>) => { manifest.evidence_files = manifest.evidence_files.filter((entry: any) => entry.kind !== "screenshot" && entry.kind !== "recording"); },
      (manifest: Record<string, any>) => { manifest.signature_status = "not_available"; },
      (manifest: Record<string, any>) => { manifest.restart_or_fault_injection = "not run"; },
      (manifest: Record<string, any>) => { manifest.cleanup_result = "not run"; },
    ];
    for (const mutation of mutations) { const { directory, artifactRoot } = makeBundle(mutation, true); try { runFails(directory, artifactRoot); } finally { rmSync(directory, { recursive: true, force: true }); } }
    const fixture = makeBundle(() => {}, true); writeFileSync(join(fixture.artifactRoot, "connectd-macos-arm64"), "tampered\n"); try { runFails(fixture.directory, fixture.artifactRoot); } finally { rmSync(fixture.directory, { recursive: true, force: true }); }
  }, 30000);
  it("rejects secret-bearing evidence", () => { const fakeSecret = ["sk-", "12345678901234567890"].join(""); const { directory } = makeBundle((manifest) => { manifest.redacted_cli_transcript = `api_key=${fakeSecret}`; }); try { runFails(directory); } finally { rmSync(directory, { recursive: true, force: true }); } });
});
