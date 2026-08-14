import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { isAbsolute, join, relative, resolve } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const root = new URL("..", import.meta.url).pathname;
const proofRoot = resolve(process.argv[2] ?? join(root, "docs/live-proof"));
const artifactRoot = process.argv[3] || process.env.LIVE_PROOF_ARTIFACT_ROOT;
const schema = JSON.parse(readFileSync(join(root, "docs/live-proof/schema/live-proof-v1.schema.json"), "utf8"));
const ajv = new Ajv2020({ allErrors: true, strict: true }); addFormats(ajv);
const checkSchema = ajv.compile(schema);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const textDigest = (value) => digest(Buffer.from(value));
const safe = (path) => typeof path === "string" && path.length > 0 && !isAbsolute(path) && !path.includes("\\") && !path.split("/").includes("..") && !path.startsWith(".");
const json = (path) => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; } };
const hashPath = (path) => {
  const stat = lstatSync(path); if (stat.isFile()) return digest(readFileSync(path));
  if (!stat.isDirectory()) throw new Error(`unsupported path ${path}`);
  const hash = createHash("sha256"); for (const name of readdirSync(path).sort()) hash.update(name).update(hashPath(join(path, name))); return hash.digest("hex");
};
const canonicalInventory = (inventory) => `${JSON.stringify({ schema: inventory.schema, platform: inventory.platform, artifacts: [...inventory.artifacts].sort((a, b) => a.relative_path.localeCompare(b.relative_path)) }, null, 2)}\n`;
const secret = /(sk-[A-Za-z0-9]{16,}|BEGIN (RSA|EC|OPENSSH) PRIVATE KEY|access_token|refresh_token|client_secret|api[_-]?key\s*[:=]|password\s*[:=])/i;
const bypass = /source tree|dev server|fixture|mock|seeded|test-only|prepared config/i;
const failures = [];
const counts = { pass: 0, blocked: 0, fail: 0 };
const readFiles = (dir, prefix = "") => {
  const output = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) { const path = join(dir, entry.name); const rel = join(prefix, entry.name); if (entry.isDirectory()) output.push(...readFiles(path, rel)); else output.push(rel); }
  return output;
};
const ancestor = (commit) => {
  try { execFileSync("git", ["cat-file", "-e", `${commit}^{commit}`], { cwd: root, stdio: "ignore" }); execFileSync("git", ["merge-base", "--is-ancestor", commit, "HEAD"], { cwd: root, stdio: "ignore" }); return true; } catch { return false; }
};
const checkEvidence = (manifest, dir, manifestPath, pass) => {
  const entries = new Map();
  for (const entry of manifest.evidence_files) {
    if (!safe(entry.path) || entries.has(entry.path)) { failures.push(`${manifestPath}: unsafe or duplicate evidence path ${entry.path}`); continue; }
    entries.set(entry.path, entry);
    const path = join(dir, entry.path);
    if (!existsSync(path) || !lstatSync(path).isFile()) { failures.push(`${manifestPath}: missing evidence ${entry.path}`); continue; }
    if (hashPath(path) !== entry.sha256) failures.push(`${manifestPath}: evidence digest mismatch ${entry.path}`);
  }
  for (const file of readFiles(dir)) {
    if (["manifest.json", "artifact_inventory.json"].includes(file)) continue;
    if (!entries.has(file)) failures.push(`${manifestPath}: unlisted evidence file ${file}`);
    const bytes = readFileSync(join(dir, file));
    if (secret.test(bytes.toString("utf8"))) failures.push(`${manifestPath}: secret-like content in ${file}`);
  }
  const kinds = new Set(manifest.evidence_files.map((entry) => entry.kind));
  if (pass && !["screenshot", "recording"].some((kind) => kinds.has(kind))) failures.push(`${manifestPath}: pass requires screenshot or recording evidence`);
  if (pass && !["transcript", "logs", "command-output", "environment"].every((kind) => kinds.has(kind))) failures.push(`${manifestPath}: pass requires transcript, logs, command output and environment evidence`);
  const referenced = new Set(manifest.phase_chain.flatMap((phase) => phase.evidence_paths ?? []));
  for (const entry of manifest.evidence_files.filter((item) => item.kind === "screenshot" || item.kind === "recording")) if (!referenced.has(entry.path)) failures.push(`${manifestPath}: visual evidence is not referenced by a phase`);
};
const checkPhases = (manifest, manifestPath, pass) => {
  let previous = null;
  const expected = ["prepare", "pre-reboot", "post-reboot", "finalize"];
  if (pass && manifest.phase_chain.map((item) => item.phase).join(",") !== expected.join(",")) failures.push(`${manifestPath}: pass requires ordered prepare/pre-reboot/post-reboot/finalize phases`);
  for (const phase of manifest.phase_chain) {
    if (phase.previous_digest !== previous) failures.push(`${manifestPath}: phase chain predecessor mismatch at ${phase.phase}`);
    const state = { phase: phase.phase, recorded_at: phase.recorded_at, previous_digest: phase.previous_digest, actions: phase.actions, evidence_paths: phase.evidence_paths ?? [] };
    if (textDigest(JSON.stringify(state)) !== phase.state_digest) failures.push(`${manifestPath}: phase state digest mismatch at ${phase.phase}`);
    previous = phase.state_digest;
  }
};
const checkBundle = (manifestPath, dir) => {
  const manifest = json(manifestPath);
  if (!manifest) { failures.push(`${manifestPath}: invalid JSON`); return; }
  if (secret.test(readFileSync(manifestPath, "utf8"))) failures.push(`${manifestPath}: secret-like content in manifest`);
  const valid = checkSchema(manifest);
  if (!valid) for (const error of checkSchema.errors ?? []) failures.push(`${manifestPath}: schema ${error.instancePath || "/"} ${error.message}`);
  const verdict = manifest.verdict;
  if (!(verdict in counts)) { failures.push(`${manifestPath}: invalid verdict`); counts.fail++; return; }
  const inventoryPath = join(dir, "artifact_inventory.json"); const inventory = json(inventoryPath);
  if (existsSync(inventoryPath) && secret.test(readFileSync(inventoryPath, "utf8"))) failures.push(`${manifestPath}: secret-like content in artifact inventory`);
  if (!inventory || inventory.schema !== "ReleaseArtifactInventoryV1" || !Array.isArray(inventory.artifacts) || inventory.artifacts.length < 1) failures.push(`${manifestPath}: missing release artifact inventory`);
  else {
    if (textDigest(canonicalInventory(inventory)) !== manifest.artifact_set_sha256) failures.push(`${manifestPath}: artifact_set_sha256 does not bind canonical inventory`);
    if (dir.split("/").at(-1) !== manifest.artifact_set_sha256) failures.push(`${manifestPath}: evidence directory is not named for artifact_set_sha256`);
    const seen = new Set(); for (const artifact of inventory.artifacts) {
      if (!safe(artifact.relative_path) || seen.has(artifact.relative_path) || !/^[0-9a-f]{64}$/.test(artifact.sha256)) failures.push(`${manifestPath}: invalid/duplicate artifact inventory entry`); seen.add(artifact.relative_path);
      if (/evidence|manifest|blocker|record/i.test(artifact.name)) failures.push(`${manifestPath}: evidence is not a release artifact`);
      if (artifactRoot) { const path = join(resolve(artifactRoot), artifact.relative_path); if (!existsSync(path) || hashPath(path) !== artifact.sha256) failures.push(`${manifestPath}: supplied artifact root mismatch ${artifact.name}`); }
    }
  }
  if (!/^[0-9a-f]{40}$/.test(manifest.commit_sha) || !ancestor(manifest.commit_sha)) failures.push(`${manifestPath}: release/source commit is not an existing ancestor`);
  if (Date.parse(manifest.started_at) > Date.parse(manifest.finished_at)) failures.push(`${manifestPath}: timestamps are not chronological`);
  checkEvidence(manifest, dir, manifestPath, verdict === "pass"); checkPhases(manifest, manifestPath, verdict === "pass");
  if (verdict === "pass") {
    if (!artifactRoot) failures.push(`${manifestPath}: pass requires an explicit artifact root`);
    if (!manifest.environments.some((env) => env.role === "desktop") || !manifest.environments.some((env) => env.role === "cli")) failures.push(`${manifestPath}: pass requires desktop and CLI environments`);
    for (const env of manifest.environments) {
      if (!env.fresh || !env.reboot_verified || env.boot_identity_before === env.boot_identity_after || !env.process_identities.length) failures.push(`${manifestPath}: pass environment ${env.role} is not fresh/rebooted with process evidence`);
      for (const process of env.process_identities) if (!/^[0-9a-f]{64}$/.test(process.executable_sha256)) failures.push(`${manifestPath}: invalid executable byte digest`);
    }
    if (Object.values(manifest.release_verification.outcomes).some((value) => value !== "pass") || manifest.release_verification.commands.some((command) => command.status !== "pass")) failures.push(`${manifestPath}: pass requires successful release verification commands`);
    if (!manifest.owner_snapshot_digests || !Object.keys(manifest.owner_snapshot_digests).length) failures.push(`${manifestPath}: pass requires owner snapshot digests`);
    const actionText = JSON.stringify(manifest).toLowerCase(); for (const term of ["finder", "desktop", "cli", "connectd", "concurrent", "terminate", "reboot", "preserve", "remove"]) if (!actionText.includes(term)) failures.push(`${manifestPath}: missing required public action ${term}`);
    if (bypass.test(JSON.stringify(manifest))) failures.push(`${manifestPath}: bypass language in pass evidence`);
  }
  if (verdict === "blocked" && artifactRoot) { /* supplied roots are still checked above; blocked is never accepted */ }
  if (valid && !failures.some((failure) => failure.startsWith(manifestPath))) counts[verdict]++;
};

if (!existsSync(proofRoot)) failures.push(`${proofRoot}: evidence directory does not exist`);
else for (const milestone of readdirSync(proofRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name !== "schema")) for (const artifact of readdirSync(join(proofRoot, milestone.name), { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
  const dir = join(proofRoot, milestone.name, artifact.name); const manifest = join(dir, "manifest.json"); if (existsSync(manifest)) checkBundle(manifest, dir); else failures.push(`${dir}: missing manifest.json`);
}
if (failures.length) { console.error(failures.join("\n")); console.error(`LiveProofV1 validation: pass=${counts.pass} blocked=${counts.blocked} fail=${counts.fail}`); process.exit(1); }
console.log(`LiveProofV1 validation: pass=${counts.pass} blocked=${counts.blocked} fail=${counts.fail}`);
