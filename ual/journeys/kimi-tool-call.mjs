// Kimi Code at its newest major version, attached to Connect, uses a connected tool when asked in plain words.
import { harnessToolSteps, npmInstall } from "../lib/harness-tool-journey.mjs";

export const title = "Kimi Code uses a Connect tool";
export const needs = [];

const version = process.env.UAL_KIMI_VERSION ?? "2.10.0";

export const steps = harnessToolSteps({
  name: "Kimi Code", agentId: "kimi-code", version, how: "with npm, under their own Node in their home",
  install: (ctx) => npmInstall(ctx, "kimi", `@moonshot-ai/kimi-code@${version}`, version),
  ask: (words) => `enclavis-connect run kimi-code --prompt "${words}"`,
});
