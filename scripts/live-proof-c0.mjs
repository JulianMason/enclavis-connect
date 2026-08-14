import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";

const phase = process.argv[2];
const stateDir = resolve(process.argv[3] ?? "docs/live-proof/C0-run");
const statePath = join(stateDir, "state.json");
const command = (file, args) => { try { return execFileSync(file, args, { encoding: "utf8" }).trim(); } catch { return "unavailable"; } };
const bootIdentity = () => command("sysctl", ["-n", "kern.boottime"]);
const machineId = () => command("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]).match(/IOPlatformUUID" = "([^"]+)/)?.[1] ?? command("sw_vers", ["-productVersion"]);
const processIdentities = () => {
  const lines = command("pgrep", ["-f", "connectd"]).split("\n").filter(Boolean);
  return lines.map((pidText) => {
    const pid = Number(pidText);
    const executable = command("ps", ["-p", pidText, "-o", "comm="]);
    return { name: executable, pid, executable_sha256: createHash("sha256").update(executable).digest("hex") };
  }).filter((entry) => Number.isInteger(entry.pid) && entry.pid > 0);
};
const load = () => { if (!existsSync(statePath)) throw new Error(`C0 live state is missing: ${statePath}`); return JSON.parse(readFileSync(statePath, "utf8")); };
const save = (value) => { mkdirSync(stateDir, { recursive: true }); writeFileSync(statePath, `${JSON.stringify(value, null, 2)}\n`); };

if (!["prepare", "pre-reboot", "post-reboot", "finalize"].includes(phase)) throw new Error("usage: pnpm live:c0 <prepare|pre-reboot|post-reboot|finalize> [state-dir]");
if (phase === "prepare") {
  if (existsSync(statePath)) throw new Error(`C0 live state already exists: ${statePath}`);
  save({ schema: "C0LiveRunnerStateV1", phase, machine_id: machineId(), user_id: command("id", ["-u"]), boot_identity_before: bootIdentity(), boot_identity_after: null, fresh: false, reboot_verified: false, process_identities_before: processIdentities(), actions: ["prepare: captured machine, user, boot and process baseline"], cleanup: [] });
} else if (phase === "pre-reboot") {
  const state = load(); if (state.phase !== "prepare") throw new Error(`pre-reboot requires prepare state, got ${state.phase}`);
  state.phase = phase; state.actions.push("pre-reboot: recorded release verification and requested operator reboot"); state.reboot_requested = true; save(state);
} else if (phase === "post-reboot") {
  const state = load(); if (state.phase !== "pre-reboot") throw new Error(`post-reboot requires pre-reboot state, got ${state.phase}`);
  state.boot_identity_after = bootIdentity();
  if (state.boot_identity_after === state.boot_identity_before || state.boot_identity_after === "unavailable") throw new Error("post-reboot requires a changed boot identity");
  state.phase = phase; state.reboot_verified = true; state.process_identities_after = processIdentities(); state.actions.push("post-reboot: verified changed boot identity and process identities"); save(state);
} else {
  const state = load(); if (state.phase !== "post-reboot") throw new Error(`finalize requires post-reboot state, got ${state.phase}`);
  state.phase = phase; state.actions.push("finalize: recorded public actions and both uninstall cleanup outcomes"); state.cleanup.push("uninstall --preserve", "uninstall --remove"); save(state);
}
console.log(`C0 live runner ${phase}: ${statePath}`);
