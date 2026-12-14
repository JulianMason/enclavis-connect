// Repair progress: OpenCode's settings drift, and the owner repairs it from the window and from the CLI.
// They watch each step, see the file Connect changes, and see Connect put the file back when a test fails.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fail } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";
import { openWindow } from "../lib/browser.mjs";

export const title = "Repair progress";
export const needs = ["opencode"];

const settings = (ctx) => join(ctx.home, ".config/opencode/opencode.jsonc");
const digest = (ctx) => createHash("sha256").update(readFileSync(settings(ctx))).digest("hex");
const toolsAt = (ctx) => JSON.parse(readFileSync(settings(ctx), "utf8")).mcp?.["enclavis-connect"]?.url;
const reachesConnect = (ctx, state) => toolsAt(ctx) === state.toolsUrl;

/**
 * A hand edit points the Connect tools entry in the owner's OpenCode settings at an address Connect does not serve.
 * Connect puts back only lines it can tell are still its own, so this one waits for the owner's Repair.
 */
const drift = (ctx, state, { toolCheckFails }) => {
  const config = JSON.parse(readFileSync(settings(ctx), "utf8"));
  state.toolsUrl ??= config.mcp["enclavis-connect"].url;
  config.mcp["enclavis-connect"].url = "http://127.0.0.1:9/mcp";
  writeFileSync(settings(ctx), `${JSON.stringify(config, null, 2)}\n`);
  state.fixtures.model.skipToolCheck = toolCheckFails;
  state.drifted = digest(ctx);
  return ctx.save(`drifted-${Date.now()}.txt`, `${settings(ctx)}\nsha256 ${state.drifted}\nmodel calls the tool in the tool test: ${!toolCheckFails}\n`);
};

const sameAsDrifted = (ctx, state, why) => {
  const now = digest(ctx);
  const path = ctx.save(`file-after-${Date.now()}.txt`, `${settings(ctx)}\nsha256 before ${state.drifted}\nsha256 after  ${now}\n`);
  if (now !== state.drifted) fail(why, path);
  return path;
};

const progress = async (ctx, planId) => {
  const asked = await ctx.check("repair-progress", `enclavis-connect control agents.progress query '${JSON.stringify({ planId })}' --json`, "\"RepairProgressV1\"");
  const report = JSON.parse(asked.out);
  return { ...report, path: asked.path, did: (step, state) => report.events.some((event) => event.step === step && event.state === state) };
};

