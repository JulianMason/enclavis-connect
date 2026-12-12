// Droid at its newest major version, attached to Connect, uses a connected tool when asked in plain words.
import { harnessToolSteps, npmInstall } from "../lib/harness-tool-journey.mjs";

export const title = "Droid uses a Connect tool";
export const needs = [];

const version = process.env.UAL_DROID_VERSION ?? "1.33.0";

export const steps = harnessToolSteps({
  name: "Droid", agentId: "droid", version, how: "with npm, under their own Node in their home",
  install: (ctx) => npmInstall(ctx, "droid", `droid@${version}`, version),
  // Droid exec is read only by default and rates a tool with no safety hints as high impact, so the person passes --auto high as Droid asks.
  ask: (words) => `enclavis-connect run droid --auto high "${words}"`,
});
