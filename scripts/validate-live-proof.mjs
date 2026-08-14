import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, relative, resolve } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const root = new URL("..", import.meta.url).pathname;
const proofRoot = resolve(process.argv[2] ?? join(root, "docs/live-proof"));
const schema = JSON.parse(readFileSync(join(root, "docs/live-proof/schema/live-proof-v1.schema.json"), "utf8"));
const ajv = new Ajv2020({ allErrors: true, strict: true });
addFormats(ajv);
const validateSchema = ajv.compile(schema);
const secretPattern = /(sk-[A-Za-z0-9]{16,}|BEGIN (RSA|EC|OPENSSH) PRIVATE KEY|access_token|refresh_token|client_secret|api[_-]?key\s*[:=])/i;
const bypassPattern = /source tree|dev server|fixture|mock|seeded|test-only|prepared config/i;
const sha256Bytes = (bytes) => createHash("sha256").update(bytes).digest("hex");
const hashPath = (path) => {
  const stat = lstatSync(path);
  if (stat.isFile()) return sha256Bytes(readFileSync(path));
  if (!stat.isDirectory()) throw new Error(`unsupported artifact path ${path}`);
  const hash = createHash("sha256");
  for (const name of readdirSync(path).sort()) {
    const child = join(path, name);
    hash.update(relative(path, child));
    hash.update(hashPath(child));
  }
  return hash.digest("hex");
};
const gitCommit = () => {
  try { return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(); } catch { return undefined; }
};
const readJson = (path) => {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; }
};
const failures = [];
const counts = { pass: 0, fail: 0, blocked: 0 };
const evidenceFiles = new Set(["manifest.json", "artifact_inventory.json", "blocker-evidence.md", "c0-live-blocker-record.json"]);
const validateBundle = (manifestPath, artifactDir) => {
  const manifest = readJson(manifestPath);
  if (!manifest) { failures.push(`${manifestPath}: invalid JSON`); return; }
  const valid = validateSchema(manifest);
  if (!valid) for (const error of validateSchema.errors ?? []) failures.push(`${manifestPath}: schema ${error.instancePath || "/"} ${error.message}`);
  const verdict = manifest.verdict;
  if (verdict in counts) counts[verdict] += 1;
  else return;
  const directoryHash = artifactDir.split("/").at(-1);
  if (!manifest.artifact_sha256?.includes(directoryHash)) failures.push(`${manifestPath}: evidence directory is not bound to an artifact hash`);
  if (!/^[0-9a-f]{40}$/.test(manifest.commit_sha) || !manifest.commit_sha) failures.push(`${manifestPath}: commit_sha is not a real git commit`);
  else {
    try { execFileSync("git", ["cat-file", "-e", `${manifest.commit_sha}^{commit}`], { cwd: root, stdio: "ignore" }); }
    catch { failures.push(`${manifestPath}: commit_sha does not identify a commit in the repository`); }
  }
  if (manifest.started_at && manifest.finished_at && Date.parse(manifest.started_at) > Date.parse(manifest.finished_at)) failures.push(`${manifestPath}: timestamps are not chronological`);
  const allText = JSON.stringify(manifest);
  if (secretPattern.test(allText)) failures.push(`${manifestPath}: secret-like content`);
  const inventoryPath = join(artifactDir, "artifact_inventory.json");
  const inventory = existsSync(inventoryPath) ? readJson(inventoryPath) : undefined;
  const actualArtifacts = inventory?.artifacts ?? [];
  if (inventory && (!Array.isArray(actualArtifacts) || actualArtifacts.some((entry) => typeof entry?.name !== "string" || !/^[0-9a-f]{64}$/.test(entry.sha256)))) failures.push(`${inventoryPath}: invalid artifact inventory`);
  if (actualArtifacts.some((entry) => /manifest|blocker|evidence|record/i.test(entry.name))) failures.push(`${manifestPath}: evidence files cannot be release artifacts`);
  const artifactHashes = new Set(actualArtifacts.map((entry) => entry.sha256));
  if (inventory && (artifactHashes.size !== manifest.artifact_sha256.length || [...artifactHashes].some((digest) => !manifest.artifact_sha256.includes(digest)))) failures.push(`${manifestPath}: manifest artifact hashes do not equal the artifact inventory`);
  if (verdict === "pass") {
    if (manifest.signature_status !== "signed" || !manifest.signature_identity || /placeholder|test|unknown|not available/i.test(manifest.signature_identity)) failures.push(`${manifestPath}: pass requires a non-placeholder signed identity`);
    if (!manifest.clean_environment_id || /worker|not.clean|source|dev|fixture|mock|seed/i.test(manifest.clean_environment_id)) failures.push(`${manifestPath}: pass requires a real clean environment`);
    if (!actualArtifacts.length) failures.push(`${manifestPath}: pass requires an artifact directory and inventory`);
    for (const entry of actualArtifacts) {
      const artifactPath = join(artifactDir, entry.name);
      if (!existsSync(artifactPath)) failures.push(`${manifestPath}: release artifact ${entry.name} is missing`);
      else if (hashPath(artifactPath) !== entry.sha256) failures.push(`${manifestPath}: release artifact ${entry.name} digest mismatch`);
    }
    const actionText = `${manifest.exact_public_actions.join(" ")} ${manifest.expected_visible_outcomes.join(" ")} ${manifest.observed_visible_outcomes.join(" ")} ${manifest.restart_or_fault_injection} ${manifest.post_recovery_state} ${manifest.cleanup_result}`.toLowerCase();
    for (const term of ["desktop", "finder", "connectd", "cli", "concurrent", "restart", "reboot", "uninstall", "preserv", "remov"]) if (!actionText.includes(term)) failures.push(`${manifestPath}: C0 pass evidence is missing required public action/outcome term ${term}`);
    if (!/kill|terminate|fault injection|process-level/.test(manifest.restart_or_fault_injection.toLowerCase())) failures.push(`${manifestPath}: pass evidence lacks process-level restart/fault proof`);
    if (!manifest.redacted_screenshots_or_recording.length || manifest.redacted_screenshots_or_recording.some((entry) => !/sha256:[0-9a-f]{64}/.test(entry))) failures.push(`${manifestPath}: pass requires content-hashed screenshot/recording evidence`);
    if (!Object.keys(manifest.owner_snapshot_digests ?? {}).length) failures.push(`${manifestPath}: pass requires owner snapshot digests`);
    if (bypassPattern.test(allText)) failures.push(`${manifestPath}: pass evidence contains a source/dev/mock/fixture/seed bypass`);
    if (!/preserv/i.test(manifest.cleanup_result) || !/remov/i.test(manifest.cleanup_result)) failures.push(`${manifestPath}: pass requires both uninstall cleanup outcomes`);
    if (!manifest.commit_sha || manifest.commit_sha !== gitCommit()) failures.push(`${manifestPath}: pass commit does not match the current repository`);
  } else if (verdict === "blocked") {
    if (!inventory) failures.push(`${manifestPath}: blocked proof must carry actual release-artifact inventory even without binaries`);
    for (const entry of actualArtifacts) {
      const artifactPath = join(artifactDir, entry.name);
      if (existsSync(artifactPath) && hashPath(artifactPath) !== entry.sha256) failures.push(`${manifestPath}: present blocked artifact ${entry.name} digest mismatch`);
    }
  }
  if (existsSync(inventoryPath) && secretPattern.test(readFileSync(inventoryPath, "utf8"))) failures.push(`${inventoryPath}: secret-like content`);
};

if (!existsSync(proofRoot)) failures.push(`${proofRoot}: evidence directory does not exist`);
else for (const milestoneEntry of readdirSync(proofRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name !== "schema")) {
  for (const artifactEntry of readdirSync(join(proofRoot, milestoneEntry.name), { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
    const dir = join(proofRoot, milestoneEntry.name, artifactEntry.name);
    const manifestPath = join(dir, "manifest.json");
    if (!existsSync(manifestPath)) failures.push(`${dir}: missing manifest.json`);
    else validateBundle(manifestPath, dir);
    for (const file of readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile() && !evidenceFiles.has(entry.name))) {
      if (secretPattern.test(readFileSync(join(dir, file.name), "utf8"))) failures.push(`${join(dir, file.name)}: secret-like content`);
    }
  }
}
if (failures.length) {
  console.error(`LiveProofV1 validation: pass=${counts.pass} blocked=${counts.blocked} fail=${counts.fail}`);
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log(`LiveProofV1 validation: pass=${counts.pass} blocked=${counts.blocked} fail=${counts.fail}`);
