// pnpm ual [journey ...] [--dir <work dir>]
// Runs each journey against its own scratch Connect, then writes report.md in the run folder.
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, realpathSync, lstatSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { ensureSidecar, harnesses, repo, scratch } from "./lib/scratch.mjs";

const pin = JSON.parse(readFileSync(join(repo, "sources/runtime-pins.json"), "utf8")).node.version;
if (process.version !== `v${pin}`) { console.error(`Use the pinned Node ${pin}. This is ${process.version}.`); process.exit(2); }

const args = process.argv.slice(2);
const at = args.indexOf("--dir");
// Short, since Connect's socket lives under the run folder and macOS caps socket paths at 104 bytes.
const stamp = new Date().toISOString().replace(/\..*/, "").replace(/[-:]/g, "").replace("T", "-");
const root = at >= 0 ? args.splice(at, 2)[1] : join(homedir(), ".cache/enclavis-work/ual-runs", stamp);
const all = readdirSync(join(repo, "ual/journeys")).filter((name) => name.endsWith(".mjs")).map((name) => name.slice(0, -4)).sort();
// Browser recovery needs a dedicated, already offline Mac. Never provision it in a normal run.
const guarded = "browser-recovery-live";
if (args.includes(guarded)) { console.error("Use node ual/m6-live.mjs recovery on the isolated M6 Mac."); process.exit(2); }
const physical = "phone-safari";
const optIn = new Set(["phone-admission-restart", "shared-resume"]);
const packaged = new Set(["brain-live", "shared-codex-multipart", "live-handoffs", "shared-native", ...optIn]);
const chosen = args.length ? args : all.filter(name => name !== physical && name !== guarded && !packaged.has(name));
const isolated = chosen.some(name => packaged.has(name));
const multipartLuna = process.env.UAL_MULTIPART_LUNA;
const delegatedModel = optIn.has(chosen[0]) || (chosen[0] === "shared-codex-multipart" && multipartLuna === "1") || (chosen[0] === "shared-native" && !process.env.UAL_CLAUDE) ? "gpt-6-luna" : "gpt-6.3-astra";
if (isolated && (chosen.length !== 1 || at < 0 || !root || process.env.UAL_ZEN_MODEL || !process.env.UAL_DELEGATION_FILE?.startsWith("/") ||
    (multipartLuna !== undefined && (multipartLuna !== "1" || chosen[0] !== "shared-codex-multipart")) ||
    (chosen[0] === "live-handoffs" && (process.env.UAL_M2_OPENCODE ?? "2.5.1") !== "2.5.1") ||
    process.env.UAL_DELEGATION_MODEL !== delegatedModel || !/^phoneual\.[a-f0-9]{32}$/.test(process.env.ENCLAVIS_CONNECT_KEYCHAIN_SERVICE ?? "") ||
    !/^[a-f0-9]{64}$/.test(process.env.UAL_SIDECAR_SHA256 ?? ""))) {
  console.error("Run this journey alone with --dir, its pinned delegated model (gpt-6-luna for shared-resume, phone-admission-restart and Codex shared-native, or shared-codex-multipart only with UAL_MULTIPART_LUNA=1; otherwise gpt-6.3-astra), an isolated namespace and the approved packaged daemon digest.");
  process.exit(2);
}
if (chosen.includes(physical) && (chosen.length !== 1 || process.env.UAL_PHYSICAL_IPHONE !== "1" || at < 0 || !root ||
    process.platform !== "darwin" || process.env.UAL_COMBINED !== "1" || process.env.UAL_PHONE_RSS !== "1" || process.env.UAL_ZEN_MODEL ||
    !/^phoneual\.[a-f0-9]{32}$/.test(process.env.ENCLAVIS_CONNECT_KEYCHAIN_SERVICE ?? "") || !/^[a-f0-9]{64}$/.test(process.env.UAL_SIDECAR_SHA256 ?? "") ||
    process.env.UAL_MULTIPART_LUNA !== undefined || !process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY || !(process.stdout.columns >= 80 && process.stdout.rows >= 36) ||
    !process.env.UAL_PHONE_ASSETS || !process.env.UAL_DELEGATION_FILE || process.env.UAL_DELEGATION_MODEL !== "gpt-6.3-astra" ||
    !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1$/.test(process.env.UAL_DELEGATION_URL ?? "") || !URL.canParse(process.env.UAL_DELEGATION_URL) ||
    ![process.env.UAL_CODEX, process.env.UAL_OPENCODE].every(path => path && existsSync(path)) ||
    !["connectd-macos-arm64", "conductor-runtime.cjs", "conductor-runtime-manifest.json"].every(name => existsSync(join(repo, "artifacts", name))))) {
  console.error("Run phone-safari alone with a physical iPhone, private terminal, delegation, pinned harnesses and prepackaged daemon. See ual/phone-safari.md.");
  process.exit(2);
}
const unknown = chosen.filter((name) => !optIn.has(name) && !all.includes(name));
if (unknown.length) { console.error(`No journey named ${unknown.join(", ")}. Journeys: ${all.join(", ")}`); process.exit(2); }
const recovery = optIn.has(chosen[0]) ? await import(`./opt-in/${chosen[0]}.mjs`) : undefined;
const approved = {};
if (recovery) {
  const dir = lstatSync(root);
  if (!dir.isDirectory() || realpathSync(root) !== root || dir.uid !== process.getuid() || (dir.mode & 0o077) || readdirSync(root).length)
    throw new Error(`${chosen[0]} requires an empty private run directory.`);
  await recovery.preflight(approved);
} else mkdirSync(root, { recursive: true, mode: 0o700 });
if (!chosen.includes(physical) && !isolated) ensureSidecar(join(root, "package-daemon.log"));

