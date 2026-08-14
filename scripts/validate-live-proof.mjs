#!/usr/bin/env node
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { artifactSetDigest, canonicalDigest, canonicalInventoryBytes, compareBytes } from "./c0-live-canonical.mjs";

const moduleDirectory = new URL(".", import.meta.url).pathname;
// The exported collector kit places its bundled validator beside the schemas;
// the source checkout keeps them under docs/. This is one locator rule for
// both forms, not a dependency on the source tree at acceptance time.
const root = existsSync(join(moduleDirectory, "live-proof-v1.schema.json"))
  ? moduleDirectory
  : new URL("..", import.meta.url).pathname;
const args = process.argv.slice(2);
const requirePass = args.includes("--require-pass");
const passArg = (flag) => { const index = args.indexOf(flag); return index === -1 ? undefined : args[index + 1]; };
const proofRoot = resolve(args.find((arg, index) => index === 0 || (args[index - 1] !== "--artifact-root" && args[index - 1] !== "--artifact-set" && args[index - 1] !== "--require-pass")) ?? join(root, "docs/live-proof"));
const artifactRootArg = passArg("--artifact-root") ?? (args[1] && !args[1].startsWith("--") ? args[1] : undefined);
const artifactRoot = artifactRootArg ? resolve(artifactRootArg) : process.env.LIVE_PROOF_ARTIFACT_ROOT;
const selectedArtifact = passArg("--artifact-set");
const schemaPath = existsSync(join(moduleDirectory, "live-proof-v1.schema.json"))
  ? join(moduleDirectory, "live-proof-v1.schema.json")
  : join(root, "docs/live-proof/schema/live-proof-v1.schema.json");
const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
const ajv = new Ajv2020({ allErrors: true, strict: true }); addFormats(ajv);
const validateSchema = ajv.compile(schema);
const observationSchemaPath = existsSync(join(moduleDirectory, "c0-leg-observation-v1.schema.json"))
  ? join(moduleDirectory, "c0-leg-observation-v1.schema.json")
  : join(root, "docs/live-proof/schema/c0-leg-observation-v1.schema.json");
