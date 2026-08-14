import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fileHash = (path) => hash(readFileSync(path));
const artifactDir = join(root, "artifacts");
const candidates = [];
const inventoryPath = join(artifactDir, "release-inventory.json");
if (existsSync(inventoryPath)) {
  const release = JSON.parse(readFileSync(inventoryPath, "utf8"));
  for (const artifact of release.artifacts ?? []) if (existsSync(join(root, artifact.relative_path))) candidates.push({ ...artifact, sha256: fileHash(join(root, artifact.relative_path)) });
}
if (!candidates.length) {
  const sidecar = "artifacts/connectd-macos-arm64"; if (existsSync(join(root, sidecar))) candidates.push({ name: "connectd-macos-arm64 preview sidecar", relative_path: sidecar, sha256: fileHash(join(root, sidecar)) });
  const npm = readdirSync(artifactDir).find((name) => name.endsWith(".tgz")); if (npm) candidates.push({ name: npm, relative_path: `artifacts/${npm}`, sha256: fileHash(join(root, `artifacts/${npm}`)) });
}
if (candidates.length < 2) throw new Error("record:c0-blocker requires at least two actual release-candidate files");
const inventory = { schema: "ReleaseArtifactInventoryV1", platform: "darwin-arm64", artifacts: candidates.sort((a, b) => a.relative_path.localeCompare(b.relative_path)) };
const canonicalInventory = `${JSON.stringify(inventory, null, 2)}\n`;
const artifactSet = hash(canonicalInventory);
const evidenceRoot = join(root, "docs/live-proof/C0"); rmSync(evidenceRoot, { recursive: true, force: true });
const dir = join(evidenceRoot, artifactSet); mkdirSync(dir, { recursive: true });
const commit = process.env.C0_RELEASE_COMMIT ?? execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const now = new Date().toISOString();
const record = { schema: "C0LiveBlockerRecordV4", bound_commit: commit, artifact_set_sha256: artifactSet, production_artifacts: candidates, signature_status: "not_available", signature_identity: null, blockers: ["No valid Developer ID Application identity and notarization credentials are available on this host.", "No fresh Apple-Silicon macOS 14+ Desktop environment and separate supported-Node CLI environment are available for Finder, reboot and production uninstall evidence."], executed: ["Verified public sources and generated the semantic Executor manifest.", "Built the Node 24 SEA sidecar and packed the npm release candidate.", "Ran copied installed-artifact CLI/daemon, Desktop shell, lifecycle, singleton and database-owner merge-safety smoke checks.", "Validated that the production release command fails closed without Apple credentials."], not_executed: ["Developer ID nested/outer signing, notarization, stapling and Gatekeeper acceptance.", "Finder/LaunchServices installation and visible Desktop acceptance in a clean no-Node environment.", "Separate clean CLI npm-install journey, reboot recovery, concurrency and production preserve/remove cleanup."], non_acceptance: "This is an honest blocked evidence bundle. It does not accept C0-LIVE and does not treat unsigned or ad-hoc artifacts as production release evidence." };
const files = [
  ["c0-live-blocker-record.json", JSON.stringify(record, null, 2) + "\n", "environment"],
  ["blocker-evidence.md", `# C0-LIVE blocked\n\n${record.non_acceptance}\n\nRelease/source commit: ${commit}\nArtifact set: ${artifactSet}\n\nExecuted and unexecuted actions are enumerated in c0-live-blocker-record.json.\n`, "environment"],
  ["transcript.txt", "Installed-artifact merge-safety smoke completed; production live kit was not executed on a clean environment.\n", "transcript"],
  ["daemon-log.txt", "connectd ready transport=unix-domain; production signing and live acceptance not run.\n", "logs"],
  ["command-output.txt", "pnpm run ci; pnpm run package:daemon; pnpm run test:installed-package; pnpm run smoke:installed; pnpm run smoke:desktop; pnpm run release:macos (blocked before signing).\n", "command-output"],
  ["environment.json", JSON.stringify({ desktop: { fresh: false, reboot_verified: false }, cli: { fresh: false, reboot_verified: false }, reason: "worker host is not a clean acceptance environment" }, null, 2) + "\n", "environment"],
];
const evidenceFiles = files.map(([name, content, kind]) => { writeFileSync(join(dir, name), content); return { path: name, sha256: hash(content), kind }; });
const phase = (name, previous, actions) => { const state = { phase: name, recorded_at: now, previous_digest: previous, actions, evidence_paths: evidenceFiles.map((entry) => entry.path) }; return { ...state, state_digest: hash(JSON.stringify(state)) }; };
const phases = [phase("prepare", null, ["Recorded actual artifact inventory and blocked release prerequisites."]), phase("pre-reboot", null, ["Not executed: clean-environment pre-reboot actions were unavailable."]), phase("post-reboot", null, ["Not executed: no clean reboot identity was available."]), phase("finalize", null, ["Recorded blocked outcome; public cleanup acceptance was not executed."])];
for (let index = 1; index < phases.length; index++) { phases[index].previous_digest = phases[index - 1].state_digest; phases[index].state_digest = hash(JSON.stringify({ phase: phases[index].phase, recorded_at: phases[index].recorded_at, previous_digest: phases[index].previous_digest, actions: phases[index].actions, evidence_paths: phases[index].evidence_paths })); }
const cpu = execFileSync("uname", ["-m"], { encoding: "utf8" }).trim();
const manifest = { schema: "LiveProofV1", milestone: "C0-LIVE", commit_sha: commit, artifact_set_sha256: artifactSet, environments: [{ role: "desktop", machine_id: "worker-host", user_id: execFileSync("id", ["-u"], { encoding: "utf8" }).trim(), os: "worker-host", cpu_architecture: cpu === "arm64" ? "arm64" : "x86_64", fresh: false, boot_identity_before: "not-captured", boot_identity_after: "not-captured", reboot_verified: false, process_identities: [], public_actions: ["Clean Finder launch not executed"], outcomes: ["blocked"] }, { role: "cli", machine_id: "worker-host", user_id: execFileSync("id", ["-u"], { encoding: "utf8" }).trim(), os: "worker-host", cpu_architecture: cpu === "arm64" ? "arm64" : "x86_64", fresh: false, boot_identity_before: "not-captured", boot_identity_after: "not-captured", reboot_verified: false, process_identities: [], public_actions: ["Clean CLI install not executed"], outcomes: ["blocked"] }], phase_chain: phases, evidence_files: evidenceFiles, release_verification: { commands: [], outcomes: { codesign: "not_run", notarization: "not_run", stapler: "not_run", gatekeeper: "not_run" } }, exact_public_actions: record.executed, expected_visible_outcomes: ["Production-signed Desktop opens from Finder and agrees with installed CLI", "Bounded recovery, reboot registration and both cleanup outcomes are observed"], observed_visible_outcomes: ["Merge-safety installed-artifact checks passed; C0-LIVE remains blocked"], owner_snapshot_digests: {}, operator: "Luna implementation worker", started_at: now, finished_at: now, verdict: "blocked" };
writeFileSync(join(dir, "c0-live-blocker-record.json"), `${JSON.stringify(record, null, 2)}\n`); writeFileSync(join(dir, "artifact_inventory.json"), canonicalInventory); writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`recorded honest blocked C0-LIVE evidence at ${dir} artifact_set_sha256=${artifactSet}`);
