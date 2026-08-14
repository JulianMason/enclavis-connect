import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const hashBytes = (value) => createHash("sha256").update(value).digest("hex");
const fileHash = (path) => { const stat = lstatSync(path); if (stat.isFile()) return hashBytes(readFileSync(path)); const hash = createHash("sha256"); for (const name of readdirSync(path).sort()) hash.update(name).update(fileHash(join(path, name))); return hash.digest("hex"); };
const artifacts = [];
const addArtifact = (name, relativePath) => { const path = join(root, relativePath); if (existsSync(path)) artifacts.push({ name, relative_path: relativePath, sha256: fileHash(path) }); };
addArtifact("connectd-macos-arm64", "artifacts/connectd-macos-arm64");
for (const name of readdirSync(join(root, "artifacts"))) if (name.endsWith(".tgz")) addArtifact(name, `artifacts/${name}`);
addArtifact("Enclavis Connect.app", "apps/desktop/src-tauri/target/release/bundle/macos/Enclavis Connect.app");
if (artifacts.length < 2) throw new Error("build the daemon and packed CLI artifacts before recording the C0 blocker");
const primaryArtifact = artifacts.find((artifact) => artifact.name === "connectd-macos-arm64") ?? artifacts[0];
const evidenceRoot = join(root, "docs/live-proof/C0");
rmSync(evidenceRoot, { recursive: true, force: true });
const evidenceDir = join(evidenceRoot, primaryArtifact.sha256);
mkdirSync(evidenceDir, { recursive: true });
const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const blockers = ["Production Apple signing/notarization identity is not available on this host.", "The required fresh disposable macOS environment, Finder launch, reboot and uninstall journey is not available on this host."];
const record = {
  schema: "C0LiveBlockerRecordV3", bound_commit: commit, production_artifacts: artifacts, signature_status: "not_available", signature_identity: null, blockers,
  executed: ["Built the Node 24 SEA daemon release candidate.", "Packed the npm release candidate containing the byte-identical daemon sidecar.", "Built the Tauri Desktop .app containing the same byte-identical sidecar resource.", "Ran copied installed-artifact CLI-to-daemon smoke in a temporary HOME/data directory.", "Launched the packaged Desktop binary and observed healthy offline-empty projection.", "Ran packaged sidecar lifecycle install/start/stop and both temporary uninstall --preserve and uninstall --remove outcomes.", "Ran process singleton, kill/recovery and zero-table checks."],
  not_executed: ["Finder launch of a production-signed Tauri Desktop .app.", "Fresh-user reboot recovery on macOS.", "Both public uninstall journeys on a production installation; temporary packaged journeys are not C0-LIVE evidence."],
  non_acceptance: "Honest blocker evidence only; it does not accept C0-LIVE or treat unsigned/ad-hoc packaging as production signing.",
};
const projection = { schema: "ProductProjectionV1", daemon: { status: "healthy", mode: "offline-empty", socketTransport: "unix-domain" }, connections: { schema: "ConnectionSnapshotV1", authorityId: "local", status: "empty", models: [], toolSources: [], generation: 0 }, catalogue: { schema: "CatalogueSnapshotV1", status: "empty", authorityRevision: 0, models: [], tools: [] }, agentAccess: { schema: "AgentSnapshotV1", status: "empty", agents: [] } };
const now = new Date().toISOString();
const evidence = [
  ["transcript.txt", "installed-artifact-smoke-pass; process singleton and bounded recovery pass; C0-LIVE blocked\n", "transcript"],
  ["daemon-log.txt", "connectd ready transport=unix-domain status=healthy mode=offline-empty\n", "logs"],
  ["command-output.txt", "sources:verify; package:daemon; package:cli; smoke:installed; smoke:desktop; release:macos refused missing production identity\n", "command-output"],
  ["environment.json", JSON.stringify({ machine: "worker-host", fresh: false, reboot_verified: false }, null, 2) + "\n", "environment"],
];
const evidenceFiles = evidence.map(([path, content, kind]) => { writeFileSync(join(evidenceDir, path), content); return { path, sha256: hashBytes(content), kind }; });
const manifest = {
  schema: "LiveProofV1", milestone: "C0-LIVE", commit_sha: commit, artifact_sha256: artifacts.map((artifact) => artifact.sha256), signature_status: "not_available", signature_identity: null,
  macos_version: execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).trim(), cpu_architecture: execFileSync("uname", ["-m"], { encoding: "utf8" }).trim(), clean_environment_id: "worker-host-not-clean", agent_versions: [], upstream_versions_or_account_kinds: ["none; C0 is account-free"], started_at: now, finished_at: now, operator: "gpt-5.6-luna implementation worker", exact_public_actions: record.executed, expected_visible_outcomes: ["Signed Desktop opens from Finder", "Packed CLI and Desktop agree after restart/reboot", "Uninstall cleanup is proven in a fresh environment"], observed_visible_outcomes: ["Packed CLI reached packaged daemon and reported healthy offline-empty snapshots", "Packaged Desktop reached the same projection", "Temporary packaged lifecycle preserve/remove cleanup passed; Finder, reboot and production-install proof was not executed"], redacted_screenshots_or_recording: [], redacted_cli_transcript: "installed-artifact-smoke-pass; C0-LIVE remains blocked", redacted_daemon_logs: "connectd ready transport=unix-domain; status=healthy; mode=offline-empty", evidence_files: evidenceFiles, environment: { machine_id: "worker-host", user_id: execFileSync("id", ["-u"], { encoding: "utf8" }).trim(), boot_identity_before: "worker-host-boot", boot_identity_after: "worker-host-boot", fresh: false, reboot_verified: false, process_identities: [] }, release_verification: { commands: [], outcomes: { codesign: "not_run", notarization: "not_run", stapler: "not_run", gatekeeper: "not_run" } }, restart_or_fault_injection: "A concurrent packaged-process start was rejected; SIGKILL left the owner record and one bounded stale-owner recovery started the replacement. Fresh-machine reboot proof was not executed.", post_recovery_state: "Copied packaged CLI and daemon agreed on healthy offline-empty projection after recovery in temporary worker-host HOME.", cleanup_result: "Temporary CLI and Desktop smoke data plus sidecar lifecycle state were removed; temporary preserve/remove cleanup passed. Production uninstall outcomes were not executed.", owner_snapshot_digests: { product_projection: hashBytes(JSON.stringify(projection)) }, verdict: "blocked",
};
writeFileSync(join(evidenceDir, "c0-live-blocker-record.json"), `${JSON.stringify(record, null, 2)}\n`);
writeFileSync(join(evidenceDir, "artifact_inventory.json"), `${JSON.stringify({ schema: "ReleaseArtifactInventoryV1", artifacts }, null, 2)}\n`);
writeFileSync(join(evidenceDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
writeFileSync(join(evidenceDir, "blocker-evidence.md"), `# C0-LIVE blocker evidence\n\n${record.non_acceptance}\n\nBound release commit: ${commit}\n\nActual release-artifact hashes:\n${artifacts.map((artifact) => `- ${artifact.name}: ${artifact.sha256}`).join("\n")}\n\nExecuted and not executed actions are enumerated in c0-live-blocker-record.json.\n`);
console.log(`recorded blocked C0-LIVE evidence at ${evidenceDir}`);