const validateObservationSchema = ajv.compile(JSON.parse(readFileSync(observationSchemaPath, "utf8")));
const sha = (value) => createHash("sha256").update(value).digest("hex");
const fileSha = (path) => sha(readFileSync(path));
const safePath = (value) => typeof value === "string" && value.length > 0 && !value.startsWith("/") && !value.includes("\\") && !value.split("/").includes("..") && !value.split("/").includes("");
const safeZipEntry = (value) => { const trimmed = value.replace(/\/+$/, ""); return trimmed.length > 0 && !trimmed.startsWith("/") && !value.includes("\\") && !trimmed.split("/").includes(".."); };
const secretOrPii = /(sk-[A-Za-z0-9]{16,}|BEGIN (RSA|EC|OPENSSH) PRIVATE KEY|access_token|refresh_token|client_secret|api[_-]?key\s*[:=]|password\s*[:=]|\/Users\/|\/home\/|\buid\s*[:=])/i;
const textKinds = new Set(["transcript", "logs", "command-output", "environment", "phase-state"]);
const counts = { pass: 0, blocked: 0, fail: 0 };
const failures = [];
const executeTool = (command, args, options = {}) => {
  const systemTools = { codesign: "/usr/bin/codesign", sips: "/usr/bin/sips", xcrun: "/usr/bin/xcrun", spctl: "/usr/sbin/spctl" };
  const executable = systemTools[command]; if (!executable) throw new Error(`validator refuses non-system verification tool: ${command}`);
  return spawnSync(executable, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, ...options });
};
const canonicalInventory = (inventory) => canonicalInventoryBytes(inventory);
const filesUnder = (directory, prefix = "") => {
  const output = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) throw new Error(`symlink is not evidence: ${rel}`);
    if (entry.isDirectory()) output.push(...filesUnder(join(directory, entry.name), rel));
    else if (entry.isFile()) output.push(rel);
    else throw new Error(`non-regular evidence entry: ${rel}`);
  }
  return output;
};
const pathIn = (base, value) => { const resolved = resolve(base, value); return resolved === resolve(base) || resolved.startsWith(`${resolve(base)}${sep}`); };
const ancestor = (commit) => { try { execFileSync("git", ["cat-file", "-e", `${commit}^{commit}`], { cwd: root, stdio: "ignore" }); execFileSync("git", ["merge-base", "--is-ancestor", commit, "HEAD"], { cwd: root, stdio: "ignore" }); return true; } catch { return false; } };
const artifactBy = (inventory, suffix) => inventory.artifacts.filter((item) => item.relative_path.endsWith(suffix));
const actualSidecars = (artifactRootPath, inventory) => {
  const [zip] = artifactBy(inventory, ".zip"); const [npm] = artifactBy(inventory, ".tgz");
  if (!zip || !npm) throw new Error("inventory must contain one ZIP and one npm tarball");
  const entries = execFileSync("unzip", ["-Z1", join(artifactRootPath, zip.relative_path)], { encoding: "utf8" }).split("\n").filter(Boolean);
  for (const entry of entries) if (!safeZipEntry(entry)) throw new Error(`ZIP contains an unsafe entry before extraction: ${entry}`);
  const verbose = execFileSync("unzip", ["-Z", "-v", join(artifactRootPath, zip.relative_path)], { encoding: "utf8" });
  if (/symbolic link|->/i.test(verbose)) throw new Error("ZIP contains a symbolic link");
  const zipSidecar = execFileSync("unzip", ["-p", join(artifactRootPath, zip.relative_path), "Enclavis Connect.app/Contents/MacOS/connectd"], { maxBuffer: 256 * 1024 * 1024 });
  const npmSidecar = execFileSync("tar", ["-xOf", join(artifactRootPath, npm.relative_path), "package/dist/runtime/connectd-macos-arm64"], { maxBuffer: 256 * 1024 * 1024 });
  return { zip, npm, sidecar: sha(zipSidecar), npmSidecar: sha(npmSidecar) };
};
const validateMedia = (path, entry) => {
  const bytes = readFileSync(path);
  if (bytes.length < 128) throw new Error(`media evidence is too small: ${entry.path}`);
  if (entry.kind === "screenshot" && !(bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])))) throw new Error(`screenshot is not a PNG: ${entry.path}`);
  if (entry.kind === "screenshot") {
    try {
      const dimensionsResult = executeTool("sips", ["-g", "pixelWidth", "-g", "pixelHeight", path]); if (dimensionsResult.status !== 0) throw new Error("sips failed");
      const dimensions = `${dimensionsResult.stdout}`;
      const values = [...dimensions.matchAll(/pixel(?:Width|Height):\s+(\d+)/g)].map((match) => Number(match[1]));
      if (values.length !== 2 || values.some((value) => value < 2)) throw new Error("invalid screenshot dimensions");
    } catch (error) { throw new Error(`screenshot cannot be decoded by native tooling: ${entry.path}`); }
  }
  if (entry.kind === "recording" && !(bytes.subarray(4, 8).toString("ascii") === "ftyp" || bytes.subarray(0, 4).toString("ascii") === "\x1aE\xdf\xa3")) throw new Error(`recording is not a recognized media file: ${entry.path}`);
};
const checkEvidence = (manifest, dir, pass) => {
  const listed = new Map();
  for (const entry of manifest.evidence_files ?? []) {
    if (!safePath(entry.path) || listed.has(entry.path)) throw new Error(`unsafe or duplicate evidence path ${entry.path}`);
    const path = join(dir, entry.path);
    if (!pathIn(dir, entry.path) || !existsSync(path) || !lstatSync(path).isFile()) throw new Error(`missing/non-regular evidence ${entry.path}`);
    if (fileSha(path) !== entry.sha256) throw new Error(`evidence digest mismatch ${entry.path}`);
    if (textKinds.has(entry.kind)) { const text = readFileSync(path, "utf8"); if (secretOrPii.test(text)) throw new Error(`secret/PII-like content in ${entry.path}`); }
    else validateMedia(path, entry);
    listed.set(entry.path, entry);
  }
  for (const file of filesUnder(dir)) if (!["manifest.json", "artifact_inventory.json"].includes(file) && !listed.has(file)) throw new Error(`unlisted evidence file ${file}`);
  const refs = new Set((manifest.phase_chain ?? []).flatMap((phase) => phase.evidence_paths ?? []));
  for (const environment of manifest.environments ?? []) {
    for (const path of environment.public_action_evidence_paths ?? []) refs.add(path);
    for (const path of environment.recovery?.evidence_paths ?? []) refs.add(path);
    for (const path of [environment.recovery?.termination_evidence, ...(environment.cleanup?.preserve?.evidence_paths ?? []), ...(environment.cleanup?.remove?.evidence_paths ?? [])]) if (path) refs.add(path);
  }
  for (const command of manifest.release_verification?.commands ?? []) refs.add(command.output_path);
  if (manifest.collector_kit_sha256) refs.add("collector-kit.json");
  if (manifest.verdict === "blocked") refs.add("c0-live-blocker-record.json");
  for (const entry of manifest.evidence_files ?? []) if (!refs.has(entry.path)) throw new Error(`unreferenced evidence ${entry.path}`);
  for (const phase of manifest.phase_chain ?? []) for (const path of phase.evidence_paths ?? []) if (!listed.has(path)) throw new Error(`phase references unlisted evidence ${path}`);
  if (pass) {
    for (const purpose of ["visible_empty_state", "cleanup_preserve", "cleanup_remove"]) if (!(manifest.evidence_files ?? []).some((e) => e.purpose === purpose && ["screenshot", "recording"].includes(e.kind))) throw new Error(`missing required visual evidence ${purpose}`);
  }
};
const checkReplay = (manifest, dir, pass) => {
  if (!pass) return;
  const entries = new Map((manifest.evidence_files ?? []).map((entry) => [entry.path, entry]));
  const expectedPhases = ["prepare", "pre-reboot", "post-reboot", "finalize"];
  const observations = new Map();
  for (const role of ["desktop", "cli"]) {
    let previous = null;
    for (const phaseName of expectedPhases) {
      const phase = manifest.phase_chain.find((entry) => entry.phase === phaseName);
      const path = `observations/${role}/phase-${phaseName}.json`;
      if (!phase || !phase.observation_paths.includes(path) || !entries.has(path)) throw new Error(`replay observation path missing: ${path}`);
      const observationPath = join(dir, path); const observation = JSON.parse(readFileSync(observationPath, "utf8"));
      if (!validateObservationSchema(observation)) throw new Error(`replay observation schema invalid: ${path}`);
      if (fileSha(observationPath) !== entries.get(path).sha256 || observation.source_commit !== manifest.commit_sha || observation.artifact_set_sha256 !== manifest.artifact_set_sha256 || observation.phase !== phaseName || observation.previous_digest !== previous) throw new Error(`replay observation binding invalid: ${path}`);
      const { state_digest: observedDigest, ...body } = observation; if (canonicalDigest(body) !== observedDigest) throw new Error(`replay observation digest invalid: ${path}`);
      const evidence = new Set(observation.evidence_files.map((entry) => entry.path));
      if (evidence.size !== observation.evidence_files.length || observation.evidence_paths.length !== evidence.size || observation.evidence_paths.some((entry) => !evidence.has(entry))) throw new Error(`replay evidence declaration invalid: ${path}`);
      for (const entry of observation.evidence_files) { const listed = entries.get(entry.path); if (!listed || listed.sha256 !== entry.sha256 || listed.phase !== phaseName) throw new Error(`replay evidence binding invalid: ${entry.path}`); }
      if (observation.environment.role !== role || observation.environment.preflight.state_directory !== manifest.artifact_set_sha256) throw new Error(`replay role/preflight mismatch: ${path}`);
      if (role === "desktop" && observation.environment.preflight.node !== "absent") throw new Error("Desktop replay preflight has Node");
      if (role === "cli" && (observation.environment.preflight.node !== "supported" || observation.environment.preflight.npm_install !== "exact_tarball")) throw new Error("CLI replay preflight is not a real npm install");
      if (phaseName === "prepare" && observation.environment.recovery.termination !== "not_executed") throw new Error("prepare replay contains recovery claims");
      if (phaseName === "pre-reboot" && (observation.environment.recovery.termination !== "os_signal" || observation.environment.recovery.restart_ms === null || observation.environment.recovery.old_pid === observation.environment.recovery.new_pid || observation.environment.recovery.sqlite_owner_count !== 1)) throw new Error("recovery replay is not measured");
      if (phaseName === "post-reboot" && (!observation.environment.reboot_verified || observation.environment.boot_identity_before === observation.environment.boot_identity_after || observation.environment.recovery.sqlite_owner_count !== 1)) throw new Error("post-reboot replay is not measured");
      if (phaseName === "finalize" && (observation.environment.cleanup.preserve.state !== "preserved" || observation.environment.cleanup.remove.state !== "removed")) throw new Error("cleanup replay is incomplete");
      if (observation.owner_snapshot_digests[role === "desktop" ? "desktop_projection" : "cli_projection"] !== observation.snapshot_agreement_digest) throw new Error(`projection replay mismatch: ${path}`);
      if (phase.observation_digests[role === "desktop" ? 0 : 1] !== observedDigest) throw new Error(`phase chain observation digest mismatch: ${path}`);
      observations.set(`${role}/${phaseName}`, observation); previous = observedDigest;
    }
  }
  const kitEntry = entries.get("collector-kit.json"); if (!kitEntry) throw new Error("collector kit is not retained as evidence"); const kit = JSON.parse(readFileSync(join(dir, "collector-kit.json"), "utf8")); const { kit_sha256: _kitDigest, ...kitBase } = kit; if (canonicalDigest(kitBase) !== manifest.collector_kit_sha256 || fileSha(join(dir, "collector-kit.json")) !== kitEntry.sha256 || kit.source_commit !== manifest.commit_sha || kit.artifact_set_sha256 !== manifest.artifact_set_sha256) throw new Error("collector kit replay binding is invalid");
  for (const phase of manifest.phase_chain) { const paths = [`observations/desktop/phase-${phase.phase}.json`, `observations/cli/phase-${phase.phase}.json`]; if (phase.observation_paths.join("\n") !== paths.join("\n")) throw new Error(`phase observation order is not deterministic: ${phase.phase}`); }
};
const checkPhaseChain = (manifest, pass) => {
  const phases = manifest.phase_chain ?? []; let prior = null; let time = -Infinity;
  for (const phase of phases) {
    const current = Date.parse(phase.recorded_at); if (!Number.isFinite(current) || current < time) throw new Error("phase timestamps are not chronological");
    if (phase.previous_digest !== prior) throw new Error(`phase predecessor mismatch at ${phase.phase}`);
    const content = { ...phase }; delete content.state_digest; if (canonicalDigest(content) !== phase.state_digest) throw new Error(`phase digest mismatch at ${phase.phase}`);
    prior = phase.state_digest; time = current;
  }
  if (pass && phases.map((p) => p.phase).join(",") !== "prepare,pre-reboot,post-reboot,finalize") throw new Error("pass requires complete C0 phase chain");
};
const checkC0Pass = (manifest, inventory, artifactRootPath, dir) => {
  if (manifest.milestone !== "C0-LIVE") throw new Error("only C0 profile is implemented for observed pass validation");
  if (!artifactRootPath) throw new Error("pass requires --artifact-root");
  if (!/^[0-9a-f]{64}$/.test(manifest.collector_kit_sha256 ?? "")) throw new Error("pass requires an immutable collector-kit digest");
  const sidecars = actualSidecars(artifactRootPath, inventory);
  if (sidecars.sidecar !== sidecars.npmSidecar || sidecars.sidecar !== manifest.release_verification.sidecar_sha256) throw new Error("ZIP/npm/installed sidecar bytes are not identical");
  const zip = artifactBy(inventory, ".zip")[0]; const npm = artifactBy(inventory, ".tgz")[0];
  if (manifest.release_verification.zip_sha256 !== zip.sha256 || manifest.release_verification.npm_sha256 !== npm.sha256) throw new Error("release artifacts are not bound to inventory");
  if (!/^Developer ID Application: .+\([A-Z0-9]+\)$/.test(manifest.release_verification.identity)) throw new Error("pass requires exact Developer ID identity");
  if (Object.values(manifest.release_verification.outcomes).some((value) => value !== "pass") || !manifest.release_verification.commands.length || manifest.release_verification.commands.some((command) => command.status !== "pass")) throw new Error("pass requires complete release verification");
  const requiredCommands = ["codesign", "xcrun stapler", "spctl"];
  if (!requiredCommands.every((needle) => manifest.release_verification.commands.some((command) => command.command.includes(needle)))) throw new Error("pass requires the complete signed/notarized/stapled/Gatekeeper command set");
  for (const command of manifest.release_verification.commands) { const path = join(dir, command.output_path); if (!pathIn(dir, command.output_path) || !existsSync(path) || fileSha(path) !== command.output_sha256) throw new Error(`release output is not evidence-bound ${command.output_path}`); }
  const extracted = mkdtempSync(join(tmpdir(), "enclavis-live-proof-"));
  try {
    execFileSync("unzip", ["-q", "-o", join(artifactRootPath, zip.relative_path), "-d", extracted], { stdio: "pipe" });
    for (const path of filesUnder(extracted)) if (!safePath(path) || path.includes("/../") || path.startsWith("../")) throw new Error("ZIP contains an unsafe path");
    const app = join(extracted, "Enclavis Connect.app");
    const nested = join(app, "Contents/MacOS/connectd");
    if (!existsSync(app) || !existsSync(nested) || fileSha(nested) !== sidecars.sidecar) throw new Error("extracted distributed app sidecar is not bound to the release bytes");
    const verify = (command, args) => { const result = executeTool(command, args); const text = `${result.stdout ?? ""}\n${result.stderr ?? ""}`; if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${text}`); return text; };
    verify("codesign", ["--verify", "--strict", nested]); verify("codesign", ["--verify", "--deep", "--strict", app]);
    const inspectSignature = (label, target) => { const details = verify("codesign", ["-d", "--verbose=4", "--entitlements", "-", target]); const team = manifest.release_verification.identity.match(/\(([A-Z0-9]+)\)$/)?.[1]; if (!details.includes(`Authority=${manifest.release_verification.identity}`) || !details.includes(`TeamIdentifier=${team}`) || !/^Authority=Developer ID Application: .+\([A-Z0-9]+\)$/m.test(details) || /Timestamp=none/m.test(details) || !/flags=.*runtime/m.test(details) || /com\.apple\.security\.get-task-allow\s*=\s*true/i.test(details) || /<key>com\.apple\.security\.get-task-allow<\/key>\s*<true\s*\/>/i.test(details)) throw new Error(`${label} is not securely Developer ID signed with the declared identity`); return details; };
    inspectSignature("distributed app", app); inspectSignature("nested sidecar", nested);
    const notarySubmit = manifest.release_verification.commands.find((command) => /notarytool submit/.test(command.command)); const notaryLog = manifest.release_verification.commands.find((command) => /notarytool log/.test(command.command));
    if (!notarySubmit || !notaryLog) throw new Error("release evidence lacks structured notarization submit/log outputs");
    const parseJsonEvidence = (command) => { const text = readFileSync(join(dir, command.output_path), "utf8").trim(); try { return JSON.parse(text); } catch { throw new Error(`notarization evidence is not a raw JSON document: ${command.output_path}`); } };
    const submission = parseJsonEvidence(notarySubmit); const log = parseJsonEvidence(notaryLog); const submissionId = submission.id ?? submission.submissionId; if (submission.status !== "Accepted" || typeof submissionId !== "string") throw new Error("notarization was not explicitly Accepted"); if (log.id && log.id !== submissionId) throw new Error("notary log submission id mismatch"); if ((log.issues ?? []).some((issue) => String(issue.severity).toLowerCase() === "error")) throw new Error("notary log contains error issues");
    verify("xcrun", ["stapler", "validate", app]); verify("spctl", ["--assess", "--type", "execute", "--verbose=4", app]);
  } catch (error) { throw new Error(`independent distributed release verification failed: ${error instanceof Error ? error.message : String(error)}`); }
  finally { rmSync(extracted, { recursive: true, force: true }); }
  const roles = manifest.environments ?? []; if (roles.length !== 2 || new Set(roles.map((e) => e.role)).size !== 2 || new Set(roles.map((e) => e.machine_id)).size !== 2 || !roles.some((e) => e.role === "desktop") || !roles.some((e) => e.role === "cli")) throw new Error("C0 pass requires distinct desktop and CLI environments");
  for (const env of roles) {
    if (!env.fresh || env.cpu_architecture !== "arm64" || !env.reboot_verified || env.boot_identity_before === env.boot_identity_after) throw new Error(`environment ${env.role} is not fresh/rebooted arm64 evidence`);
    if (env.preflight.state_directory !== manifest.artifact_set_sha256 || env.preflight.source_checkout !== "absent" || env.preflight.prior_connect_state !== "absent") throw new Error(`environment ${env.role} is not artifact-bound clean preflight`);
    if (env.role === "desktop" && env.preflight.node !== "absent") throw new Error("Desktop pass requires Node absence");
    if (env.role === "cli" && (env.preflight.node !== "supported" || env.preflight.npm_install !== "exact_tarball" || !env.preflight.installed_bin)) throw new Error("CLI pass requires supported Node/npm install/installed bin");
    if (env.process_identities.length !== 1 || env.recovery.termination !== "os_signal" || env.recovery.restart_ms === null || env.recovery.restart_ms > env.recovery.restart_bound_ms || env.recovery.old_pid === null || env.recovery.new_pid === null || env.recovery.old_pid === env.recovery.new_pid || env.recovery.process_count_before !== 1 || env.recovery.process_count_after !== 1 || env.recovery.sqlite_owner_count !== 1) throw new Error(`environment ${env.role} lacks measured singleton recovery`);
    const process = env.process_identities[0]; if (process.pid < 1 || process.executable_path !== "<stable-sidecar>" || process.executable_sha256 !== process.signed_sidecar_sha256 || process.signed_sidecar_sha256 !== manifest.release_verification.sidecar_sha256 || env.recovery.executable_sha256 !== process.executable_sha256) throw new Error(`environment ${env.role} process identity is not bound to signed sidecar`);
    if (env.cleanup.preserve.service !== "removed" || env.cleanup.preserve.state !== "preserved" || env.cleanup.remove.service !== "removed" || env.cleanup.remove.state !== "removed") throw new Error(`environment ${env.role} lacks cleanup outcomes`);
  }
  const snapshots = manifest.owner_snapshot_digests; for (const key of ["connections", "catalogue", "agent_access", "desktop_projection", "cli_projection"]) if (!/^[0-9a-f]{64}$/.test(snapshots[key])) throw new Error(`missing snapshot ${key}`);
  if (!manifest.snapshot_agreement.desktop_cli || !manifest.snapshot_agreement.owners || snapshots.desktop_projection !== snapshots.cli_projection || roles.some((e) => e.snapshot_agreement_digest !== snapshots.desktop_projection)) throw new Error("owner and projection snapshot agreement is not proven");
};
const checkBundle = (manifestPath, dir) => {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!validateSchema(manifest)) throw new Error(`schema validation failed: ${(validateSchema.errors ?? []).map((e) => `${e.instancePath} ${e.message}`).join("; ")}`);
  const inventory = JSON.parse(readFileSync(join(dir, "artifact_inventory.json"), "utf8"));
  if (inventory.schema !== "ReleaseArtifactInventoryV1" || inventory.platform !== "darwin-arm64" || !/^[0-9a-f]{40}$/.test(inventory.source_commit ?? "")) throw new Error("invalid artifact inventory/source commit");
  if (!Array.isArray(inventory.artifacts) || inventory.artifacts.length !== 2 || artifactBy(inventory, ".zip").length !== 1 || artifactBy(inventory, ".tgz").length !== 1) throw new Error("C0 inventory must contain exactly one ZIP and one npm tarball");
  const seen = new Set(); for (const artifact of inventory.artifacts) { if (!safePath(artifact.relative_path) || seen.has(artifact.relative_path) || !/^[0-9a-f]{64}$/.test(artifact.sha256)) throw new Error("invalid artifact entry"); seen.add(artifact.relative_path); }
  if (artifactSetDigest(inventory) !== manifest.artifact_set_sha256) throw new Error("artifact set digest mismatch");
  if (relative(proofRoot, dir).split(sep).at(-1) !== manifest.artifact_set_sha256) throw new Error(`artifact set directory mismatch: ${relative(proofRoot, dir)} != ${manifest.artifact_set_sha256}`);
  if (artifactRoot) for (const artifact of inventory.artifacts) { if (!pathIn(artifactRoot, artifact.relative_path) || !existsSync(join(artifactRoot, artifact.relative_path)) || fileSha(join(artifactRoot, artifact.relative_path)) !== artifact.sha256) throw new Error(`artifact mismatch ${artifact.relative_path}`); }
  if (!/^[0-9a-f]{40}$/.test(manifest.commit_sha) || manifest.commit_sha !== inventory.source_commit || !ancestor(manifest.commit_sha)) throw new Error("release/source commit is not the bound existing ancestor");
  const started = Date.parse(manifest.started_at); const finished = Date.parse(manifest.finished_at); if (!Number.isFinite(started) || !Number.isFinite(finished) || started > finished) throw new Error("manifest timestamps are not chronological");
  if (manifest.verdict === "pass" && Date.parse(manifest.expires_at) <= Date.now()) throw new Error("pass proof is expired");
  checkEvidence(manifest, dir, manifest.verdict === "pass");
  if (manifest.verdict !== "blocked") { checkPhaseChain(manifest, manifest.verdict === "pass"); if (manifest.verdict === "pass") { checkReplay(manifest, dir, true); checkC0Pass(manifest, inventory, artifactRoot, dir); } }
  return manifest.verdict;
};
const bundles = [];
if (!existsSync(proofRoot)) failures.push(`${proofRoot}: evidence root does not exist`);
else for (const milestone of readdirSync(proofRoot, { withFileTypes: true })) if (milestone.isDirectory()) for (const artifact of readdirSync(join(proofRoot, milestone.name), { withFileTypes: true })) if (artifact.isDirectory()) {
  const dir = join(proofRoot, milestone.name, artifact.name); const manifest = join(dir, "manifest.json"); if (!existsSync(manifest)) { failures.push(`${dir}: missing manifest.json`); continue; }
  try { const verdict = checkBundle(manifest, dir); counts[verdict]++; bundles.push({ dir, verdict }); } catch (error) { failures.push(`${manifest}: ${error instanceof Error ? error.message : String(error)}`); counts.fail++; }
}
if (requirePass) {
  if (!selectedArtifact || !artifactRoot) failures.push("--require-pass requires --artifact-set and --artifact-root");
  const selected = bundles.filter((bundle) => bundle.verdict === "pass" && bundle.dir.endsWith(selectedArtifact ?? ""));
  if (selected.length !== 1) failures.push(`required pass not found for artifact set ${selectedArtifact ?? "<missing>"}`);
}
console.log(`LiveProofV1 validation: pass=${counts.pass} blocked=${counts.blocked} fail=${counts.fail}`);
if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
