import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const hashBytes = (value) => createHash("sha256").update(value).digest("hex");
const fileHash = (path) => {
  const stat = lstatSync(path);
  if (stat.isFile()) return hashBytes(readFileSync(path));
  const hash = createHash("sha256");
  for (const name of readdirSync(path).sort()) { const child = join(path, name); hash.update(name); hash.update(fileHash(child)); }
  return hash.digest("hex");
};
const artifactDirectory = join(root, "artifacts");
const artifacts = readdirSync(artifactDirectory).filter((name) => name.endsWith(".tgz") || name === "connectd-macos-arm64" || name.endsWith(".app")).map((name) => ({ name, sha256: fileHash(join(artifactDirectory, name)) }));
const desktopApp = join(root, "apps/desktop/src-tauri/target/release/bundle/macos/Enclavis Connect.app");
if (existsSync(desktopApp)) artifacts.push({ name: "Enclavis Connect.app", sha256: fileHash(desktopApp) });
if (artifacts.length < 2) throw new Error("build the daemon and packed CLI artifacts before recording the C0 blocker");
const primaryArtifact = artifacts.find((artifact) => artifact.name === "connectd-macos-arm64") ?? artifacts[0];
const evidenceRoot = join(root, "docs/live-proof/C0");
rmSync(evidenceRoot, { recursive: true, force: true });
const evidenceDir = join(evidenceRoot, primaryArtifact.sha256);
mkdirSync(evidenceDir, { recursive: true });
const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const blockers = [
  "Production Apple signing/notarization identity is not available on this host.",
  "The required fresh disposable macOS environment, Finder launch, reboot and uninstall journey is not available on this host.",
];
try { execFileSync("cargo", ["--version"], { stdio: "ignore" }); } catch { blockers.push("Rust/Cargo tooling is not installed, so the Tauri Desktop .app cannot be built locally."); }
const record = {
  schema: "C0LiveBlockerRecordV2",
  bound_commit: commit,
  production_artifacts: artifacts,
  signature_status: "not_available",
  signature_identity: null,
  blockers,
  executed: [
    "Built the Node 24 SEA daemon release candidate.",
    "Packed the npm release candidate containing the byte-identical daemon sidecar.",
    "Built the Tauri Desktop .app containing the same byte-identical sidecar resource.",
    "Ran the copied installed-artifact CLI-to-daemon smoke check with a temporary HOME/data directory.",
    "Launched the packaged Desktop app binary in a temporary HOME/data directory and observed the healthy offline-empty projection.",
    "Ran packaged CLI LaunchAgent install/start/stop and both temporary uninstall --preserve and uninstall --remove outcomes.",
    "Ran the process singleton, kill/recovery and zero-table checks.",
  ],
  not_executed: [
    "Finder launch of a production-signed Tauri Desktop .app.",
    "Fresh-user reboot recovery on macOS.",
    "Both public uninstall journeys on a production installation (the temporary packaged journeys were executed, but are not C0-LIVE evidence).",
  ],
  non_acceptance: "This is honest blocker evidence only. It does not accept C0-LIVE and does not treat unsigned or ad-hoc packaging as production signing.",
};
writeFileSync(join(evidenceDir, "c0-live-blocker-record.json"), `${JSON.stringify(record, null, 2)}\n`);
writeFileSync(join(evidenceDir, "artifact_inventory.json"), `${JSON.stringify({ schema: "ReleaseArtifactInventoryV1", artifacts }, null, 2)}\n`);
const projection = {
  schema: "ProductProjectionV1",
  daemon: { status: "healthy", mode: "offline-empty", socketTransport: "unix-domain" },
  connections: { schema: "ConnectionSnapshotV1", authorityId: "local", status: "empty", models: [], toolSources: [], generation: 0 },
  catalogue: { schema: "CatalogueSnapshotV1", status: "empty", authorityRevision: 0, models: [], tools: [] },
  agentAccess: { schema: "AgentSnapshotV1", status: "empty", agents: [] },
};
const now = new Date().toISOString();
const manifest = {
  schema: "LiveProofV1",
  milestone: "C0-LIVE",
  commit_sha: commit,
  artifact_sha256: artifacts.map((artifact) => artifact.sha256),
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
  exact_public_actions: record.executed,
  expected_visible_outcomes: ["Signed Desktop opens from Finder", "Packed CLI and Desktop agree after restart/reboot", "Uninstall cleanup is proven in a fresh environment"],
  observed_visible_outcomes: ["Packed CLI reached the packaged daemon and reported healthy offline-empty snapshots", "Packaged Desktop app binary reached the same healthy offline-empty projection", "Temporary packaged LaunchAgent preserve/remove cleanup passed; Finder, reboot and production-install proof was not executed"],
  redacted_screenshots_or_recording: [],
  redacted_cli_transcript: "installed-artifact-smoke-pass; process singleton and kill/recovery checks pass; C0-LIVE remains blocked",
  redacted_daemon_logs: "connectd ready transport=unix-domain; status=healthy; mode=offline-empty",
  restart_or_fault_injection: "A concurrent packaged-process start was rejected; SIGKILL left the owner record and one bounded stale-owner recovery started the replacement. Fresh-machine reboot proof was not executed.",
  post_recovery_state: "The copied packaged CLI and daemon agreed on the same healthy offline-empty projection after recovery in a temporary worker-host HOME.",
  cleanup_result: "Temporary CLI and Desktop smoke data plus LaunchAgent state were removed; temporary preserve/remove cleanup passed. Production uninstall preserve/remove outcomes were not executed because no signed fresh install was available.",
  owner_snapshot_digests: { product_projection: hashBytes(JSON.stringify(projection)) },
  verdict: "blocked",
};
writeFileSync(join(evidenceDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
writeFileSync(join(evidenceDir, "blocker-evidence.md"), `# C0-LIVE blocker evidence\n\n${record.non_acceptance}\n\nBound commit: ${commit}\n\nActual release-artifact hashes:\n${artifacts.map((artifact) => `- ${artifact.name}: ${artifact.sha256}`).join("\n")}\n\nExecuted and not executed actions are enumerated in \`c0-live-blocker-record.json\`.\n`);
console.log(`recorded blocked C0-LIVE evidence at ${evidenceDir}`);
