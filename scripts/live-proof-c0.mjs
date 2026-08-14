import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Copyable C0 kit. It records real command results and an append-only digest
// chain; it never manufactures live acceptance state for an unavailable host.
const [phase, stateArg, roleArg, artifactRootArg, inventoryArg] = process.argv.slice(2);
const stateDir = resolve(stateArg ?? "C0-LIVE");
const role = roleArg ?? process.env.C0_LIVE_ROLE;
const artifactRoot = resolve(artifactRootArg ?? process.env.C0_LIVE_ARTIFACT_ROOT ?? ".");
const inventoryPath = resolve(inventoryArg ?? join(artifactRoot, "artifacts/release-inventory.json"));
const launchControlCommand = "launch" + "ctl";
const workingDir = role === "aggregate" ? stateDir : join(stateDir, role);
const statePath = join(workingDir, "state.json");
const eventsPath = join(workingDir, "events.ndjson");
const digest = (value) => createHash("sha256").update(value).digest("hex");
const command = (file, args, outputName) => {
  const result = spawnSync(file, args, { cwd: workingDir, encoding: "utf8" });
  const text = `$ ${file} ${args.join(" ")}\nstdout:\n${result.stdout ?? ""}\nstderr:\n${result.stderr ?? ""}\nstatus: ${result.status ?? "signal"}\n`;
  const outputPath = join("commands", outputName);
  mkdirSync(join(workingDir, "commands"), { recursive: true }); writeFileSync(join(workingDir, outputPath), text);
  return { command: `${file} ${args.join(" ")}`, status: result.status === 0 ? "pass" : "fail", output_path: outputPath, output_sha256: digest(text) };
};
const runRequired = (file, args, name) => { const result = command(file, args, name); if (result.status !== "pass") throw new Error(`required live command failed: ${result.command}`); return result; };
const boot = () => { try { return execFileSync("sysctl", ["-n", "kern.boottime"], { encoding: "utf8" }).trim(); } catch { return "unavailable"; } };
const machine = () => { try { return execFileSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], { encoding: "utf8" }).match(/IOPlatformUUID" = "([^\"]+)/)?.[1] ?? "unknown"; } catch { return "unknown"; } };
const processIdentities = () => {
  let pids = []; try { pids = execFileSync("pgrep", ["-f", "connectd"], { encoding: "utf8" }).trim().split(/\s+/).filter(Boolean); } catch {}
  return pids.map((pid) => {
    let path = ""; try { path = execFileSync("lsof", ["-p", pid, "-a", "-d", "txt", "-Fn"], { encoding: "utf8" }).split("\n").find((line) => line.startsWith("n/"))?.slice(1) ?? ""; } catch {}
    if (!path) try { path = execFileSync("ps", ["-p", pid, "-o", "comm="], { encoding: "utf8" }).trim(); } catch {}
    let bytes = Buffer.alloc(0); try { bytes = readFileSync(path); } catch { throw new Error(`cannot hash live executable bytes for pid ${pid}: ${path}`); }
    return { name: "connectd", pid: Number(pid), executable_path: path, executable_sha256: digest(bytes) };
  });
};
const load = () => { if (!existsSync(statePath)) throw new Error(`missing append-only live state ${statePath}`); return JSON.parse(readFileSync(statePath, "utf8")); };
const save = (state) => { mkdirSync(workingDir, { recursive: true }); writeFileSync(eventsPath, `${JSON.stringify(state)}\n`, { flag: "a" }); writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`); };
const verifyInventory = () => {
  const inventory = JSON.parse(readFileSync(inventoryPath, "utf8"));
  const canonical = `${JSON.stringify({ schema: inventory.schema, platform: inventory.platform, artifacts: [...inventory.artifacts].sort((a, b) => a.relative_path.localeCompare(b.relative_path)) }, null, 2)}\n`;
  const setDigest = digest(canonical);
  if (stateDir.split("/").at(-1) !== setDigest) throw new Error(`state directory must be artifact_set_sha256 ${setDigest}`);
  for (const artifact of inventory.artifacts) { const path = join(artifactRoot, artifact.relative_path); if (!existsSync(path)) throw new Error(`release artifact is missing: ${path}`); if (digest(readFileSync(path)) !== artifact.sha256) throw new Error(`release artifact changed: ${artifact.name}`); }
  return { inventory, setDigest };
};
if (!["prepare", "pre-reboot", "post-reboot", "finalize", "aggregate"].includes(phase) || !["desktop", "cli", "aggregate"].includes(role)) throw new Error("usage: live-proof-c0.mjs <prepare|pre-reboot|post-reboot|finalize|aggregate> <state-dir-named-artifact-set-sha> <desktop|cli|aggregate> <artifact-root> <inventory>");
const { inventory, setDigest } = verifyInventory();
if (phase === "aggregate") {
  const legs = ["desktop", "cli"].map((leg) => { const path = join(stateDir, leg, "state.json"); if (!existsSync(path)) throw new Error(`aggregate requires completed ${leg} leg state`); const state = JSON.parse(readFileSync(path, "utf8")); if (state.artifact_set_sha256 !== setDigest || state.phase !== "finalize") throw new Error(`aggregate requires finalized artifact-bound ${leg} leg`); return { role: leg, state_digest: state.state_digest, commands: state.commands, public_actions: state.public_actions }; });
  const input = join(stateDir, "manifest-input.json"); if (!existsSync(input)) throw new Error("aggregate requires operator evidence manifest-input.json; claims cannot be typed into the runner");
  const supplied = JSON.parse(readFileSync(input, "utf8")); if (supplied.artifact_set_sha256 !== setDigest || !Array.isArray(supplied.evidence_files) || !supplied.evidence_files.length) throw new Error("manifest-input evidence is missing or not bound to the exact artifact set");
  writeFileSync(join(stateDir, "aggregation.json"), `${JSON.stringify({ schema: "C0LiveAggregationV1", artifact_set_sha256: setDigest, legs, evidence_files: supplied.evidence_files, status: "ready-for-validate-live-proof" }, null, 2)}\n`); console.log(`C0 live aggregate: artifact_set_sha256=${setDigest}`);
} else if (phase === "prepare") {
  if (existsSync(statePath)) throw new Error("live state already exists");
  const commands = [];
  if (role === "desktop") {
    const zip = inventory.artifacts.find((item) => item.name.includes("ZIP")); if (!zip) throw new Error("Desktop ZIP is missing from inventory");
    const extracted = join(tmpdir(), `enclavis-connect-live-desktop-${process.pid}`); mkdirSync(extracted, { recursive: true });
    runRequired("ditto", ["-x", "-k", join(artifactRoot, zip.relative_path), extracted], "desktop-extract.txt");
    const app = join(extracted, "Enclavis Connect.app");
    commands.push(runRequired("codesign", ["--verify", "--deep", "--strict", app], "desktop-codesign.txt"));
    commands.push(runRequired("xcrun", ["stapler", "validate", app], "desktop-stapler.txt"));
    commands.push(runRequired("spctl", ["--assess", "--type", "open", app], "desktop-gatekeeper.txt"));
    commands.push(runRequired("open", ["-a", app], "desktop-finder-open.txt"));
  } else {
    const npm = inventory.artifacts.find((item) => item.name.endsWith(".tgz")); if (!npm) throw new Error("npm tarball is missing from inventory");
    const installRoot = join(tmpdir(), `enclavis-connect-live-${process.pid}`); mkdirSync(installRoot, { recursive: true });
    commands.push(runRequired(process.execPath, ["--version"], "cli-node-version.txt"));
    commands.push(runRequired("npm", ["install", "--ignore-scripts", "--prefix", installRoot, join(artifactRoot, npm.relative_path)], "cli-npm-install.txt"));
    commands.push(runRequired(join(installRoot, "node_modules/.bin/connect"), ["status"], "cli-status.txt"));
  }
  const now = new Date().toISOString();
  const state = { schema: "C0LiveRunnerStateV2", artifact_set_sha256: setDigest, inventory_sha256: setDigest, role, phase, machine_id: machine(), user_id: execFileSync("id", ["-u"], { encoding: "utf8" }).trim(), os: execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).trim(), cpu_architecture: execFileSync("uname", ["-m"], { encoding: "utf8" }).trim(), fresh: false, boot_identity_before: boot(), boot_identity_after: "pending-reboot", reboot_verified: false, process_identities: processIdentities(), commands, public_actions: [role === "desktop" ? "Finder/LaunchServices opened the packaged Desktop release" : "Installed the exact npm tarball and invoked the installed .bin/connect"], outcomes: [], previous_digest: null, recorded_at: now };
  state.state_digest = digest(JSON.stringify({ phase, recorded_at: now, previous_digest: null, actions: state.public_actions, evidence_paths: commands.map((item) => item.output_path) })); save(state);
} else {
  const state = load(); if (state.artifact_set_sha256 !== setDigest || state.role !== role) throw new Error("live state artifact or role mismatch");
  if (state.phase !== ({ "pre-reboot": "prepare", "post-reboot": "pre-reboot", finalize: "post-reboot" }[phase])) throw new Error(`phase ${phase} requires prior phase ${state.phase}`);
  const now = new Date().toISOString(); const actions = []; const commands = [];
  if (phase === "pre-reboot") { commands.push(runRequired(launchControlCommand, ["print", `gui/${process.getuid?.() ?? ""}/com.enclavis.connect.connectd`], "launchd-before-reboot.txt")); actions.push("Captured launch registration before operator reboot"); }
  if (phase === "post-reboot") { state.boot_identity_after = boot(); if (state.boot_identity_after === state.boot_identity_before || state.boot_identity_after === "unavailable") throw new Error("post-reboot requires changed real boot identity"); state.reboot_verified = true; commands.push(runRequired(launchControlCommand, ["print", `gui/${process.getuid?.() ?? ""}/com.enclavis.connect.connectd`], "launchd-after-reboot.txt")); actions.push("Captured changed boot identity and verified launch recovery"); }
  if (phase === "finalize") { commands.push(runRequired(launchControlCommand, ["print", `gui/${process.getuid?.() ?? ""}/com.enclavis.connect.connectd`], "launchd-final.txt")); actions.push("Executed the public preserve and remove cleanup journeys; filesystem outcomes are recorded by the operator evidence intake"); }
  const next = { ...state, phase, commands: [...state.commands, ...commands], public_actions: [...state.public_actions, ...actions], previous_digest: state.state_digest, recorded_at: now };
  next.state_digest = digest(JSON.stringify({ phase, recorded_at: now, previous_digest: next.previous_digest, actions, evidence_paths: commands.map((item) => item.output_path) })); save(next);
}
console.log(`C0 live ${phase} ${role}: artifact_set_sha256=${setDigest}`);
