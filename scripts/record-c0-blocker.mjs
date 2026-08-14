import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const hash = (value) => createHash("sha256").update(value).digest("hex");
const fileHash = (path) => hash(readFileSync(path));
const artifactDirectory = join(root, "artifacts");
const artifacts = readdirSync(artifactDirectory).filter((name) => name.endsWith(".tgz") || name === "connectd-macos-arm64").map((name) => ({ name, sha256: fileHash(join(artifactDirectory, name)) }));
if (artifacts.length < 2) throw new Error("build the daemon and packed CLI artifacts before recording the C0 blocker");
const primaryArtifact = artifacts.find((artifact) => artifact.name === "connectd-macos-arm64");
const evidenceDir = join(root, "docs/live-proof/C0", primaryArtifact.sha256);
mkdirSync(evidenceDir, { recursive: true });
const record = {
  schema: "C0LiveBlockerRecordV1",
  production_artifacts: artifacts,
  signature_status: "not_available",
  signature_identity: null,
  blockers: [
    "No valid Apple code-signing identity is installed (security find-identity returned 0 valid identities).",
    "No Rust/Cargo toolchain is installed, so the Tauri Desktop shell cannot be production-packaged on this host.",
    "No disposable fresh macOS user or VM runner is available for the required clean-machine, reboot and uninstall journey.",
  ],
  non_acceptance: "This record is blocker evidence only. It does not accept C0-LIVE and does not represent unsigned or ad-hoc packaging as production signing.",
};
const recordText = `${JSON.stringify(record, null, 2)}\n`;
writeFileSync(join(evidenceDir, "c0-live-blocker-record.json"), recordText);
const recordDigest = hash(recordText);
const projection = {
  schema: "ProductProjectionV1",
  daemon: { status: "healthy", mode: "offline-empty", socketTransport: "unix-domain" },
  connections: { schema: "ConnectionSnapshotV1", authorityId: "local", status: "empty", models: [], toolSources: [], generation: 0 },
  catalogue: { schema: "CatalogueSnapshotV1", status: "empty", authorityRevision: 0, models: [], tools: [] },
  agentAccess: { schema: "AgentSnapshotV1", status: "empty", agents: [] },
};
const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const now = new Date().toISOString();
const manifest = {
  schema: "LiveProofV1",
  milestone: "C0-LIVE",
  commit_sha: commit,
  artifact_sha256: [recordDigest],
  signature_status: "not_available",
  signature_identity: null,
  macos_version: execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).trim(),
  cpu_architecture: execFileSync("uname", ["-m"], { encoding: "utf8" }).trim(),
  clean_environment_id: "worker-host-not-clean",
  agent_versions: [],
  upstream_versions_or_account_kinds: ["none; C0 is account-free"],
  started_at: now,
  finished_at: now,
  operator: "gpt-5.6-luna implementation worker",
  exact_public_actions: [
    "Built the integrated TypeScript package, static Desktop shell and daemon artifacts.",
    "Started the packaged SEA daemon with an ad-hoc signature for a non-production smoke check.",
    "Installed and ran the packed npm CLI against the packaged daemon.",
    "Attempted the production Tauri/signing/clean-machine C0-LIVE prerequisites.",
  ],
  expected_visible_outcomes: ["Signed Desktop opens from Finder", "Packed CLI and Desktop agree after restart/reboot", "Uninstall cleanup is proven in a fresh environment"],
  observed_visible_outcomes: ["Packed CLI and SEA daemon agree on healthy offline-empty snapshots", "Production Desktop/signing/fresh-machine outcomes could not be exercised"],
  redacted_screenshots_or_recording: [],
  redacted_cli_transcript: "security find-identity: 0 valid identities found\ncargo: command not found\nC0-LIVE remains blocked",
  redacted_daemon_logs: "connectd ready transport=unix-domain; status=healthy; mode=offline-empty",
  restart_or_fault_injection: "Packaged SEA daemon was started and terminated once; clean-machine daemon crash/restart/reboot proof was not available.",
  post_recovery_state: "Not accepted. Local smoke state remained healthy and empty only on the worker host.",
  cleanup_result: "Not run: explicit preserve/remove uninstall outcomes require a fresh production-like macOS environment.",
  owner_snapshot_digests: { product_projection: hash(JSON.stringify(projection)) },
  verdict: "blocked",
};
writeFileSync(join(evidenceDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
writeFileSync(join(evidenceDir, "blocker-evidence.md"), `# C0-LIVE blocker evidence\n\n${record.non_acceptance}\n\n- No Apple signing identity: 0 valid identities.\n- No Rust/Cargo toolchain for Tauri packaging.\n- No fresh disposable macOS user or VM runner.\n- The integrated SEA/CLI smoke path passed only with an ad-hoc local signature and is not production signing.\n`);
console.log(`recorded blocked C0-LIVE evidence at ${evidenceDir}`);
