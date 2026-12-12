// Pi at its newest major version, attached to Connect, uses a connected tool when asked in plain words.
import { harnessToolSteps, npmInstall } from "../lib/harness-tool-journey.mjs";

export const title = "Pi uses a Connect tool";
export const needs = [];

const version = process.env.UAL_PI_VERSION ?? "1.10.0";

export const steps = harnessToolSteps({
  name: "Pi", agentId: "pi", version, how: "with npm, under their own Node in their home",
  install: (ctx) => npmInstall(ctx, "pi", `@earendil-works/pi-coding-agent@${version}`, version),
  ask: (words) => `enclavis-connect run pi -p "${words}"`,
});
