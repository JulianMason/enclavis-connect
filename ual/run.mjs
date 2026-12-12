// pnpm ual [journey ...] [--dir <work dir>]
// Runs each journey against its own scratch Connect, then writes report.md in the run folder.
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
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
const chosen = args.length ? args : all;
const unknown = chosen.filter((name) => !all.includes(name));
if (unknown.length) { console.error(`No journey named ${unknown.join(", ")}. Journeys: ${all.join(", ")}`); process.exit(2); }
mkdirSync(root, { recursive: true, mode: 0o700 });
ensureSidecar(join(root, "package-daemon.log"));

const leftovers = (dir) => spawnSync("/bin/ps", ["-Ao", "pid=,args="], { encoding: "utf8" }).stdout.split("\n")
  .filter((line) => line.includes(dir)).map((line) => Number(line.trim().split(/\s+/)[0])).filter((pid) => pid && pid !== process.pid);

const results = [];
for (const name of chosen) {
  const journey = await import(`./journeys/${name}.mjs`);
  const missing = (journey.needs ?? []).filter((tool) => !harnesses()[tool]);
  const result = { name, title: journey.title, steps: [], outcome: "pass" };
  results.push(result);
  console.log(`\n${journey.title}`);
  if (missing.length) { result.outcome = "skipped"; result.note = `${missing.join(", ")} is not installed`; console.log(`  skipped: ${result.note}`); continue; }
  const ctx = await scratch(join(root, name));
  const state = {};
  let failed = false;
  try {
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
    await ctx.stop();
    const stray = leftovers(ctx.dir);
    for (const pid of stray) try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
    if (stray.length) result.note = `${result.note ? `${result.note} ` : ""}Stopped ${stray.length} leftover process(es).`;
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
