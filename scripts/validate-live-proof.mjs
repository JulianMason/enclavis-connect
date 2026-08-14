import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

const root = new URL("..", import.meta.url).pathname;
const proofRoot = resolve(process.argv[2] ?? join(root, "docs/live-proof"));
const failures = [];
let bundleCount = 0;
const secretPattern = /(sk-[A-Za-z0-9]{16,}|BEGIN (RSA|EC|OPENSSH) PRIVATE KEY|access_token|refresh_token|client_secret|api[_-]?key\s*[:=])/i;
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const checkManifest = (manifestPath, artifactDir) => {
  let manifest;
  try { manifest = JSON.parse(readFileSync(manifestPath, "utf8")); } catch { failures.push(`${manifestPath}: invalid JSON`); return; }
  const required = ["schema", "milestone", "commit_sha", "artifact_sha256", "signature_status", "signature_identity", "macos_version", "cpu_architecture", "clean_environment_id", "agent_versions", "upstream_versions_or_account_kinds", "started_at", "finished_at", "operator", "exact_public_actions", "expected_visible_outcomes", "observed_visible_outcomes", "redacted_screenshots_or_recording", "redacted_cli_transcript", "redacted_daemon_logs", "restart_or_fault_injection", "post_recovery_state", "cleanup_result", "owner_snapshot_digests", "verdict"];
  for (const key of required) if (!(key in manifest)) failures.push(`${manifestPath}: missing ${key}`);
  if (manifest.schema !== "LiveProofV1") failures.push(`${manifestPath}: wrong schema`);
  if (manifest.verdict === "pass" && manifest.signature_status !== "signed") failures.push(`${manifestPath}: pass requires signed evidence`);
  if (manifest.verdict === "pass" && /fixture|mock|source tree|dev server|seeded/i.test(`${manifest.redacted_cli_transcript} ${manifest.redacted_daemon_logs} ${manifest.observed_visible_outcomes}`)) failures.push(`${manifestPath}: fixture/dev evidence cannot pass`);
  const actionText = JSON.stringify(manifest);
  if (secretPattern.test(actionText)) failures.push(`${manifestPath}: secret-like content`);
  for (const digest of manifest.artifact_sha256 ?? []) {
    const matches = readdirSync(artifactDir, { withFileTypes: true }).filter((entry) => entry.isFile() && !entry.name.endsWith("manifest.json")).map((entry) => join(artifactDir, entry.name)).filter((path) => sha256(path) === digest);
    if (matches.length !== 1) failures.push(`${manifestPath}: artifact digest ${digest} does not match exactly one file`);
  }
};
if (!existsSync(proofRoot)) failures.push(`${proofRoot}: evidence directory does not exist`);
else for (const milestone of readdirSync(proofRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
  for (const artifact of readdirSync(join(proofRoot, milestone.name), { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
    const dir = join(proofRoot, milestone.name, artifact.name);
    bundleCount += 1;
    const manifest = join(dir, "manifest.json");
    if (!existsSync(manifest)) failures.push(`${dir}: missing manifest.json`);
    else checkManifest(manifest, dir);
    const files = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile());
    for (const file of files) if (secretPattern.test(readFileSync(join(dir, file.name), "utf8"))) failures.push(`${join(dir, file.name)}: secret-like content`);
  }
}
if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
console.log(`LiveProofV1 validation: ${bundleCount} bundle(s) validated; schema/validator clean`);
