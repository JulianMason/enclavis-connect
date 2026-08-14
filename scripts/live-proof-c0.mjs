#!/usr/bin/env node
import { createHash } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { artifactSetDigest, canonicalDigest, canonicalInventoryBytes, compareBytes } from "./c0-live-canonical.mjs";

const [phase, stateArg, roleArg, artifactRootArg, inventoryArg, ...extra] = process.argv.slice(2);
const role = roleArg ?? process.env.C0_LIVE_ROLE;
const stateDir = resolve(stateArg ?? process.env.C0_LIVE_STATE_DIR ?? "C0-LIVE");
const artifactRoot = resolve(artifactRootArg ?? process.env.C0_LIVE_ARTIFACT_ROOT ?? ".");
const inventoryPath = resolve(inventoryArg ?? join(artifactRoot, "artifacts/release-inventory.json"));
const kitRoot = dirname(new URL(import.meta.url).pathname);
const outputRoot = resolve(process.env.C0_LIVE_OUTPUT_ROOT ?? artifactRoot);
const sha = (value) => createHash("sha256").update(value).digest("hex");
const fileSha = (path) => sha(readFileSync(path));
const now = () => new Date().toISOString();
const safePath = (value) => typeof value === "string" && value.length > 0 && !value.startsWith("/") && !value.includes("\\") && !value.split("/").includes("..") && !value.split("/").includes("");
const pathIn = (base, value) => { const resolved = resolve(base, value); return resolved.startsWith(`${resolve(base)}${sep}`); };
const redact = (value, replacements) => replacements.reduce((result, [from, to]) => from ? result.replaceAll(from, to) : result, String(value));
const redactions = () => [[homedir(), "<home>"], [artifactRoot, "<artifact-root>"], [stateDir, "<state-root>"], [join(homedir(), "Library/Application Support/Enclavis Connect C0 Acceptance"), "<acceptance-root>"]];
const run = (file, args, cwd = process.cwd(), env = process.env) => {
  const result = spawnSync(file, args, { cwd, env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  return { file, args, command: redact([file, ...args].join(" "), redactions()), stdout: result.stdout ?? "", stderr: result.stderr ?? "", status: result.status === 0 ? "pass" : "fail", exit: result.status };
};
const record = (result, evidenceRoot, name, required = true) => {
  const output = `$ ${result.command}\nstdout:\n${redact(result.stdout, redactions())}\nstderr:\n${redact(result.stderr, redactions())}\nstatus: ${result.status}\n`;
  const root = resolve(evidenceRoot) === stateDir ? join(stateDir, role) : evidenceRoot;
  const path = join(root, "evidence", name); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, output, { flag: "wx" });
  if (required && result.status !== "pass") throw new Error(`required live command failed: ${result.command}`);
  return { ...result, output_path: `${role}/evidence/${name}`, output_sha256: fileSha(path), absolute_output_path: path };
};
const recordRaw = (result, evidenceRoot, name, required = true) => {
  const root = resolve(evidenceRoot) === stateDir ? join(stateDir, role) : evidenceRoot;
  const path = join(root, "evidence", name); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, redact(result.stdout, redactions()), { flag: "wx" });
  if (required && result.status !== "pass") throw new Error(`required live command failed: ${result.command}`);
  return { ...result, output_path: `${role}/evidence/${name}`, output_sha256: fileSha(path), absolute_output_path: path };
};
const captureMedia = (file, args, evidenceRoot, mediaName, transcriptName, env = process.env) => {
  const root = resolve(evidenceRoot) === stateDir ? join(stateDir, role) : evidenceRoot;
  const mediaPath = join(root, "evidence", mediaName); mkdirSync(dirname(mediaPath), { recursive: true });
  const result = run(file, [...args, mediaPath], process.cwd(), env); if (result.status !== "pass" || !existsSync(mediaPath) || lstatSync(mediaPath).isSymbolicLink() || readFileSync(mediaPath).length < 128) throw new Error(`required media capture failed: ${file}`);
  const transcript = record(result, root, transcriptName); return { path: `${role}/evidence/${mediaName}`, output_path: `${role}/evidence/${mediaName}`, output_sha256: fileSha(mediaPath), kind: file.endsWith("screencapture") ? "screenshot" : "recording", purpose: mediaName.includes("cleanup-preserve") ? "cleanup_preserve" : mediaName.includes("cleanup-remove") ? "cleanup_remove" : "visible_empty_state", transcript };
};
const capture = (file, args) => { const result = run(file, args); return result.status === "pass" ? result.stdout.trim() : "unavailable"; };
const machineId = () => sha(capture("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]).match(/IOPlatformUUID" = "([^\"]+)/)?.[1] ?? "unknown");
const bootIdentity = () => sha(capture("sysctl", ["-n", "kern.boottime"]));
const dataPath = () => process.env.ENCLAVIS_CONNECT_DATA_DIR ?? join(homedir(), "Library", "Application Support", "Enclavis Connect");
const launchAgent = () => join(homedir(), "Library", "LaunchAgents", "com.enclavis.connect.connectd.plist");
const launchDomain = () => `gui/${capture("id", ["-u"])}`;
const isSourceCheckout = (start) => {
  let current = resolve(start);
  for (let i = 0; i < 5; i += 1) { if (existsSync(join(current, ".git")) || existsSync(join(current, "pnpm-workspace.yaml"))) return true; const parent = dirname(current); if (parent === current) break; current = parent; }
  return false;
};
const inventory = JSON.parse(readFileSync(inventoryPath, "utf8"));
const artifactSet = artifactSetDigest(inventory);
if (phase !== "verify-kit" && basename(stateDir) !== artifactSet) throw new Error("C0 collector state directory must be named by the canonical artifact-set digest");
const phaseNames = ["prepare", "pre-reboot", "post-reboot", "finalize"];
const inventoryArtifacts = () => {
  const zips = inventory.artifacts.filter((item) => item.relative_path.endsWith(".zip")); const tgzs = inventory.artifacts.filter((item) => item.relative_path.endsWith(".tgz"));
  if (inventory.artifacts.length !== 2 || zips.length !== 1 || tgzs.length !== 1 || !/^[0-9a-f]{40}$/.test(inventory.source_commit ?? "")) throw new Error("C0 inventory must contain one ZIP, one npm tarball and source_commit");
  for (const item of inventory.artifacts) { const path = join(artifactRoot, item.relative_path); if (!safePath(item.relative_path) || !existsSync(path) || !lstatSync(path).isFile() || fileSha(path) !== item.sha256) throw new Error(`release artifact mismatch: ${item.relative_path}`); }
  return { zip: zips[0], npm: tgzs[0] };
};
const verifyKit = () => {
  const manifestPath = join(kitRoot, "collector-kit.json"); if (!existsSync(manifestPath)) throw new Error("collector kit manifest is missing");
  const kit = JSON.parse(readFileSync(manifestPath, "utf8")); if (kit.schema !== "C0CollectorKitV1" || kit.source_commit !== inventory.source_commit || kit.artifact_set_sha256 !== artifactSet || !Array.isArray(kit.files) || new Set(kit.files.map((file) => file.path)).size !== kit.files.length) throw new Error("collector kit binding is invalid");
  const base = { schema: kit.schema, source_commit: kit.source_commit, artifact_set_sha256: kit.artifact_set_sha256, files: [...kit.files].sort((a, b) => compareBytes(a.path, b.path)) };
  if (sha(Buffer.from(JSON.stringify(base) + "\n")) !== kit.kit_sha256) throw new Error("collector kit digest is invalid");
  for (const file of kit.files) { const path = join(kitRoot, file.path); if (!safePath(file.path) || !existsSync(path) || !lstatSync(path).isFile() || fileSha(path) !== file.sha256) throw new Error(`collector kit file mismatch: ${file.path}`); }
  inventoryArtifacts();
  return kit;
};
const artifactSidecars = () => {
  const { zip, npm } = inventoryArtifacts();
  const zipBytes = execFileSync("unzip", ["-p", join(artifactRoot, zip.relative_path), "Enclavis Connect.app/Contents/MacOS/connectd"], { maxBuffer: 256 * 1024 * 1024 });
  const npmBytes = execFileSync("tar", ["-xOf", join(artifactRoot, npm.relative_path), "package/dist/runtime/connectd-macos-arm64"], { maxBuffer: 256 * 1024 * 1024 });
  if (!Buffer.from(zipBytes).equals(Buffer.from(npmBytes))) throw new Error("ZIP and npm sidecar bytes differ");
  return { zip, npm, sha256: sha(zipBytes), zipBytes };
};
const statusBody = (status) => {
  if (!status || status.database?.owner !== "connectd" || status.product?.connections === undefined || status.product?.catalogue === undefined || status.product?.agentAccess === undefined) throw new Error("control status is not a real Connect projection");
  return status;
};
const snapshots = (status, projectionKey) => {
  const product = statusBody(status).product;
  return { connections: canonicalDigest(product.connections), catalogue: canonicalDigest(product.catalogue), agent_access: canonicalDigest(product.agentAccess), [projectionKey]: canonicalDigest(product) };
};
const rawStatus = (socket, evidenceRoot, name, env = process.env) => {
  const result = run("curl", ["--fail", "--silent", "--show-error", "--max-time", "5", "--unix-socket", socket, "http://connectd/v1/control/status"], process.cwd(), env);
  const evidence = recordRaw(result, evidenceRoot, name); const status = statusBody(JSON.parse(result.stdout)); return { evidence, status };
};
const processIdentities = (expectedPath, sidecarSha256) => {
  const output = capture("launchctl", ["print", `${launchDomain()}/com.enclavis.connect.connectd`]); const pid = output.match(/\bpid = (\d+);/)?.[1]; if (!pid) return [];
  const executablePath = capture("lsof", ["-p", pid, "-a", "-d", "txt", "-Fn"]).split("\n").find((line) => line.startsWith("n/"))?.slice(1) ?? "";
  if (executablePath !== expectedPath) throw new Error(`LaunchAgent PID ${pid} executable path is not the stable installed sidecar`);
  if (!existsSync(executablePath) || fileSha(executablePath) !== sidecarSha256) throw new Error(`LaunchAgent PID ${pid} executable bytes do not match the release sidecar`);
  return [{ name: "connectd", pid: Number(pid), executable_path: "<stable-sidecar>", executable_sha256: fileSha(executablePath), signed_sidecar_sha256: sidecarSha256 }];
};
const readPhase = (name) => JSON.parse(readFileSync(join(stateDir, role, `phase-${name}.json`), "utf8"));
const appendPhase = (value) => {
  const path = join(stateDir, role, `phase-${value.phase}.json`); if (existsSync(path)) throw new Error(`phase ${value.phase} already exists and is immutable`);
  const { state_digest: _ignored, ...body } = value; const state = { ...body, state_digest: canonicalDigest(body) }; mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, { flag: "wx" }); writeFileSync(join(stateDir, role, "events.ndjson"), `${JSON.stringify(state)}\n`, { flag: "a" }); return state;
};
const phaseEvidence = (phaseValue) => {
  const paths = phaseValue.evidence_files.map((file) => file.path); if (paths.length !== phaseValue.evidence_paths.length || new Set(paths).size !== paths.length || paths.some((path) => !phaseValue.evidence_paths.includes(path))) throw new Error(`phase ${phaseValue.phase} evidence declaration is not exact`);
  if (phaseValue.evidence_files.some((file) => file.phase !== phaseValue.phase)) throw new Error(`phase ${phaseValue.phase} contains evidence from another phase`);
};
const phaseObservation = (phaseValue) => {
  const schema = JSON.parse(readFileSync(join(kitRoot, "c0-leg-observation-v1.schema.json"), "utf8")); const ajv = new Ajv2020({ allErrors: true, strict: true }); addFormats(ajv); const validate = ajv.compile(schema); if (!validate(phaseValue)) throw new Error(`phase schema invalid: ${JSON.stringify(validate.errors)}`); phaseEvidence(phaseValue); const { state_digest: _ignored, ...body } = phaseValue; if (canonicalDigest(body) !== phaseValue.state_digest) throw new Error(`phase ${phaseValue.phase} digest is invalid`); return phaseValue;
};
const envBase = (leg, _sidecarSha256, preflight, process, _ownerSnapshots) => ({ role: leg, machine_id: machineId(), user_id: sha(capture("id", ["-u"])), os: `macOS ${capture("sw_vers", ["-productVersion"])}`, cpu_architecture: capture("uname", ["-m"]), fresh: true, preflight, boot_identity_before: bootIdentity(), boot_identity_after: "pending", reboot_verified: false, process_identities: process, recovery: { termination: "not_executed", termination_evidence: `${leg}/evidence/commands/status.txt`, restart_ms: null, restart_bound_ms: 5000, old_pid: null, new_pid: null, process_count_before: process.length, process_count_after: process.length, executable_sha256: process[0]?.executable_sha256 ?? "0".repeat(64), sqlite_owner_count: process.length === 1 ? 1 : 0, evidence_paths: [`${leg}/evidence/commands/status.txt`] }, cleanup: { preserve: { service: "not_executed", state: "not_executed", evidence_paths: [] }, remove: { service: "not_executed", state: "not_executed", evidence_paths: [] } }, public_action_evidence_paths: [`${leg}/evidence/commands/status.txt`] });
const phaseValue = (phaseName, environment, evidence) => ({ schema: "C0LegObservationV1", source_commit: inventory.source_commit, artifact_set_sha256: artifactSet, phase: phaseName, recorded_at: now(), previous_digest: phaseName === "prepare" ? null : readPhase(phaseNames[phaseNames.indexOf(phaseName) - 1]).state_digest, evidence_paths: evidence.map((entry) => entry.path), evidence_files: evidence.map((entry) => ({ path: entry.path, sha256: entry.output_sha256, kind: entry.kind ?? "command-output", phase: phaseName, purpose: entry.purpose ?? "operator_note", recorded_at: now() })), environment, owner_snapshot_digests: environment.owner_snapshot_digests, snapshot_agreement_digest: environment.owner_snapshot_digests[environment.role === "desktop" ? "desktop_projection" : "cli_projection"], started_at: phaseName === "prepare" ? now() : readPhase("prepare").started_at });
const envFor = (value) => { const env = value.environment; const candidate = env.preflight.installed_bin; if (!candidate) throw new Error("CLI observation has no installed bin"); const acceptance = join(homedir(), "Library/Application Support/Enclavis Connect C0 Acceptance"); const actual = readFileSync(join(stateDir, ".cli-installed-bin"), "utf8").trim(); if (!actual.startsWith(`${acceptance}${sep}`) || !pathIn(acceptance, actual) || !existsSync(actual) || lstatSync(actual).isSymbolicLink() || !lstatSync(actual).isFile()) throw new Error("installed CLI pointer is not a trusted acceptance-root regular file"); if (candidate !== "<acceptance-root>/" + relative(acceptance, actual)) throw new Error("CLI installed-bin observation is not bound to the trusted pointer"); return { ...value, environment: { ...env, installedBin: actual } }; };
const verifyPreflight = (leg, sidecar) => {
  if (isSourceCheckout(process.cwd()) || isSourceCheckout(kitRoot)) throw new Error("collector kit cannot run from a source checkout");
  const os = capture("sw_vers", ["-productVersion"]); const arch = capture("uname", ["-m"]); if (arch !== "arm64" || !/^1[4-9]\./.test(os)) throw new Error("C0 acceptance requires arm64 macOS 14+");
  if (existsSync(dataPath()) || existsSync(launchAgent())) throw new Error("acceptance environment contains pre-existing Connect state");
  const node = leg === "desktop" ? capture("command", ["-v", "node"]) : capture(process.execPath, ["--version"]); if (leg === "desktop" && node !== "unavailable") throw new Error("Desktop acceptance requires no node executable"); if (leg === "cli" && !/^v24\./.test(node)) throw new Error("CLI acceptance requires Node 24");
  const preflight = { node: leg === "desktop" ? "absent" : "supported", source_checkout: "absent", prior_connect_state: "absent", ...(leg === "cli" ? { npm_install: "exact_tarball", installed_bin: "<acceptance-root>/pending" } : {}), state_directory: artifactSet, observed_at: now() };
  return { os, arch, preflight, sidecar };
};
const acceptanceEnv = (sidecarPath) => ({ ...process.env, ENCLAVIS_CONNECT_DATA_DIR: dataPath(), ENCLAVIS_CONNECT_SOCKET: join(dataPath(), "connectd.sock"), ENCLAVIS_CONNECT_SIDECAR: sidecarPath });
const runConcurrent = async (commands, cwd, env) => await Promise.all(commands.map(([file, args]) => new Promise((resolvePromise) => { const child = spawn(file, args, { cwd, env, encoding: "utf8" }); let stdout = ""; let stderr = ""; child.stdout?.on("data", (chunk) => { stdout += chunk; }); child.stderr?.on("data", (chunk) => { stderr += chunk; }); child.on("close", (code) => resolvePromise({ file, args, command: redact([file, ...args].join(" "), redactions()), stdout, stderr, status: code === 0 ? "pass" : "fail", exit: code })); })));
const installedBin = () => {
  const acceptance = join(homedir(), "Library/Application Support/Enclavis Connect C0 Acceptance"); const path = readFileSync(join(stateDir, ".cli-installed-bin"), "utf8").trim(); if (!pathIn(acceptance, path) || lstatSync(path).isSymbolicLink() || !lstatSync(path).isFile()) throw new Error("installed CLI pointer is invalid"); return path;
};

verifyKit();
if (phase === "verify-kit") { console.log(JSON.stringify({ status: "collector-kit-self-verify-pass", artifact_set_sha256: artifactSet })); process.exit(0); }
if (!phaseNames.includes(phase) && phase !== "aggregate") throw new Error("usage: live-proof-c0.bundle.mjs <prepare|pre-reboot|post-reboot|finalize|aggregate|verify-kit> <state> <cli|aggregate> <artifact-root> <inventory>");
if (phase !== "aggregate" && role !== "cli") throw new Error("Node collector is only valid for the CLI role");

if (phase === "aggregate") {
  const desktop = {}; const cli = {};
  for (const leg of ["desktop", "cli"]) { for (const name of phaseNames) { const value = phaseObservation(JSON.parse(readFileSync(join(stateDir, leg, `phase-${name}.json`), "utf8"))); if (value.artifact_set_sha256 !== artifactSet || value.source_commit !== inventory.source_commit) throw new Error(`${leg} phase is not bound to release source/artifact set`); const observations = leg === "desktop" ? desktop : cli; if (name !== phaseNames[0] && value.previous_digest !== observations[phaseNames[phaseNames.indexOf(name) - 1]]?.state_digest) throw new Error(`${leg} phase predecessor mismatch`); observations[name] = value; } }
  const finalDesktop = desktop.finalize; const finalCli = cli.finalize; if (finalDesktop.environment.machine_id === finalCli.environment.machine_id) throw new Error("desktop and CLI legs must be distinct machines");
  const ownerKeys = ["connections", "catalogue", "agent_access"]; for (const key of ownerKeys) if (finalDesktop.owner_snapshot_digests[key] !== finalCli.owner_snapshot_digests[key]) throw new Error(`owner snapshot mismatch: ${key}`);
  const desktopProjection = finalDesktop.owner_snapshot_digests.desktop_projection; const cliProjection = finalCli.owner_snapshot_digests.cli_projection; if (!desktopProjection || !cliProjection || finalDesktop.snapshot_agreement_digest !== desktopProjection || finalCli.snapshot_agreement_digest !== cliProjection) throw new Error("projection snapshots are not independently observed");
  const releasePath = join(artifactRoot, "artifacts/live-proof-release-verification.json"); if (!existsSync(releasePath)) throw new Error("release verification record is missing"); const release = JSON.parse(readFileSync(releasePath, "utf8"));
  const evidenceFiles = []; const seen = new Set(); const copyEvidence = (leg, values) => { for (const value of values) for (const entry of value.evidence_files) { if (seen.has(entry.path)) throw new Error(`duplicate evidence path ${entry.path}`); seen.add(entry.path); const source = join(stateDir, entry.path); if (!safePath(entry.path) || !existsSync(source) || !lstatSync(source).isFile() || fileSha(source) !== entry.sha256) throw new Error(`phase evidence is missing or changed: ${entry.path}`); const destination = join(outputRoot, "docs/live-proof/C0", artifactSet, entry.path); mkdirSync(dirname(destination), { recursive: true }); copyFileSync(source, destination); evidenceFiles.push(entry); } };
  copyEvidence("desktop", phaseNames.map((name) => desktop[name])); copyEvidence("cli", phaseNames.map((name) => cli[name]));
  const releaseEvidenceFiles = []; for (const command of release.commands ?? []) { if (!safePath(command.output_path) || !existsSync(join(artifactRoot, command.output_path)) || fileSha(join(artifactRoot, command.output_path)) !== command.output_sha256) throw new Error(`release command output is missing or changed: ${command.output_path}`); const target = join(outputRoot, "docs/live-proof/C0", artifactSet, command.output_path); mkdirSync(dirname(target), { recursive: true }); copyFileSync(join(artifactRoot, command.output_path), target); releaseEvidenceFiles.push({ path: command.output_path, sha256: command.output_sha256, kind: "command-output", phase: "release", purpose: "release_verification", recorded_at: now() }); }
  const chain = []; let previous = null; for (const name of phaseNames) { const value = { phase: name, recorded_at: desktop[name].recorded_at > cli[name].recorded_at ? desktop[name].recorded_at : cli[name].recorded_at, previous_digest: previous, observation_digests: [desktop[name].state_digest, cli[name].state_digest], evidence_paths: [...new Set([...desktop[name].evidence_paths, ...cli[name].evidence_paths])].sort(compareBytes) }; const chained = { ...value, state_digest: canonicalDigest(value) }; chain.push(chained); previous = chained.state_digest; }
  const allEvidence = [...evidenceFiles, ...releaseEvidenceFiles]; const out = join(outputRoot, "docs/live-proof/C0", artifactSet); mkdirSync(out, { recursive: true }); writeFileSync(join(out, "artifact_inventory.json"), canonicalInventoryBytes(inventory)); const manifest = { schema: "LiveProofV1", milestone: "C0-LIVE", commit_sha: inventory.source_commit, artifact_set_sha256: artifactSet, collector_kit_sha256: JSON.parse(readFileSync(join(kitRoot, "collector-kit.json"), "utf8")).kit_sha256, expires_at: new Date(Date.now() + 30 * 86400000).toISOString(), environments: [finalDesktop.environment, finalCli.environment], phase_chain: chain, evidence_files: allEvidence, release_verification: release, owner_snapshot_digests: { connections: finalDesktop.owner_snapshot_digests.connections, catalogue: finalDesktop.owner_snapshot_digests.catalogue, agent_access: finalDesktop.owner_snapshot_digests.agent_access, desktop_projection: desktopProjection, cli_projection: cliProjection }, snapshot_agreement: { desktop_cli: true, owners: true }, operator: process.env.C0_LIVE_OPERATOR ?? extra[0] ?? "", started_at: finalDesktop.started_at, finished_at: now(), verdict: "pass" };
  if (!manifest.operator) throw new Error("aggregate accepts only a supplied operator identity"); writeFileSync(join(out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`); execFileSync(process.execPath, [join(kitRoot, "validate-live-proof.bundle.mjs"), join(outputRoot, "docs/live-proof"), "--require-pass", "C0-LIVE", "--artifact-set", artifactSet, "--artifact-root", artifactRoot], { cwd: outputRoot, stdio: "inherit" });
} else {
  const sidecars = artifactSidecars(); const preflight = verifyPreflight("cli", sidecars); const acceptanceRoot = join(homedir(), "Library/Application Support/Enclavis Connect C0 Acceptance", artifactSet); const env = acceptanceEnv(join(dataPath(), "connectd-macos-arm64")); mkdirSync(stateDir, { recursive: true }); mkdirSync(join(stateDir, role), { recursive: true });
  if (phase === "prepare") {
    const installRoot = join(acceptanceRoot, "install"); if (existsSync(installRoot)) throw new Error("CLI acceptance install root already exists"); mkdirSync(installRoot, { recursive: true }); const zipExtract = record(run("ditto", ["-x", "-k", join(artifactRoot, sidecars.zip.relative_path), installRoot], process.cwd(), env), stateDir, "commands/desktop-zip-install.txt"); const app = join(installRoot, "Enclavis Connect.app"); const open = record(run("open", ["-a", app], process.cwd(), env), stateDir, "commands/desktop-launchservices-open.txt"); const npmRoot = join(installRoot, "node"); const npmInstall = record(run("npm", ["install", "--prefix", npmRoot, join(artifactRoot, sidecars.npm.relative_path)], process.cwd(), env), stateDir, "commands/npm-install.txt"); const bin = join(npmRoot, "node_modules/.bin/connect"); if (!existsSync(bin) || lstatSync(bin).isSymbolicLink() && !lstatSync(bin).isFile()) throw new Error("real npm install did not produce installed .bin/connect"); writeFileSync(join(stateDir, ".cli-installed-bin"), bin, { mode: 0o600, flag: "wx" }); const cliEnv = { ...env, ENCLAVIS_CONNECT_SIDECAR: join(npmRoot, "node_modules/@enclavis/connect/dist/runtime/connectd-macos-arm64") }; const concurrentResults = await runConcurrent([["open", ["-a", app]], [bin, ["status"]]], process.cwd(), cliEnv); const concurrentOpen = record(concurrentResults[0], stateDir, "commands/concurrent-desktop-open.txt"); const concurrentStatus = recordRaw(concurrentResults[1], stateDir, "commands/concurrent-cli-status.json"); const cliStatus = statusBody(JSON.parse(concurrentResults[1].stdout)); const desktopStatus = rawStatus(join(dataPath(), "connectd.sock"), stateDir, "commands/concurrent-desktop-status.json", cliEnv); const start = record(run(bin, ["start"], process.cwd(), cliEnv), stateDir, "commands/connect-start.txt"); const status = rawStatus(join(dataPath(), "connectd.sock"), stateDir, "commands/cli-status.json", cliEnv); const process = processIdentities(join(dataPath(), "connectd-macos-arm64"), sidecars.sha256); const owner = snapshots(cliStatus, "cli_projection"); const desktopOwner = snapshots(desktopStatus.status, "desktop_projection"); const ownerSnapshots = { connections: owner.connections, catalogue: owner.catalogue, agent_access: owner.agent_access, cli_projection: owner.cli_projection, desktop_projection: desktopOwner.desktop_projection }; const environment = { ...envBase("cli", sidecars.sha256, { ...preflight.preflight, installed_bin: "<acceptance-root>/" + relative(acceptanceRoot, bin) }, process, ownerSnapshots), owner_snapshot_digests: ownerSnapshots, public_action_evidence_paths: [concurrentOpen.output_path, concurrentStatus.output_path, desktopStatus.evidence.output_path, status.evidence.output_path] }; const screenshot = captureMedia("screencapture", ["-x"], stateDir, "desktop-empty-state.png", "commands/desktop-empty-state.txt", cliEnv); const evidence = [zipExtract, open, npmInstall, concurrentOpen, concurrentStatus, desktopStatus.evidence, start, status, screenshot, screenshot.transcript].map((entry) => ({ ...entry, kind: entry.kind ?? (entry.output_path.endsWith(".json") ? "environment" : "command-output"), purpose: entry.purpose ?? "operator_note" })); appendPhase(phaseValue("prepare", environment, evidence));
  } else {
    const prior = phaseObservation(readPhase(phaseNames[phaseNames.indexOf(phase) - 1])); const bin = installedBin(); const cliEnv = { ...env, ENCLAVIS_CONNECT_SIDECAR: join(dirname(dirname(bin)), "@enclavis/connect/dist/runtime/connectd-macos-arm64") };
    if (phase === "pre-reboot") { const before = record(run("launchctl", ["print", `${launchDomain()}/com.enclavis.connect.connectd`], process.cwd(), cliEnv), stateDir, "commands/launchd-before-reboot.txt"); const oldPid = prior.environment.process_identities[0]?.pid; if (!oldPid) throw new Error("recovery requires one observed PID"); const killed = record(run("kill", ["-KILL", String(oldPid)], process.cwd(), cliEnv), stateDir, "commands/connectd-terminate.txt"); const started = Date.now(); let next; while (Date.now() - started < 5000) { const values = processIdentities(join(dataPath(), "connectd-macos-arm64"), sidecars.sha256); if (values[0] && values[0].pid !== oldPid) { next = values; break; } await new Promise((resolvePromise) => setTimeout(resolvePromise, 50)); } if (!next) throw new Error("bounded crash recovery did not produce a distinct PID"); const recovered = rawStatus(join(dataPath(), "connectd.sock"), stateDir, "commands/connectd-recovery-status.json", cliEnv); const environment = { ...prior.environment, process_identities: next, recovery: { termination: "os_signal", termination_evidence: killed.output_path, restart_ms: Date.now() - started, restart_bound_ms: 5000, old_pid: oldPid, new_pid: next[0].pid, process_count_before: 1, process_count_after: next.length, executable_sha256: next[0].executable_sha256, sqlite_owner_count: 1, evidence_paths: [killed.output_path, recovered.evidence.output_path] }, owner_snapshot_digests: { ...prior.owner_snapshot_digests, ...snapshots(recovered.status, "cli_projection") } }; appendPhase(phaseValue("pre-reboot", environment, [before, killed, recovered.evidence].map((entry) => ({ ...entry, kind: "command-output", purpose: "operator_note" }))));
    } else if (phase === "post-reboot") { const before = prior.environment.boot_identity_before; const after = bootIdentity(); if (after === "0".repeat(64) || after === before || before === "pending") throw new Error("post-reboot requires a changed canonical boot identity"); const launch = record(run("launchctl", ["print", `${launchDomain()}/com.enclavis.connect.connectd`], process.cwd(), cliEnv), stateDir, "commands/launchd-after-reboot.txt"); const status = rawStatus(join(dataPath(), "connectd.sock"), stateDir, "commands/post-reboot-status.json", cliEnv); const process = processIdentities(join(dataPath(), "connectd-macos-arm64"), sidecars.sha256); const environment = { ...prior.environment, boot_identity_after: after, reboot_verified: true, process_identities: process, owner_snapshot_digests: { ...prior.owner_snapshot_digests, ...snapshots(status.status, "cli_projection") } }; appendPhase(phaseValue("post-reboot", environment, [launch, status.evidence].map((entry) => ({ ...entry, kind: entry.output_path.endsWith(".json") ? "environment" : "command-output", purpose: "operator_note" }))));
    } else { const preserve = record(run(bin, ["uninstall", "--preserve"], process.cwd(), cliEnv), stateDir, "commands/cleanup-preserve.txt"); const preserveShot = captureMedia("screencapture", ["-x"], stateDir, "cleanup-preserve.png", "commands/cleanup-preserve-screen.txt", cliEnv); if (!existsSync(dataPath()) || existsSync(launchAgent())) throw new Error("preserve cleanup observation failed"); const reinstall = record(run(bin, ["install"], process.cwd(), cliEnv), stateDir, "commands/cleanup-reinstall.txt"); const restart = record(run(bin, ["start"], process.cwd(), cliEnv), stateDir, "commands/cleanup-restart.txt"); const remove = record(run(bin, ["uninstall", "--remove"], process.cwd(), cliEnv), stateDir, "commands/cleanup-remove.txt"); const removeShot = captureMedia("screencapture", ["-x"], stateDir, "cleanup-remove.png", "commands/cleanup-remove-screen.txt", cliEnv); if (existsSync(dataPath()) || existsSync(launchAgent())) throw new Error("remove cleanup observation failed"); const environment = { ...prior.environment, cleanup: { preserve: { service: "removed", state: "preserved", evidence_paths: [preserve.output_path, preserveShot.output_path] }, remove: { service: "removed", state: "removed", evidence_paths: [remove.output_path, removeShot.output_path] } } }; appendPhase(phaseValue("finalize", environment, [preserve, preserveShot, preserveShot.transcript, reinstall, restart, remove, removeShot, removeShot.transcript].map((entry) => ({ ...entry, kind: entry.kind ?? "command-output", purpose: entry.purpose ?? (entry.output_path.includes("preserve") ? "cleanup_preserve" : "cleanup_remove") })))); }
  }
}
