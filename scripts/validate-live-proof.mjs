import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const root = new URL("..", import.meta.url).pathname;
const proofRoot = resolve(process.argv[2] ?? join(root, "docs/live-proof"));
const artifactRoot = process.argv[3] ? resolve(process.argv[3]) : process.env.LIVE_PROOF_ARTIFACT_ROOT;
const schema = JSON.parse(readFileSync(join(root, "docs/live-proof/schema/live-proof-v1.schema.json"), "utf8"));
const ajv = new Ajv2020({ allErrors: true, strict: true }); addFormats(ajv);
const validateSchema = ajv.compile(schema);
const sha = (value) => createHash("sha256").update(value).digest("hex");
const fileSha = (path) => sha(readFileSync(path));
const digest = (value) => sha(Buffer.from(value));
const safePath = (value) => typeof value === "string" && value.length > 0 && !isAbsolute(value) && !value.includes("\\") && !value.split("/").includes("..") && !value.startsWith(".");
const json = (path) => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; } };
const secretPattern = /(sk-[A-Za-z0-9]{16,}|BEGIN (RSA|EC|OPENSSH) PRIVATE KEY|access_token|refresh_token|client_secret|api[_-]?key\s*[:=]|password\s*[:=])/i;
const failures = [];
const counts = { pass: 0, blocked: 0, fail: 0 };
const canonicalInventory = (inventory) => `${JSON.stringify({ schema: inventory.schema, platform: inventory.platform, artifacts: [...inventory.artifacts].sort((a, b) => a.relative_path.localeCompare(b.relative_path)) }, null, 2)}\n`;
const readFiles = (directory, prefix = "") => {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name); const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...readFiles(path, rel)); else files.push(rel);
  }
  return files;
};
const ancestor = (commit) => {
  try { execFileSync("git", ["cat-file", "-e", `${commit}^{commit}`], { cwd: root, stdio: "ignore" }); execFileSync("git", ["merge-base", "--is-ancestor", commit, "HEAD"], { cwd: root, stdio: "ignore" }); return true; } catch { return false; }
};
const pathWithinRoot = (base, path) => resolve(base, path).startsWith(`${resolve(base)}${process.platform === "win32" ? "\\" : "/"}`);
const artifactBy = (inventory, predicate) => inventory.artifacts.find((artifact) => predicate(artifact));
const fileForEvidence = (dir, evidencePath) => join(dir, evidencePath);
const actualSidecars = (rootPath, inventory) => {
  const zip = artifactBy(inventory, (item) => item.relative_path.endsWith(".zip"));
  const npm = artifactBy(inventory, (item) => item.relative_path.endsWith(".tgz"));
  if (!zip || !npm) throw new Error("C0 inventory must contain one Desktop ZIP and one npm tarball");
  const zipSidecar = execFileSync("unzip", ["-p", join(rootPath, zip.relative_path), "Enclavis Connect.app/Contents/MacOS/connectd"], { cwd: root, maxBuffer: 128 * 1024 * 1024 });
  const npmSidecar = execFileSync("tar", ["-xOf", join(rootPath, npm.relative_path), "package/dist/runtime/connectd-macos-arm64"], { cwd: root, maxBuffer: 128 * 1024 * 1024 });
  return { zip, npm, zipSidecar: sha(zipSidecar), npmSidecar: sha(npmSidecar) };
};
const checkEvidence = (manifest, dir, manifestPath, pass) => {
  const byPath = new Map();
  for (const entry of manifest.evidence_files ?? []) {
    if (!safePath(entry.path) || byPath.has(entry.path)) { failures.push(`${manifestPath}: unsafe or duplicate evidence path`); continue; }
    byPath.set(entry.path, entry);
    const path = fileForEvidence(dir, entry.path);
    if (!existsSync(path) || !lstatSync(path).isFile()) { failures.push(`${manifestPath}: missing evidence ${entry.path}`); continue; }
    if (fileSha(path) !== entry.sha256) failures.push(`${manifestPath}: evidence digest mismatch ${entry.path}`);
    if (secretPattern.test(readFileSync(path, "utf8"))) failures.push(`${manifestPath}: secret-like content in ${entry.path}`);
  }
  for (const file of readFiles(dir)) {
    if (["manifest.json", "artifact_inventory.json"].includes(file)) continue;
    if (!byPath.has(file)) failures.push(`${manifestPath}: unlisted evidence file ${file}`);
    if (secretPattern.test(readFileSync(join(dir, file), "utf8"))) failures.push(`${manifestPath}: secret-like content in ${file}`);
  }
  const referenced = new Set((manifest.phase_chain ?? []).flatMap((phase) => phase.evidence_paths ?? []));
  for (const command of manifest.release_verification?.commands ?? []) referenced.add(command.output_path);
  for (const entry of manifest.evidence_files ?? []) {
    if (!referenced.has(entry.path)) failures.push(`${manifestPath}: evidence is not phase/release referenced ${entry.path}`);
  }
  if (pass) {
    for (const purpose of ["visible_empty_state", "cleanup_preserve", "cleanup_remove"]) {
      if (!manifest.evidence_files.some((entry) => entry.purpose === purpose && ["screenshot", "recording"].includes(entry.kind))) failures.push(`${manifestPath}: pass requires visual evidence purpose ${purpose}`);
    }
    for (const kind of ["transcript", "logs", "command-output", "environment"]) if (!manifest.evidence_files.some((entry) => entry.kind === kind)) failures.push(`${manifestPath}: pass requires ${kind} evidence`);
  }
};
const checkPhases = (manifest, manifestPath, pass) => {
  const phases = manifest.phase_chain ?? []; let previous = null; let previousTime = -Infinity;
  for (const phase of phases) {
    const time = Date.parse(phase.recorded_at);
    if (!Number.isFinite(time) || time < previousTime) failures.push(`${manifestPath}: phase timestamps are not chronological`);
    if (phase.previous_digest !== previous) failures.push(`${manifestPath}: phase predecessor mismatch at ${phase.phase}`);
    const state = { phase: phase.phase, recorded_at: phase.recorded_at, previous_digest: phase.previous_digest, evidence_paths: phase.evidence_paths };
    if (digest(JSON.stringify(state)) !== phase.state_digest) failures.push(`${manifestPath}: phase digest mismatch at ${phase.phase}`);
    previous = phase.state_digest; previousTime = time;
  }
  if (pass && phases.map((phase) => phase.phase).join(",") !== "prepare,pre-reboot,post-reboot,finalize") failures.push(`${manifestPath}: pass requires the complete ordered phase chain`);
};
const checkEnvironment = (environment, manifest, manifestPath, pass) => {
  if (!pass) return;
  if (!/^macOS (1[4-9]|[2-9][0-9])(?:\.|$)/.test(environment.os) || environment.cpu_architecture !== "arm64" || !environment.fresh || !environment.reboot_verified || environment.boot_identity_before === environment.boot_identity_after) failures.push(`${manifestPath}: environment ${environment.role} is not a fresh arm64 macOS 14+ rebooted environment`);
  if (environment.preflight.source_checkout !== "absent" || environment.preflight.prior_connect_state !== "absent" || environment.preflight.state_directory.split("/").at(-1) !== manifest.artifact_set_sha256) failures.push(`${manifestPath}: environment ${environment.role} preflight is not clean and artifact-bound`);
  if (environment.role === "desktop" && environment.preflight.node !== "absent") failures.push(`${manifestPath}: Desktop leg must prove Node absence`);
  if (environment.role === "cli" && (environment.preflight.node !== "supported" || environment.preflight.npm_install !== "exact_tarball" || !environment.preflight.installed_bin)) failures.push(`${manifestPath}: CLI leg must prove supported Node/npm install/installed bin`);
  if (environment.process_identities.length !== 1 || environment.recovery.process_count_before !== 1 || environment.recovery.process_count_after !== 1 || environment.recovery.sqlite_owner_count !== 1 || environment.recovery.restart_ms > environment.recovery.restart_bound_ms) failures.push(`${manifestPath}: environment ${environment.role} lacks singleton bounded recovery evidence`);
  if (environment.process_identities.some((process) => process.executable_sha256 !== process.signed_sidecar_sha256 || process.signed_sidecar_sha256 !== manifest.release_verification.sidecar_sha256)) failures.push(`${manifestPath}: environment ${environment.role} process bytes are not bound to the signed sidecar`);
  if (environment.cleanup.preserve.service !== "removed" || environment.cleanup.preserve.state !== "preserved" || environment.cleanup.remove.service !== "removed" || environment.cleanup.remove.state !== "removed") failures.push(`${manifestPath}: environment ${environment.role} lacks both cleanup outcomes`);
};
const checkBundle = (manifestPath, dir) => {
  try {
    const manifest = json(manifestPath); if (!manifest) throw new Error("invalid manifest JSON");
    const valid = validateSchema(manifest);
    if (!valid) for (const error of validateSchema.errors ?? []) failures.push(`${manifestPath}: schema ${error.instancePath || "/"} ${error.message}`);
    const verdict = manifest.verdict;
    if (!(verdict in counts)) { failures.push(`${manifestPath}: invalid verdict`); counts.fail++; return; }
    const inventoryPath = join(dir, "artifact_inventory.json"); const inventory = json(inventoryPath);
    if (!inventory || inventory.schema !== "ReleaseArtifactInventoryV1" || inventory.platform !== "darwin-arm64" || !Array.isArray(inventory.artifacts)) throw new Error("missing release artifact inventory");
    if (inventory.artifacts.length !== 2 || inventory.artifacts.filter((item) => item.relative_path.endsWith(".zip")).length !== 1 || inventory.artifacts.filter((item) => item.relative_path.endsWith(".tgz")).length !== 1) throw new Error("C0 inventory must contain exactly one Finder ZIP and one npm tarball");
    const seen = new Set(); for (const artifact of inventory.artifacts) { if (!safePath(artifact.relative_path) || seen.has(artifact.relative_path) || !/^[0-9a-f]{64}$/.test(artifact.sha256)) throw new Error("invalid release artifact inventory entry"); seen.add(artifact.relative_path); }
    if (digest(canonicalInventory(inventory)) !== manifest.artifact_set_sha256 || dir.split("/").at(-1) !== manifest.artifact_set_sha256) throw new Error("artifact set digest or evidence directory binding mismatch");
    if (artifactRoot) for (const artifact of inventory.artifacts) { if (!pathWithinRoot(artifactRoot, artifact.relative_path)) throw new Error("artifact path escapes supplied root"); const path = join(artifactRoot, artifact.relative_path); if (!existsSync(path) || fileSha(path) !== artifact.sha256) throw new Error(`supplied artifact mismatch ${artifact.relative_path}`); }
    if (!/^[0-9a-f]{40}$/.test(manifest.commit_sha) || !ancestor(manifest.commit_sha)) throw new Error("release/source commit is not an existing ancestor");
    const started = Date.parse(manifest.started_at); const finished = Date.parse(manifest.finished_at); if (!Number.isFinite(started) || !Number.isFinite(finished) || started > finished) throw new Error("manifest timestamps are not chronological");
    if (verdict === "pass" && Date.parse(manifest.expires_at) <= Date.now()) throw new Error("pass proof is expired");
    const roles = manifest.environments.map((environment) => environment.role); if (new Set(roles).size !== 2 || !roles.includes("desktop") || !roles.includes("cli") || manifest.environments[0].machine_id === manifest.environments[1].machine_id) throw new Error("C0 requires distinct desktop and CLI machines");
    checkEvidence(manifest, dir, manifestPath, verdict === "pass"); checkPhases(manifest, manifestPath, verdict === "pass");
    if (verdict === "pass") {
      if (!artifactRoot) throw new Error("pass requires an immutable artifact root");
      const sidecars = actualSidecars(artifactRoot, inventory); if (sidecars.zipSidecar !== sidecars.npmSidecar || sidecars.zipSidecar !== manifest.release_verification.sidecar_sha256) throw new Error("ZIP/npm sidecar bytes are not identical to release verification");
      if (manifest.release_verification.zip_sha256 !== artifactBy(inventory, (item) => item.relative_path.endsWith(".zip")).sha256 || manifest.release_verification.npm_sha256 !== artifactBy(inventory, (item) => item.relative_path.endsWith(".tgz")).sha256) throw new Error("release verification is not bound to inventory artifacts");
      if (!/^Developer ID Application: .+\([A-Z0-9]+\)$/.test(manifest.release_verification.identity)) throw new Error("pass requires exact Developer ID identity");
      if (Object.values(manifest.release_verification.outcomes).some((value) => value !== "pass") || manifest.release_verification.commands.some((command) => command.status !== "pass")) throw new Error("pass requires complete release verification");
      for (const key of ["connections", "catalogue", "agent_access", "desktop_projection", "cli_projection"]) if (!/^[0-9a-f]{64}$/.test(manifest.owner_snapshot_digests[key])) throw new Error(`missing owner snapshot ${key}`);
      if (!manifest.snapshot_agreement.desktop_cli || !manifest.snapshot_agreement.owners || manifest.owner_snapshot_digests.desktop_projection !== manifest.owner_snapshot_digests.cli_projection || manifest.environments.some((environment) => environment.snapshot_agreement_digest !== manifest.owner_snapshot_digests.desktop_projection)) throw new Error("snapshot agreement is not proven");
      for (const environment of manifest.environments) checkEnvironment(environment, manifest, manifestPath, true);
      const releasePaths = new Set(manifest.release_verification.commands.map((command) => command.output_path)); for (const command of manifest.release_verification.commands) { const path = join(dir, command.output_path); if (!existsSync(path) || fileSha(path) !== command.output_sha256 || !manifest.evidence_files.some((entry) => entry.path === command.output_path && entry.kind === "command-output" && entry.phase === "release")) throw new Error(`release command output is not evidence-bound ${command.output_path}`); }
      if (!releasePaths.size) throw new Error("pass requires release command outputs");
    }
    counts[verdict]++;
  } catch (error) { failures.push(`${manifestPath}: ${error instanceof Error ? error.message : String(error)}`); counts.fail++; }
};

if (!existsSync(proofRoot)) failures.push(`${proofRoot}: evidence root does not exist`);
else for (const milestone of readdirSync(proofRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name !== "schema")) for (const artifact of readdirSync(join(proofRoot, milestone.name), { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
  const dir = join(proofRoot, milestone.name, artifact.name); const manifest = join(dir, "manifest.json"); if (existsSync(manifest)) checkBundle(manifest, dir); else failures.push(`${dir}: missing manifest.json`);
}
if (failures.length) { console.error(failures.join("\n")); console.error(`LiveProofV1 validation: pass=${counts.pass} blocked=${counts.blocked} fail=${counts.fail}`); process.exit(1); }
console.log(`LiveProofV1 validation: pass=${counts.pass} blocked=${counts.blocked} fail=${counts.fail}`);
