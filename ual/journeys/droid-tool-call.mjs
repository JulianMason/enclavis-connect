// Droid at its newest major version, attached to Connect, uses a connected tool when asked in plain words.
// Control first: when the model does not call the tool in Connect's tool check, the attach fails and
// Connect logs why. Then the real attach passes and Connect logs no tool check failure.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fail } from "../lib/scratch.mjs";
import { harnessToolSteps, npmInstall } from "../lib/harness-tool-journey.mjs";

export const title = "Droid uses a Connect tool";
export const needs = [];

const version = process.env.UAL_DROID_VERSION ?? "1.33.0";

const daemonLog = (ctx) => readFileSync(join(ctx.dir, "daemon.log"), "utf8");
const canaryFailures = (text) => text.split("\n").filter((line) => line.includes("\"agent_canary_failed\"") && line.includes("\"agentId\":\"droid\""));

const steps = harnessToolSteps({
  name: "Droid", agentId: "droid", version, how: "with npm, under their own Node in their home",
  install: (ctx) => npmInstall(ctx, "droid", `droid@${version}`, version),
  // Connect hosts Droid and answers its asks, so the person passes no --auto flag.
  ask: (words) => `enclavis-connect run droid "${words}"`,
});

const attachAt = steps.findIndex((step) => step.user?.startsWith("Attaches Droid"));
const attachStep = steps[attachAt];

const control = {
  user: "Control: the model answers Connect's tool check without calling the tool. Attaches Droid: control agents.attach prepare, then commit with --confirm.",
  see: "Connect does not keep the change, and its log says Droid's tool check failed with no call seen.",
  run: async (ctx, state) => {
    state.fixtures.model.skipToolCheck = true;
    const change = await ctx.change("attach-droid-control", "agents.attach", { kind: "attach", agentId: "droid" }, { timeoutMs: 300_000 });
    state.fixtures.model.skipToolCheck = false;
    const failures = canaryFailures(daemonLog(ctx));
    const path = ctx.save("control-canary-log.txt", `attach status: ${change.result.status}\n${failures.join("\n")}\n`);
    if (change.result.status === "applied") fail("Connect kept the attach although the tool check never called the tool.", path, ...change.paths);
    if (!failures.some((line) => line.includes("\"kind\":\"tool\"") && line.includes("\"witnessObserved\":false"))) fail("Connect did not log the failed tool check.", path);
    state.logFrom = daemonLog(ctx).length;
    return [path, ...change.paths];
  },
};

const clean = {
  user: "Reads Connect's log for the attach that passed.",
  see: "No tool or model check failure for Droid since the control.",
  run: async (ctx, state) => {
    const failures = canaryFailures(daemonLog(ctx).slice(state.logFrom));
    const path = ctx.save("attach-canary-log.txt", `Droid check failures since the control: ${failures.length}\n${failures.join("\n")}\n`);
    if (failures.length > 0) fail("Connect logged a Droid check failure on an attach that passed.", path);
    return path;
  },
};

if (attachStep === undefined) throw new Error("The shared steps have no attach step.");
steps.splice(attachAt, 1, control, attachStep, clean);

export { steps };
