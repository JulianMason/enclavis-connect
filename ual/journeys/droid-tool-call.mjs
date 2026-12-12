// Droid at its newest major version, attached to Connect, uses a connected tool when asked in plain words.
import { harnessToolSteps, npmInstall } from "../lib/harness-tool-journey.mjs";

export const title = "Droid uses a Connect tool";
export const needs = [];

const version = process.env.UAL_DROID_VERSION ?? "1.33.0";

export const steps = harnessToolSteps({
  name: "Droid", agentId: "droid", version, how: "with npm, under their own Node in their home",
  install: (ctx) => npmInstall(ctx, "droid", `droid@${version}`, version),
  // Connect hosts Droid and answers its asks, so the person passes no --auto flag.
  ask: (words) => `enclavis-connect run droid "${words}"`,
});
