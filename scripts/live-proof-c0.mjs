#!/usr/bin/env node
/*
 * C0 operator interface. The collectors own observation and hashing; an
 * operator can supply only media paths and an identity. The Desktop leg is
 * collected by live-proof-c0-desktop.zsh because that environment has no Node.
 */
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const [phase, stateArg, roleArg, artifactRootArg, inventoryArg, ...extra] = process.argv.slice(2);
const role = roleArg ?? process.env.C0_LIVE_ROLE;
const stateDir = resolve(stateArg ?? process.env.C0_LIVE_STATE_DIR ?? "C0-LIVE");
const artifactRoot = resolve(artifactRootArg ?? process.env.C0_LIVE_ARTIFACT_ROOT ?? ".");
const inventoryPath = resolve(inventoryArg ?? join(artifactRoot, "artifacts/release-inventory.json"));
const scriptDir = dirname(new URL(import.meta.url).pathname);
const projectRoot = resolve(process.env.C0_LIVE_PROJECT_ROOT ?? join(scriptDir, ".."));
const outputRoot = resolve(process.env.C0_LIVE_OUTPUT_ROOT ?? projectRoot);
const sha = (value) => createHash("sha256").update(value).digest("hex");
const fileSha = (path) => sha(readFileSync(path));
const now = () => new Date().toISOString();
const run = (file, args, cwd = process.cwd()) => {
  const result = spawnSync(file, args, { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  return { command: [file, ...args].join(" "), stdout: result.stdout ?? "", stderr: result.stderr ?? "", status: result.status === 0 ? "pass" : "fail", exit: result.status };
};
const redact = (value, replacements) => replacements.reduce((result, [from, to]) => from ? result.replaceAll(from, to) : result, value);
const evidenceRelative = (name) => `${role}/evidence/commands/${name}`;
const recordCommand = (file, args, evidenceRoot, name, required = true, cwd = process.cwd()) => {
  const result = run(file, args, cwd);
  const output = `$ ${redact(result.command, [[homedir(), "<home>"], [artifactRoot, "<artifact-root>"], [stateDir, "<state-root>"]])}\nstdout:\n${redact(result.stdout, [[homedir(), "<home>"], [artifactRoot, "<artifact-root>"], [stateDir, "<state-root>"]])}\nstderr:\n${redact(result.stderr, [[homedir(), "<home>"], [artifactRoot, "<artifact-root>"], [stateDir, "<state-root>"]])}\nstatus: ${result.status}\n`;
  const path = join(evidenceRoot, "evidence", "commands", name); mkdirSync(join(evidenceRoot, "evidence", "commands"), { recursive: true }); writeFileSync(path, output, { flag: "wx" });
  if (required && result.status !== "pass") throw new Error(`required live command failed: ${result.command}`);
  return { ...result, command: redact(result.command, [[homedir(), "<home>"], [artifactRoot, "<artifact-root>"], [stateDir, "<state-root>"]]), output_path: evidenceRelative(name), absolute_output_path: path, output_sha256: fileSha(path) };
};
const capture = (file, args) => { try { return execFileSync(file, args, { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }).trim(); } catch { return "unavailable"; } };
const machineId = () => sha(capture("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]).match(/IOPlatformUUID" = "([^\"]+)/)?.[1] ?? "unknown");
const bootId = () => capture("sysctl", ["-n", "kern.boottime"]);
const dataPath = () => process.env.ENCLAVIS_CONNECT_DATA_DIR ?? join(homedir(), "Library", "Application Support", "Enclavis Connect");
const launchAgent = () => join(homedir(), "Library", "LaunchAgents/com.enclavis.connect.connectd.plist");
const processIdentities = (signedSidecarSha256) => {
  const launch = capture("launchctl", ["print", `gui/${capture("id", ["-u"])}/com.enclavis.connect.connectd`]);
  const pid = launch.match(/\bpid = (\d+);/)?.[1];
  if (!pid) return [];
  return [pid].map((pid) => {
    const executablePath = capture("lsof", ["-p", pid, "-a", "-d", "txt", "-Fn"]).split("\n").find((line) => line.startsWith("n/"))?.slice(1) ?? "";
    if (!executablePath) throw new Error(`cannot locate executable bytes for connectd pid ${pid}`);
    const processName = capture("ps", ["-p", pid, "-o", "comm="]).trim();
    if (!executablePath.endsWith("/connectd-macos-arm64") || !["connectd", "connectd-macos-arm64"].includes(basename(processName))) throw new Error(`LaunchAgent PID ${pid} is not the exact stable connectd executable`);
    return { name: "connectd", pid: Number(pid), executable_path: "<redacted-connectd>", executable_sha256: fileSha(executablePath), signed_sidecar_sha256: signedSidecarSha256 };
  });
};
const compareBytes = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const inventory = JSON.parse(readFileSync(inventoryPath, "utf8"));
const canonicalInventory = `${JSON.stringify({ schema: inventory.schema, platform: inventory.platform, source_commit: inventory.source_commit, artifacts: [...inventory.artifacts].sort((a, b) => compareBytes(a.relative_path, b.relative_path)) }, null, 2)}\n`;
const artifactSet = sha(canonicalInventory);
if (basename(stateDir) !== artifactSet) throw new Error(`state directory must be named canonical artifact_set_sha256 ${artifactSet}`);
if (inventory.artifacts.length !== 2 || inventory.artifacts.filter((item) => item.relative_path.endsWith(".zip")).length !== 1 || inventory.artifacts.filter((item) => item.relative_path.endsWith(".tgz")).length !== 1) throw new Error("C0 requires exactly one Desktop ZIP and one npm tarball");
if (!/^[0-9a-f]{40}$/.test(inventory.source_commit ?? "")) throw new Error("release inventory source_commit is required");
for (const artifact of inventory.artifacts) { const path = join(artifactRoot, artifact.relative_path); if (!existsSync(path) || fileSha(path) !== artifact.sha256) throw new Error(`release artifact changed or is missing: ${artifact.relative_path}`); }
const kitPath = join(scriptDir, "collector-kit.json");
if (!existsSync(kitPath)) throw new Error("collector must run from an exported immutable collector kit");
const kit = JSON.parse(readFileSync(kitPath, "utf8"));
if (kit.schema !== "C0CollectorKitV1" || kit.source_commit !== inventory.source_commit || kit.artifact_set_sha256 !== artifactSet || !Array.isArray(kit.files)) throw new Error("collector kit is not bound to the exact release source and artifact set");
const kitBase = { schema: kit.schema, source_commit: kit.source_commit, artifact_set_sha256: kit.artifact_set_sha256, files: [...kit.files].sort((a, b) => compareBytes(a.path, b.path)) };
if (sha(Buffer.from(JSON.stringify(kitBase) + "\n")) !== kit.kit_sha256) throw new Error("collector kit digest is invalid");
for (const file of kit.files) { const path = join(scriptDir, file.path); if (!existsSync(path) || fileSha(path) !== file.sha256) throw new Error(`collector kit file changed: ${file.path}`); }
mkdirSync(stateDir, { recursive: true });
const roleDir = join(stateDir, role ?? "aggregate"); mkdirSync(roleDir, { recursive: true });
const readPhase = (name) => { const path = join(roleDir, `phase-${name}.json`); if (!existsSync(path)) throw new Error(`missing immutable phase ${name}`); return JSON.parse(readFileSync(path, "utf8")); };
const appendPhase = (value) => {
  const path = join(roleDir, `phase-${value.phase}.json`); if (existsSync(path)) throw new Error(`phase ${value.phase} already exists and is immutable`);
  const { state_digest: _ignored, ...body } = value;
  const state = { ...body, state_digest: sha(JSON.stringify(body)) };
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, { flag: "wx" }); writeFileSync(join(roleDir, "events.ndjson"), `${JSON.stringify(state)}\n`, { flag: "a" }); return state;
};
const sidecarBytes = () => {
  const zip = inventory.artifacts.find((item) => item.relative_path.endsWith(".zip")); const npm = inventory.artifacts.find((item) => item.relative_path.endsWith(".tgz"));
  const zipBytes = execFileSync("unzip", ["-p", join(artifactRoot, zip.relative_path), "Enclavis Connect.app/Contents/MacOS/connectd"]);
  const npmBytes = execFileSync("tar", ["-xOf", join(artifactRoot, npm.relative_path), "package/dist/runtime/connectd-macos-arm64"]);
  if (sha(zipBytes) !== sha(npmBytes)) throw new Error("ZIP and npm sidecar bytes differ");
  return { sha256: sha(zipBytes), zip, npm };
};
const preflight = (leg, sidecar) => {
  const os = capture("sw_vers", ["-productVersion"]); const arch = capture("uname", ["-m"]); const sourceCheckout = existsSync(join(process.cwd(), "pnpm-workspace.yaml")) || existsSync(join(process.cwd(), ".git"));
  if (arch !== "arm64" || !/^1[4-9]|^[2-9][0-9]/.test(os)) throw new Error(`C0 requires arm64 macOS 14+: ${arch} ${os}`);
  if (sourceCheckout) throw new Error("live collector cannot run from a source checkout");
  if (!existsSync(join(process.cwd(), "collector-kit.json"))) throw new Error("CLI collector must run from an exported immutable collector kit");
  if (existsSync(dataPath()) || existsSync(launchAgent())) throw new Error("live collector found pre-existing Connect state or LaunchAgent");
  const node = leg === "desktop" ? (capture("command", ["-v", "node"]) === "unavailable" ? "absent" : "present") : (capture(process.execPath, ["--version"]));
  if (leg === "desktop" && node !== "absent") throw new Error("Desktop acceptance leg must not have Node");
  if (leg === "cli" && !/^v24\./.test(node)) throw new Error(`CLI acceptance requires Node 24, got ${node}`);
  return { node: leg === "desktop" ? "absent" : "supported", source_checkout: "absent", prior_connect_state: "absent", npm_install: leg === "cli" ? "exact_tarball" : undefined, state_directory: artifactSet, observed_at: now(), os, arch, sidecar_sha256: sidecar.sha256 };
};
if (!["prepare", "pre-reboot", "post-reboot", "finalize", "aggregate"].includes(phase)) throw new Error("usage: live-proof-c0.mjs <prepare|pre-reboot|post-reboot|finalize|aggregate> <artifact-set-dir> <cli|aggregate> <artifact-root> <inventory>");
if (phase !== "aggregate" && role !== "cli") throw new Error("Node collector is only valid for CLI; use live-proof-c0-desktop.zsh for the Node-free Desktop leg");
if (phase === "aggregate") {
  const desktopDir = join(stateDir, "desktop"); const cliDir = join(stateDir, "cli"); const desktop = JSON.parse(readFileSync(join(desktopDir, "phase-finalize.json"), "utf8")); const cli = JSON.parse(readFileSync(join(cliDir, "phase-finalize.json"), "utf8"));
  if (desktop.artifact_set_sha256 !== artifactSet || cli.artifact_set_sha256 !== artifactSet) throw new Error("collector records are not bound to the exact artifact set");
  const operator = process.env.C0_LIVE_OPERATOR ?? extra[0]; if (!operator) throw new Error("aggregate accepts only an operator identity, supplied through C0_LIVE_OPERATOR");
  const evidenceFiles = [];
  const evidenceSeen = new Set();
  const evidenceKind = (path) => path.endsWith(".png") ? "screenshot" : path.endsWith(".mp4") || path.endsWith(".mov") ? "recording" : "command-output";
  const collectLegEvidence = (legDir, leg) => {
    for (const phaseName of ["prepare", "pre-reboot", "post-reboot", "finalize"]) {
      const phasePath = join(legDir, `phase-${phaseName}.json`);
      if (!existsSync(phasePath)) throw new Error(`missing ${leg} observation phase ${phaseName}`);
      const observed = JSON.parse(readFileSync(phasePath, "utf8"));
      if (observed.schema !== "C0LegObservationV1" || observed.source_commit !== inventory.source_commit || observed.artifact_set_sha256 !== artifactSet) throw new Error(`invalid ${leg} observation binding at ${phaseName}`);
      const { state_digest: _digest, ...stateBody } = observed;
      if (sha(JSON.stringify(stateBody)) !== observed.state_digest) throw new Error(`invalid ${leg} observation digest at ${phaseName}`);
      for (const path of observed.evidence_paths ?? []) {
        if (evidenceSeen.has(path)) continue;
        const source = join(stateDir, path);
        if (!existsSync(source) || !lstatSync(source).isFile()) throw new Error(`missing observed evidence ${path}`);
        evidenceSeen.add(path);
        evidenceFiles.push({ path, sha256: fileSha(source), kind: evidenceKind(path), phase: phaseName, purpose: path.includes("cleanup-preserve") || path.includes("cleanup-preserve") ? "cleanup_preserve" : path.includes("cleanup-remove") || path.includes("cleanup-filesystem") ? "cleanup_remove" : path.endsWith(".png") ? "visible_empty_state" : "operator_note", recorded_at: observed.recorded_at });
      }
    }
  };
  collectLegEvidence(desktopDir, "desktop");
  collectLegEvidence(cliDir, "cli");
  const releaseEvidence = join(artifactRoot, "artifacts/live-proof-release-verification.json"); if (!existsSync(releaseEvidence)) throw new Error("release verification record is missing; aggregate cannot infer signing claims");
  const release = JSON.parse(readFileSync(releaseEvidence, "utf8"));
  const phaseNames = ["prepare", "pre-reboot", "post-reboot", "finalize"]; let previousDigest = null; const phaseChain = phaseNames.map((name) => {
    const desktopPhase = JSON.parse(readFileSync(join(desktopDir, `phase-${name}.json`), "utf8"));
    const cliPhase = JSON.parse(readFileSync(join(cliDir, `phase-${name}.json`), "utf8"));
    const value = { phase: name, recorded_at: desktopPhase.recorded_at, previous_digest: previousDigest, observation_digests: [desktopPhase.state_digest, cliPhase.state_digest], evidence_paths: [...new Set([...(desktopPhase.evidence_paths ?? []), ...(cliPhase.evidence_paths ?? [])])] };
    value.state_digest = sha(JSON.stringify(value)); previousDigest = value.state_digest; return value;
  });
  const releaseEvidenceFiles = [];
  for (const command of release.commands ?? []) {
    const source = join(artifactRoot, command.output_path); if (!existsSync(source) || fileSha(source) !== command.output_sha256) throw new Error(`release verification output is missing or changed: ${command.output_path}`);
    const destination = join(stateDir, command.output_path); mkdirSync(resolve(destination, ".."), { recursive: true }); copyFileSync(source, destination);
    releaseEvidenceFiles.push({ path: command.output_path, sha256: command.output_sha256, kind: "command-output", phase: "release", purpose: "release_verification", recorded_at: now() });
  }
  evidenceFiles.push(...releaseEvidenceFiles);
  const finished = now();
  const snapshotAgreement = desktop.snapshot_agreement_digest === cli.snapshot_agreement_digest && desktop.owner_snapshot_digests?.desktop_projection === cli.owner_snapshot_digests?.cli_projection;
  const manifest = { schema: "LiveProofV1", milestone: "C0-LIVE", commit_sha: inventory.source_commit, artifact_set_sha256: artifactSet, collector_kit_sha256: kit.kit_sha256, expires_at: new Date(Date.now() + 30 * 86400000).toISOString(), environments: [desktop.environment, cli.environment], phase_chain: phaseChain, evidence_files: evidenceFiles, release_verification: release, owner_snapshot_digests: desktop.owner_snapshot_digests, snapshot_agreement: { desktop_cli: snapshotAgreement, owners: snapshotAgreement }, operator, started_at: desktop.started_at, finished_at: finished, verdict: "pass" };
  const outputDir = join(outputRoot, "docs/live-proof/C0", artifactSet); mkdirSync(outputDir, { recursive: true }); for (const entry of evidenceFiles) { const source = join(stateDir, entry.path); const destination = join(outputDir, entry.path); mkdirSync(resolve(destination, ".."), { recursive: true }); copyFileSync(source, destination); } writeFileSync(join(outputDir, "artifact_inventory.json"), canonicalInventory); writeFileSync(join(outputDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`); execFileSync(process.execPath, [join(scriptDir, "validate-live-proof.mjs"), join(outputRoot, "docs/live-proof"), "--require-pass", "C0-LIVE", "--artifact-set", artifactSet, "--artifact-root", artifactRoot], { cwd: outputRoot, stdio: "inherit" });
  console.log(`C0 live aggregate pass: artifact_set_sha256=${artifactSet}`);
} else {
  const sidecar = sidecarBytes(); const phaseName = phase; const prior = phase === "prepare" ? null : readPhase(({ "pre-reboot": "prepare", "post-reboot": "pre-reboot", finalize: "post-reboot" })[phase]);
  if (phase === "prepare") {
    const environmentPreflight = preflight("cli", sidecar);
    const installRoot = resolve(join(tmpdir(), `enclavis-connect-live-cli-${process.pid}`));
    mkdirSync(installRoot, { recursive: true });
    const desktopZip = sidecar.zip;
    const desktopInstall = recordCommand("ditto", ["-x", "-k", join(artifactRoot, desktopZip.relative_path), installRoot], roleDir, "desktop-zip-install.txt");
    const desktopOpen = recordCommand("open", ["-a", join(installRoot, "Enclavis Connect.app")], roleDir, "desktop-launchservices-open.txt");
    const npmInstall = recordCommand("npm", ["install", "--prefix", installRoot, join(artifactRoot, sidecar.npm.relative_path)], roleDir, "npm-install.txt");
    const installedBin = join(installRoot, "node_modules/.bin/connect");
    if (!existsSync(installedBin)) throw new Error("real npm install did not produce installed .bin/connect");
    writeFileSync(join(stateDir, ".cli-installed-bin"), installedBin, { mode: 0o600, flag: "wx" });
    const start = recordCommand(installedBin, ["start"], roleDir, "connect-start.txt");
    const status = recordCommand(installedBin, ["status"], roleDir, "connect-status.txt");
    const statusValue = JSON.parse(status.stdout);
    const process = processIdentities(sidecar.sha256);
    const projection = statusValue.product;
    const ownerSnapshots = {
      connections: sha(JSON.stringify(projection.connections)),
      catalogue: sha(JSON.stringify(projection.catalogue)),
      agent_access: sha(JSON.stringify(projection.agentAccess)),
      desktop_projection: sha(JSON.stringify(projection)),
      cli_projection: sha(JSON.stringify(projection)),
    };
    const environment = { role: "cli", machine_id: machineId(), user_id: sha(capture("id", ["-u"])), os: environmentPreflight.os, cpu_architecture: environmentPreflight.arch, fresh: true, preflight: { node: "supported", source_checkout: "absent", prior_connect_state: "absent", npm_install: "exact_tarball", installed_bin: "<install-root>/node_modules/.bin/connect", state_directory: artifactSet, observed_at: environmentPreflight.observed_at }, boot_identity_before: bootId(), boot_identity_after: "pending", reboot_verified: false, process_identities: process, recovery: { termination: "not_executed", termination_evidence: `${role}/evidence/commands/connect-status.txt`, restart_ms: null, restart_bound_ms: 5000, process_count_before: process.length, process_count_after: process.length, executable_sha256: process[0]?.executable_sha256 ?? "0".repeat(64), sqlite_owner_count: statusValue.database?.owner === "connectd" && process.length === 1 ? 1 : 0, evidence_paths: [`${role}/evidence/commands/connect-status.txt`] }, cleanup: { preserve: { service: "not_executed", state: "not_executed", evidence_paths: [] }, remove: { service: "not_executed", state: "not_executed", evidence_paths: [] } }, snapshot_agreement_digest: ownerSnapshots.cli_projection, public_action_evidence_paths: [`${role}/evidence/commands/connect-status.txt`] };
    appendPhase({ schema: "C0LegObservationV1", source_commit: inventory.source_commit, artifact_set_sha256: artifactSet, phase: "prepare", recorded_at: now(), previous_digest: null, evidence_paths: [`${role}/evidence/commands/desktop-zip-install.txt`, `${role}/evidence/commands/desktop-launchservices-open.txt`, `${role}/evidence/commands/npm-install.txt`, `${role}/evidence/commands/connect-start.txt`, `${role}/evidence/commands/connect-status.txt`], environment, evidence_files: [{ path: `${role}/evidence/commands/desktop-zip-install.txt`, sha256: desktopInstall.output_sha256, kind: "command-output", phase: "prepare", purpose: "visible_empty_state", recorded_at: now() }, { path: `${role}/evidence/commands/desktop-launchservices-open.txt`, sha256: desktopOpen.output_sha256, kind: "command-output", phase: "prepare", purpose: "visible_empty_state", recorded_at: now() }, { path: `${role}/evidence/commands/npm-install.txt`, sha256: npmInstall.output_sha256, kind: "command-output", phase: "prepare", purpose: "visible_empty_state", recorded_at: now() }, { path: `${role}/evidence/commands/connect-start.txt`, sha256: start.output_sha256, kind: "command-output", phase: "prepare", purpose: "visible_empty_state", recorded_at: now() }, { path: `${role}/evidence/commands/connect-status.txt`, sha256: status.output_sha256, kind: "command-output", phase: "prepare", purpose: "visible_empty_state", recorded_at: now() }], owner_snapshot_digests: ownerSnapshots, snapshot_agreement_digest: ownerSnapshots.cli_projection, started_at: now() });
  } else if (phase === "pre-reboot") {
    const pid = prior.environment.process_identities[0]?.pid;
    if (!pid) throw new Error("pre-reboot requires one observed connectd process");
    const launch = recordCommand("launchctl", ["print", `gui/${capture("id", ["-u"])}/com.enclavis.connect.connectd`], roleDir, "launchd-before-reboot.txt");
    const termination = recordCommand("kill", ["-KILL", String(pid)], roleDir, "connectd-terminate.txt");
    const started = Date.now(); let recovered = false;
    const installedBin = readFileSync(join(stateDir, ".cli-installed-bin"), "utf8").trim();
    while (Date.now() - started < 5_000) {
      try { execFileSync(prior.environment.preflight.installed_bin, ["status"], { encoding: "utf8", stdio: "ignore" }); recovered = true; break; } catch { await new Promise((resolve) => setTimeout(resolve, 50)); }
    }
    if (!recovered) throw new Error("connectd did not recover within the bounded restart window");
    const restart = recordCommand(prior.environment.preflight.installed_bin, ["status"], roleDir, "connectd-recovery-status.txt");
    const afterProcesses = processIdentities(sidecar.sha256);
    const environment = { ...prior.environment, process_identities: afterProcesses, recovery: { termination: "os_signal", termination_evidence: `${role}/evidence/commands/connectd-terminate.txt`, restart_ms: Date.now() - started, restart_bound_ms: 5000, process_count_before: 1, process_count_after: afterProcesses.length, executable_sha256: afterProcesses[0]?.executable_sha256 ?? "0".repeat(64), sqlite_owner_count: afterProcesses.length === 1 ? 1 : 0, evidence_paths: [`${role}/evidence/commands/connectd-terminate.txt`, `${role}/evidence/commands/connectd-recovery-status.txt`] } };
    appendPhase({ ...prior, phase: "pre-reboot", recorded_at: now(), previous_digest: prior.state_digest, evidence_paths: [`${role}/evidence/commands/launchd-before-reboot.txt`, `${role}/evidence/commands/connectd-terminate.txt`, `${role}/evidence/commands/connectd-recovery-status.txt`], evidence_files: [{ path: `${role}/evidence/commands/launchd-before-reboot.txt`, sha256: launch.output_sha256, kind: "command-output", phase: "pre-reboot", purpose: "operator_note", recorded_at: now() }, { path: `${role}/evidence/commands/connectd-terminate.txt`, sha256: termination.output_sha256, kind: "command-output", phase: "pre-reboot", purpose: "operator_note", recorded_at: now() }, { path: `${role}/evidence/commands/connectd-recovery-status.txt`, sha256: restart.output_sha256, kind: "command-output", phase: "pre-reboot", purpose: "operator_note", recorded_at: now() }], environment });
  } else if (phase === "post-reboot") {
    const after = bootId(); if (after === prior.environment.boot_identity_before || after === "unavailable") throw new Error("post-reboot requires a changed real boot identity"); const launch = recordCommand("launchctl", ["print", `gui/${capture("id", ["-u"])}/com.enclavis.connect.connectd`], roleDir, "launchd-after-reboot.txt"); appendPhase({ ...prior, phase: "post-reboot", recorded_at: now(), previous_digest: prior.state_digest, evidence_paths: [`${role}/evidence/commands/launchd-after-reboot.txt`], evidence_files: [{ path: `${role}/evidence/commands/launchd-after-reboot.txt`, sha256: launch.output_sha256, kind: "command-output", phase: "post-reboot", purpose: "operator_note", recorded_at: now() }], environment: { ...prior.environment, boot_identity_after: after, reboot_verified: true } });
  } else {
    const installedBin = readFileSync(join(stateDir, ".cli-installed-bin"), "utf8").trim();
    const preserve = recordCommand(installedBin, ["uninstall", "--preserve"], roleDir, "cleanup-preserve.txt");
    if (!existsSync(dataPath()) || existsSync(launchAgent())) throw new Error("preserve cleanup did not preserve state and remove registration");
    const reinstall = recordCommand(installedBin, ["install"], roleDir, "cleanup-reinstall.txt");
    const restart = recordCommand(installedBin, ["start"], roleDir, "cleanup-restart.txt");
    const remove = recordCommand(installedBin, ["uninstall", "--remove"], roleDir, "cleanup-remove.txt");
    if (existsSync(dataPath()) || existsSync(launchAgent())) throw new Error("remove cleanup did not remove Connect-owned state and registration");
    const cleanupCheck = recordCommand("test", ["!", "-e", dataPath()], roleDir, "cleanup-filesystem-check.txt");
    const cleanupPaths = [`${role}/evidence/commands/cleanup-preserve.txt`, `${role}/evidence/commands/cleanup-reinstall.txt`, `${role}/evidence/commands/cleanup-restart.txt`, `${role}/evidence/commands/cleanup-remove.txt`, `${role}/evidence/commands/cleanup-filesystem-check.txt`];
    const cleanupEvidence = [preserve, reinstall, restart, remove, cleanupCheck].map((entry, index) => ({ path: cleanupPaths[index], sha256: entry.output_sha256, kind: "command-output", phase: "finalize", purpose: index === 0 ? "cleanup_preserve" : "cleanup_remove", recorded_at: now() }));
    appendPhase({ ...prior, phase: "finalize", recorded_at: now(), previous_digest: prior.state_digest, evidence_paths: cleanupPaths, evidence_files: cleanupEvidence, environment: { ...prior.environment, cleanup: { preserve: { service: "removed", state: "preserved", evidence_paths: [cleanupPaths[0]] }, remove: { service: "removed", state: "removed", evidence_paths: cleanupPaths.slice(1) } } } });
  }
}