// A command line mentioning the scratch path is evidence to inspect, never
// authority to signal that PID. Only ctx.stop owns the children it started.
const leftovers = (dir) => {
  const result = spawnSync("/bin/ps", ["-Ao", "pid=,args="], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  if (result.status !== 0 || result.error || !result.stdout) return undefined;
  return result.stdout.split("\n").filter(line => line.includes(dir))
    .map(line => Number(line.trim().split(/\s+/)[0])).filter(pid => pid && pid !== process.pid);
};

const results = [];
for (const name of chosen) {
  const journey = recovery ?? await import(`./journeys/${name}.mjs`);
  if (journey.loopbackOnly && process.env.UAL_DELEGATION_FILE) throw new Error(`${name} requires a scratch model. Unset UAL_DELEGATION_FILE.`);
  const missing = (journey.needs ?? []).filter((tool) => !harnesses()[tool]);
  const result = { name, title: journey.title, steps: [], outcome: "pass" };
  results.push(result);
  console.log(`\n${journey.title}`);
  if (missing.length) { result.outcome = name === physical || isolated ? "fail" : "skipped"; result.note = `${missing.join(", ")} is not installed`; console.log(`  ${result.outcome}: ${result.note}`); continue; }
  const state = recovery ? approved : {};
  if (name === physical) await journey.preflight(state);
  const ctx = await scratch(join(root, name));
  let failed = false;
  try {
    await journey.beforeStart?.(ctx, state);
    await ctx.start();
    for (const step of journey.steps) {
      const row = { kind: step.setup ? "setup" : "user", does: step.setup ?? step.user, sees: step.see ?? "", evidence: [] };
      result.steps.push(row);
      if (failed) { row.outcome = "not run"; continue; }
      try {
        const saved = await step.run(ctx, state);
        row.evidence = [saved].flat().filter(Boolean);
        row.outcome = "pass";
      } catch (error) {
        row.outcome = "fail"; row.why = error.message; row.evidence = error.evidence ?? [];
        failed = true; result.outcome = "fail";
      }
      console.log(`  ${row.outcome.padEnd(7)} ${row.does}${row.why ? `\n          ${row.why}` : ""}`);
    }
  } catch (error) {
    result.outcome = "fail"; result.note = error.message; console.log(`  fail    ${error.message}`);
  } finally {
    try { await ctx.stop(); } catch (error) {
      result.outcome = "fail";
      const stages = (Array.isArray(error?.stages) ? error.stages : []).filter(stage => typeof stage === "string" && /^(ending-\d+|daemon|child-\d+):[a-z-]+$/.test(stage));
      result.note = `${result.note ? `${result.note} ` : ""}Scratch cleanup failed${stages.length ? ` at ${stages.join(", ")}` : ""}.`;
    }
    const stray = leftovers(ctx.dir);
    if (name === physical && (result.steps.length !== 6 || result.steps.some(row => row.outcome !== "pass"))) result.outcome = "fail";
    if (!stray || stray.length || !ctx.stopped) {
      result.outcome = "fail";
      result.note = `${result.note ? `${result.note} ` : ""}Scratch shutdown unconfirmed. Inspect before another run.`;
    }
  }
}

const lines = [`# UAL run ${stamp}`, "", `Run folder: ${root}`, ""];
for (const result of results) {
  lines.push(`## ${result.title}: ${result.outcome}`, "");
  if (result.note) lines.push(result.note, "");
  for (const [index, row] of result.steps.entries()) {
    lines.push(`${index + 1}. [${row.outcome}] ${row.kind === "setup" ? "Setup: " : ""}${row.does}`);
    if (row.sees) lines.push(`   Sees: ${row.sees}`);
    if (row.why) lines.push(`   Why: ${row.why}`);
    for (const path of row.evidence) lines.push(`   Evidence: ${path}`);
  }
  lines.push("");
}
writeFileSync(join(root, "report.md"), lines.join("\n"));
writeFileSync(join(root, "report.json"), JSON.stringify(results, null, 2));
console.log(`\nReport: ${join(root, "report.md")}`);
process.exit(results.some((result) => result.outcome === "fail") ? 1 : 0);
