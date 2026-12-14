// Repair doctor: when a Repair's own steps fail, Connect asks the owner's model for one fix from a short list.
// The model reads a bundle with every key, email and home folder path taken out. The owner sees the proposal in the
// Repair window, presses Apply, and Connect repairs and tests again. The same failure becomes a problem report.
// A repair that passes asks no model. The model is the loopback stand in with a scripted doctor answer.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fail } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";
import { openWindow } from "../lib/browser.mjs";

export const title = "Repair doctor";
export const needs = ["opencode"];

const plantedKey = "sk-ual-planted-9f3a7c2e5b1d4a6f8e0c7b2d";
const plantedEmail = "owner.planted@example.com";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const settings = (ctx) => join(ctx.home, ".config/opencode/opencode.jsonc");
const toolsAt = (ctx) => JSON.parse(readFileSync(settings(ctx), "utf8")).mcp?.["enclavis-connect"]?.url;
const words = (content) => typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part?.text ?? "").join("") : "";
const toolCheck = / with (?:these exact JSON arguments|exactly th(?:is|ese) JSON(?: arguments)?|this exact JSON): \{/;
const isDoctor = (sent) => (sent.messages ?? []).some((message) => words(message.content).includes("# /connect-doctor"));
const doctorCalls = (state) => state.fixtures.model.calls.filter(isDoctor);

/** The stand in model: the doctor's answer is scripted, and a broken tool test is answered without the tool. */
const script = (state) => (sent) => {
  if (isDoctor(sent)) return state.doctorSays;
  const last = words((sent.messages ?? []).filter((message) => message.role === "user").at(-1)?.content);
  return state.breakTools && toolCheck.test(last) ? "I did not use the tool." : undefined;
};

/**
 * A hand edit points the Connect tools entry at an address Connect does not serve, with a planted key and email in it.
 * The settings diff the doctor reads shows that line, from a file in the scratch home folder.
 */
const drift = (ctx, state, name) => {
  const config = JSON.parse(readFileSync(settings(ctx), "utf8"));
  state.toolsUrl ??= config.mcp["enclavis-connect"].url;
  config.mcp["enclavis-connect"].url = `http://127.0.0.1:9/mcp/${plantedKey}/${plantedEmail}`;
  writeFileSync(settings(ctx), `${JSON.stringify(config, null, 2)}\n`);
  state.planted = `${readFileSync(settings(ctx), "utf8")}\nfile ${settings(ctx)}\n`;
  return ctx.save(`${name}.txt`, `${settings(ctx)}\ntool test broken: ${Boolean(state.breakTools)}\ndoctor answer: ${state.doctorSays ?? "none"}\n`);
};

/** The progress of one plan, asked again until the doctor has answered. */
const answered = async (ctx, planId, name) => {
  for (let i = 0; i < 60; i += 1) {
    const asked = await ctx.check(name, `enclavis-connect control agents.progress query '${JSON.stringify({ planId })}' --json`, "\"RepairProgressV1\"");
    const report = JSON.parse(asked.out);
    if (report.ended && report.doctor?.state !== "thinking") return { report, path: asked.path };
    await pause(1000);
  }
  fail("The doctor did not answer within a minute.");
};

/* A Connect pass starts with this prefix. The evidence names it in words only, so a grep of the evidence for it stays clean. */
const passPrefix = ["ecd", "_"].join("");
const grep = (ctx, text) => ({ "the planted key": text.includes(plantedKey), "the planted email": text.includes(plantedEmail), "the scratch home path": text.includes(ctx.home), "any home folder path": /\/(?:Users|home)\/[^/\s"]+\//.test(text), "a Connect pass": text.includes(passPrefix) });

/** Greps the bundle the doctor sent for what must never leave the Mac, and for the marks that show Connect took them out. */
const grepBundle = (ctx, state) => {
  const calls = doctorCalls(state);
  if (calls.length === 0) fail("No model call carried the connect-doctor skill.");
  const body = JSON.stringify(calls.at(-1));
  const bundle = words(calls.at(-1).messages.findLast((message) => message.role === "user")?.content);
  const path = ctx.save("doctor-request.json", JSON.stringify(calls.at(-1), null, 2));
  const found = grep(ctx, body);
  /* The positive control: the same grep finds the planted key, email and home path in what Connect read to build the bundle. */
  const control = grep(ctx, state.planted);
  /* The skill text names the marks too, so only the bundle itself counts: a mark there shows the planted value reached it. */
  const marks = [["[key]", "[hidden]"], ["[email]"], ["[path]"]].filter((either) => either.some((mark) => bundle.includes(mark))).map((either) => either.join(" or "));
  const saved = ctx.save("doctor-redaction.txt", `found in the whole doctor request: ${JSON.stringify(found, null, 2)}\nfound by the same grep in the drifted settings file and its path: ${JSON.stringify(control, null, 2)}\nredaction marks in the bundle: ${marks.join(" ")}\n\nthe bundle:\n${bundle}\n`);
  if (Object.values(found).some(Boolean)) fail("The doctor request still holds a planted value, a home folder path or a Connect pass.", path, saved);
  if (!control["the planted key"] || !control["the planted email"] || !control["the scratch home path"]) fail("The grep did not find the planted values in what Connect read, so it proves nothing.", saved);
  if (marks.length < 3) fail("The bundle lacks a mark for the key, the email or the path, so a planted value never reached it.", path, saved);
  for (const part of ["HARNESS: OpenCode", "CANARIES:", "tool: failed", "SETTINGS_DIFF:", "ERRORS:"]) if (!bundle.includes(part)) fail(`The doctor bundle has no "${part}".`, path);
  return [path, saved];
};

export const steps = [
  {
    setup: "Connect has a model and the Team notes tool service. OpenCode is attached to Connect. The stand in model answers the doctor as the script says.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      state.fixtures.model.reply = script(state);
      ctx.onStop(() => state.fixtures.stop());
      return [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "opencode")];
    },
  },
  {
    setup: "The owner's OpenCode settings drift. The model still passes the tool test.",
    run: async (ctx, state) => drift(ctx, state, "drift-repairable"),
  },
  {
    user: "From the terminal: repairs OpenCode, then asks for the repair's progress.",
    see: "The result says applied. The progress has no doctor, and no model call carries the doctor skill. This is the control: a repair that passes asks no model.",
    run: async (ctx, state) => {
      const repair = await ctx.change("repair-passes", "agents.attach", { kind: "repair", agentId: "opencode" }, { timeoutMs: 300_000 });
      if (repair.result.status !== "applied") fail(`The repair was not applied: ${repair.result.reason ?? repair.result.status}.`, repair.paths);
      await pause(3000);
      const { report, path } = await answered(ctx, repair.result.planId, "progress-passes");
      const calls = ctx.save("doctor-calls-after-pass.txt", `model calls: ${state.fixtures.model.calls.length}\nmodel calls with the doctor skill: ${doctorCalls(state).length}\n`);
      if (report.doctor !== undefined || doctorCalls(state).length > 0) fail("A repair that passed still asked the doctor.", path, calls);
      return [...repair.paths, path, calls];
    },
  },
  {
    setup: "The settings drift again, with a planted key and email in the Connect tools address. The model now fails the tool test. The doctor will propose a new pass.",
    run: async (ctx, state) => {
      state.breakTools = true;
      state.doctorSays = JSON.stringify({ fix: "new_pass", why: "Connect refused the pass that OpenCode sent — a new pass lets OpenCode reach Connect again. \u{1F527}" });
      return drift(ctx, state, "drift-broken");
    },
  },
  {
    user: "Types enclavis-connect link, opens the link, skips the setup guide, opens Harnesses, clicks Repair, then Repair OpenCode.",
    see: "\"Stopped at step 5.\", then \"Your model proposes a fix.\" with \"Give OpenCode a new pass, then test it again.\" and an Apply the fix button. The words have no dash and no emoji.",
    run: async (ctx, state) => {
      const link = await openWindow(ctx, state, { welcome: true });
      await state.browser.click("Harnesses");
      await state.browser.see("Needs attention", { name: "no-needs-attention" });
      await state.browser.click("Repair");
      await state.browser.see("Repair OpenCode", { name: "no-repair-dialog" });
      await state.browser.click("Repair OpenCode");
      await state.browser.see("Stopped at step 5.", { timeoutMs: 120_000, name: "not-stopped" });
      await state.browser.see("Your model proposes a fix.", { timeoutMs: 60_000, name: "no-proposal" });
      await state.browser.see("Give OpenCode a new pass, then test it again. Connect refused the pass that OpenCode sent, a new pass lets OpenCode reach Connect again.", { name: "no-plain-why" });
      await state.browser.see("Apply the fix", { name: "no-apply" });
      return [link, await state.browser.shot("doctor-proposes")];
    },
  },
  {
    user: "Reads what Connect sent to the model.",
    see: "The bundle holds the harness, the canaries, the settings diff and the errors, with a mark where each planted value was. A grep of the whole request finds no planted key, no email, no scratch home path and no Connect pass. The same grep finds all three in the drifted file and its path.",
    run: async (ctx, state) => grepBundle(ctx, state),
  },
  {
    setup: "The model passes the tool test again.",
    run: async (ctx, state) => { state.breakTools = false; return ctx.save("tools-fixed.txt", "tool test broken: false\n"); },
  },
  {
    user: "Clicks Apply the fix.",
    see: "Connect runs the repair with a new pass and tests again: \"Repaired. 6 of 6 steps done\". The Connect tools entry points at Connect again.",
    run: async (ctx, state) => {
      await state.browser.click("Apply the fix");
      await state.browser.see("Repaired. 6 of 6 steps done", { timeoutMs: 120_000, name: "not-repaired" });
      const shot = await state.browser.shot("doctor-fix-applied");
      const file = ctx.save("settings-after-fix.txt", `${toolsAt(ctx) === state.toolsUrl ? "the Connect tools entry points at Connect" : "the Connect tools entry does NOT point at Connect"}\n`);
      if (toolsAt(ctx) !== state.toolsUrl) fail("The fix said repaired, but opencode.jsonc does not point the Connect tools entry at Connect.", shot, file);
      await state.browser.click("Done");
      return [shot, file];
    },
  },
  {
    user: "Types enclavis-connect report list.",
    see: "A report for the failed repair from the doctor, held for the owner to send as the ask setting says, naming the proposed fix. Shown in full, it holds no planted key, no email, no home folder path and no Connect pass.",
    run: async (ctx) => {
      const listed = await ctx.check("reports", "enclavis-connect report list", "doctor:opencode");
      const report = JSON.parse(listed.out).reports.find((each) => each.component === "doctor:opencode");
      if (report?.errorClass !== "Doctor_new_pass" || report.status !== "held") fail("The doctor report does not name the proposed fix, or was not held for the owner.", listed.path);
      const shown = await ctx.check("report-shown", `enclavis-connect report show ${report.reportId}`, "OpenCode");
      if (Object.values(grep(ctx, shown.out)).some(Boolean)) fail("The problem report holds a planted value, a home folder path or a Connect pass.", shown.path);
      return [listed.path, shown.path];
    },
  },
  {
    setup: "The settings drift and the tool test breaks again. The doctor now answers with a fix that is not on the list.",
    run: async (ctx, state) => {
      state.breakTools = true;
      state.doctorSays = JSON.stringify({ fix: "delete_settings", why: "Delete the settings file." });
      return drift(ctx, state, "drift-unknown-fix");
    },
  },
  {
    user: "From the terminal: repairs OpenCode, then reads the progress as plain text.",
    see: "The repair is rolled back, and the progress ends \"Your model did not propose a fix that Connect can make.\" Connect makes no fix it does not know.",
    run: async (ctx) => {
      const repair = await ctx.change("repair-unknown-fix", "agents.attach", { kind: "repair", agentId: "opencode" }, { timeoutMs: 300_000 });
      if (repair.result.status !== "rolled_back") fail(`The failing repair was not rolled back: ${repair.result.status}.`, repair.paths);
      const { report, path } = await answered(ctx, repair.result.planId, "progress-unknown-fix");
      if (report.doctor?.state !== "no_fix") fail(`The doctor did not refuse the unknown fix: ${report.doctor?.state}.`, path);
      const typed = await ctx.check("progress-unknown-fix-text", `enclavis-connect control agents.progress query '${JSON.stringify({ planId: repair.result.planId })}'`, ["Stopped at step 5.", "Your model did not propose a fix that Connect can make."]);
      return [...repair.paths, path, typed.path];
    },
  },
];