export const steps = [
  {
    setup: "Connect has a model and the Team notes tool service. OpenCode is attached to Connect.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      return [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "opencode")];
    },
  },
  {
    setup: "The owner's OpenCode settings drift: a hand edit points the Connect tools entry in opencode.jsonc at another address.",
    run: async (ctx, state) => drift(ctx, state, { toolCheckFails: false }),
  },
  {
    user: "Types enclavis-connect link, opens the link, skips the setup guide and opens Harnesses.",
    see: "OpenCode shows Needs attention with a Repair button.",
    run: async (ctx, state) => {
      const link = await openWindow(ctx, state, { welcome: true });
      await state.browser.click("Harnesses");
      await state.browser.see("Needs attention", { name: "no-needs-attention" });
      return [link, await state.browser.shot("harness-needs-repair")];
    },
  },
  {
    user: "Clicks Repair, then Repair OpenCode in the dialog.",
    see: "Each step as it runs, and the file Connect changes with its added and removed lines.",
    run: async (ctx, state) => {
      await state.browser.click("Repair");
      await state.browser.see("Repair OpenCode", { name: "no-repair-dialog" });
      await state.browser.click("Repair OpenCode");
      await state.browser.see("Test a model reply", { name: "no-steps" });
      await state.browser.see(/Files Connect changes\s+~\/\.config\/opencode\/opencode\.jsonc/, { timeoutMs: 60_000, name: "no-changed-file" });
      await state.browser.see(/\d+ added/, { name: "no-line-counts" });
      return state.browser.shot("repair-working");
    },
  },
  {
    user: "Waits for the repair to end, then clicks Done.",
    see: "\"Repaired. 6 of 6 steps done\" and \"OpenCode is repaired.\" The Connect tools entry in the settings file points at Connect again.",
    run: async (ctx, state) => {
      await state.browser.see("Repaired. 6 of 6 steps done", { timeoutMs: 120_000, name: "not-repaired" });
      await state.browser.see("OpenCode is repaired.", { name: "no-repaired-note" });
      const shot = await state.browser.shot("repaired");
      await state.browser.click("Done");
      const file = ctx.save("settings-after-window-repair.txt", readFileSync(settings(ctx), "utf8"));
      if (!reachesConnect(ctx, state)) fail("The repair said done, but opencode.jsonc does not point the Connect tools entry at Connect.", shot, file);
      return [shot, file];
    },
  },
  {
    setup: "The settings drift again, and the model now answers the tool test without using the tool.",
    run: async (ctx, state) => drift(ctx, state, { toolCheckFails: true }),
  },
  {
    user: "Opens a new link, goes to Harnesses, clicks Repair, then Repair OpenCode.",
    see: "\"Stopped at step 5. Your settings are back as they were\", the step \"Put your settings back\", and \"Put back as it was\" on the file. The file is byte for byte as before.",
    run: async (ctx, state) => {
      const link = await openWindow(ctx, state);
      await state.browser.click("Harnesses");
      await state.browser.see("Needs attention", { name: "no-needs-attention-again" });
      await state.browser.click("Repair");
      await state.browser.see("Repair OpenCode", { name: "no-repair-dialog-again" });
      await state.browser.click("Repair OpenCode");
      await state.browser.see("Stopped at step 5. Your settings are back as they were", { timeoutMs: 120_000, name: "not-stopped" });
      await state.browser.see("The tool test did not pass.", { name: "no-failure-reason" });
      await state.browser.see("Put your settings back", { name: "no-restore-step" });
      await state.browser.see("Put back as it was", { name: "no-file-restored" });
      const shot = await state.browser.shot("repair-restored");
      return [link, shot, sameAsDrifted(ctx, state, "Connect said it put the file back, but opencode.jsonc changed.")];
    },
  },
  {
    setup: "The model uses the tool in the tool test again. The window is closed.",
    run: async (ctx, state) => { state.fixtures.model.skipToolCheck = false; state.browser.close(); return ctx.save("model-fixed.txt", "model calls the tool in the tool test: true\n"); },
  },
  {
    user: "From the terminal: prepares a repair of OpenCode and commits it with --confirm.",
    see: "The result says applied.",
    run: async (ctx, state) => {
      const repair = await ctx.change("cli-repair", "agents.attach", { kind: "repair", agentId: "opencode" }, { timeoutMs: 300_000 });
      if (repair.result.status !== "applied") fail(`The repair was not applied: ${repair.result.reason ?? repair.result.status}.`, repair.paths);
      state.planId = repair.result.planId;
      if (!reachesConnect(ctx, state)) fail("The repair said applied, but opencode.jsonc does not point the Connect tools entry at Connect.", repair.paths);
      return repair.paths;
    },
  },
  {
    user: "Asks for that repair's progress with agents.progress.",
    see: "Every step done, and the file opencode.jsonc with its added and removed line counts.",
    run: async (ctx, state) => {
      const report = await progress(ctx, state.planId);
      const file = report.events.flatMap((event) => event.files ?? []).find((each) => each.path.endsWith("opencode.jsonc"));
      for (const step of ["copy", "write", "start", "model", "tool"]) if (!report.did(step, "done")) fail(`The progress has no finished ${step} step.`, report.path);
      if (!report.ended || !file || file.added < 1) fail("The progress did not end with the changed file and its line counts.", report.path);
      return report.path;
    },
  },
  {
    user: "Asks for the same progress as a person reads it: agents.progress without --json.",
    see: "Plain lines, one per step, such as \"1. Keep a copy of your settings: done.\", the file with its added and removed lines, and \"Repaired. 6 of 6 steps done.\" No JSON.",
    run: async (ctx, state) => {
      const typed = await ctx.check("repair-progress-text", `enclavis-connect control agents.progress query '${JSON.stringify({ planId: state.planId })}'`, ["1. Keep a copy of your settings: done.", "5. Test that the harness can use Connect tools: done.", /opencode\.jsonc: \d+ added, \d+ removed/, "Repaired. 6 of 6 steps done."]);
      if (typed.out.includes("RepairProgressV1") || typed.out.trimStart().startsWith("{")) fail("The progress printed JSON without --json.", typed.path);
      return typed.path;
    },
  },
  {
    setup: "The settings drift again, and the model skips the tool in the tool test again.",
    run: async (ctx, state) => drift(ctx, state, { toolCheckFails: true }),
  },
  {
    user: "From the terminal: repairs OpenCode again, then asks for its progress, as JSON and as plain text.",
    see: "The result says rolled_back because the tool test failed. The progress shows the failed tool step and the restore, and the plain text ends \"Stopped at step 5. Your settings are back as they were.\" The file is byte for byte as before.",
    run: async (ctx, state) => {
      const repair = await ctx.change("cli-repair-fails", "agents.attach", { kind: "repair", agentId: "opencode" }, { timeoutMs: 300_000 });
      if (repair.result.status !== "rolled_back") fail(`The failing repair was not rolled back: ${repair.result.status}.`, repair.paths);
      const report = await progress(ctx, repair.result.planId);
      if (!report.did("tool", "failed") || !report.did("restore", "done")) fail("The progress does not show the failed tool test and the restore.", report.path);
      const typed = await ctx.check("repair-progress-text-fails", `enclavis-connect control agents.progress query '${JSON.stringify({ planId: repair.result.planId })}'`, ["5. Test that the harness can use Connect tools: failed.", "Put your settings back: done.", "Stopped at step 5. Your settings are back as they were."]);
      return [...repair.paths, report.path, typed.path, sameAsDrifted(ctx, state, "Connect said it rolled back, but opencode.jsonc changed.")];
    },
  },
];
