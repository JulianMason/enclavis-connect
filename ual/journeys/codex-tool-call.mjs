// Codex CLI at the version Connect pins, attached to Connect, uses a connected tool when asked in plain words.
import { harnessToolSteps, npmInstall } from "../lib/harness-tool-journey.mjs";

export const title = "Codex CLI uses a Connect tool";
export const needs = [];

const version = process.env.UAL_CODEX_VERSION ?? "0.177.3";

export const steps = harnessToolSteps({
  name: "Codex", agentId: "codex", version, how: "with npm, under their own Node in their home",
  install: (ctx) => npmInstall(ctx, "codex", `@openai/codex@${version}`, version),
  ask: (words) => `enclavis-connect run codex exec --skip-git-repo-check "${words}"`,
  waitsLong: true,
});
