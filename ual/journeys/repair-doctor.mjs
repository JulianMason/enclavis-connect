// Repair doctor: when a Repair's own steps fail, Connect asks the owner's model for one fix from a short list.
// The model reads a bundle with every key, email and home folder path taken out. The owner sees the proposal in the
// Repair window, presses Apply, and Connect repairs and tests again. The same failure becomes a problem report.
// A repair that passes asks no model, nor does one whose cause Connect already knows. OpenCode moved to another folder
// is a cause Connect repairs by itself, with a new pass. The doctor's failure is made up: a tool test answered without
// the tool, so this tests the doctor's own path, not a cause from the world. Without a delegation the model is the
// loopback stand in, which also answers as the doctor from a script. With UAL_DELEGATION_FILE set, Connect's model is
// the owner's own, through a relay that keeps what it is sent. The relay takes the tools out of the tool test, and
// nothing scripts the doctor's answer.
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, request as forward } from "node:http";
import { dirname, join } from "node:path";
import { fail } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes, connectNotes } from "../lib/setup.mjs";
import { openWindow } from "../lib/browser.mjs";
import { connectPrivateSource } from "../lib/private-source.mjs";
import { delegatedModel, readDelegation } from "../lib/delegation.mjs";

export const title = "Repair doctor";
export const needs = ["opencode"];

const plantedKey = "sk-ual-planted-9f3a7c2e5b1d4a6f8e0c7b2d";
const plantedEmail = "owner.planted@example.com";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const live = Boolean(process.env.UAL_DELEGATION_FILE);
/* A delegated scratch HOME already has opencode.json, so Connect writes its lines there. */
const settings = (ctx) => join(ctx.home, ".config/opencode", existsSync(join(ctx.home, ".config/opencode/opencode.jsonc")) || !live ? "opencode.jsonc" : "opencode.json");
const toolsAt = (ctx) => JSON.parse(readFileSync(settings(ctx), "utf8")).mcp?.["enclavis-connect"]?.url;
const words = (content) => typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part?.text ?? "").join("") : "";
const toolCheck = / with (?:these exact JSON arguments|exactly th(?:is|ese) JSON(?: arguments)?|this exact JSON): \{/;
const isDoctor = (sent) => (sent.messages ?? []).some((message) => words(message.content).includes("# /connect-doctor"));
const doctorCalls = (state) => state.model.calls.filter(isDoctor);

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

/** Once Connect's write lands, the hand edit comes back a second later, while the tests run. `edited()` names its evidence. */
const editDuringTests = (ctx, state, name) => {
  let edited;
  const watch = setInterval(() => {
    try { if (edited === undefined && !toolsAt(ctx).includes(plantedKey)) { edited = "pending"; setTimeout(() => { edited = drift(ctx, state, name); }, 1000); } } catch { /* Connect is writing the file */ }
  }, 100);
  return { stop: () => clearInterval(watch), edited: () => edited === "pending" ? undefined : edited };
};

/**
 * The owner installs OpenCode again in another folder of their home and takes out the copy Connect found. Connect
 * hands a pass only to the program its record names, so a repair gives the new copy a new pass.
 */
const moveOpenCode = (ctx, name, from, to) => {
  const found = join(from, "opencode");
  const moved = join(ctx.home, to, "opencode");
  mkdirSync(dirname(moved), { recursive: true, mode: 0o700 });
  symlinkSync(readlinkSync(found), moved);
  unlinkSync(found);
  return ctx.save(`${name}.txt`, `OpenCode now runs from ~/${to}. The copy Connect found is gone.\n`);
};

/** Connect's log from here on: how often it refused the pass OpenCode asked for. */
const refusalsFrom = (ctx) => {
  const log = join(ctx.dir, "daemon.log");
  const from = statSync(log).size;
  return (name) => {
    const lines = readFileSync(log, "utf8").slice(from).split("\n").filter((line) => line.includes("\"credential_response_status\"") && line.includes("\"status\":404"));
    return { count: lines.length, path: ctx.save(`${name}.txt`, `the pass refused to OpenCode, from Connect's log: ${lines.length}\n${lines.join("\n")}\n`) };
  };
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

const repairPasses = [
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
      const calls = ctx.save("doctor-calls-after-pass.txt", `model calls: ${state.model.calls.length}\nmodel calls with the doctor skill: ${doctorCalls(state).length}\n`);
      if (report.doctor !== undefined || doctorCalls(state).length > 0) fail("A repair that passed still asked the doctor.", path, calls);
      return [...repair.paths, path, calls];
    },
  },
];

/** OpenCode moved: Connect repairs it with a new pass, asks no model, and refuses no pass on the way. */
const movedRepairs = [
  {
    setup: "The settings drift again. The owner installs OpenCode again in ~/.local/bin and takes out the copy Connect found first.",
    run: async (ctx, state) => [drift(ctx, state, "drift-moved"), moveOpenCode(ctx, "opencode-moved", ctx.bin, ".local/bin")],
  },
  {
    user: "Types enclavis-connect link, opens the link, skips the setup guide, opens Harnesses, clicks Repair, then Repair OpenCode.",
    see: "\"Repaired. 6 of 6 steps done\": Connect gives the moved OpenCode a new pass and tests it. No model call carries the doctor skill, and Connect's log refuses no pass from the press on.",
    run: async (ctx, state) => {
      const link = await openWindow(ctx, state, { welcome: true });
      await state.browser.click("Harnesses");
      await state.browser.see("Needs attention", { name: "no-needs-attention-moved" });
      await state.browser.click("Repair");
      await state.browser.see("Repair OpenCode", { name: "no-repair-dialog-moved" });
      const refused = refusalsFrom(ctx);
      const before = doctorCalls(state).length;
      await state.browser.click("Repair OpenCode");
      await state.browser.see(/Repaired\. 6 of 6 steps done|Stopped at step \d\./, { timeoutMs: 300_000, name: "moved-not-ended" });
      const shot = await state.browser.shot("moved-repaired");
      await pause(5000);
      const { count, path } = refused("moved-pass-refused");
      const asked = doctorCalls(state).length - before;
      const said = ctx.save("moved-repair.txt", `model calls with the doctor skill: ${asked}\nthe pass refused to OpenCode: ${count}\nthe Connect tools entry ${toolsAt(ctx) === state.toolsUrl ? "points" : "does NOT point"} at Connect\n`);
      await state.browser.see("Repaired. 6 of 6 steps done", { timeoutMs: 1000, name: "moved-not-repaired" });
      if (asked > 0 || count > 0) fail("Repairing the moved OpenCode asked the doctor or had its pass refused.", shot, path, said);
      if (toolsAt(ctx) !== state.toolsUrl) fail("The repair said repaired, but the settings do not point the Connect tools entry at Connect.", shot, said);
      await state.browser.click("Done");
      return [link, shot, path, said];
    },
  },
  {
    setup: "The owner installs OpenCode again, now in ~/.cargo/bin, and takes out the copy in ~/.local/bin. The settings stay as Connect wrote them.",
    run: async (ctx) => moveOpenCode(ctx, "opencode-moved-again", join(ctx.home, ".local/bin"), ".cargo/bin"),
  },
  {
    user: "From the terminal: repairs OpenCode.",
    see: "The result says applied, though Connect's lines in the settings already match: OpenCode runs from another folder, so it needs a new pass. No model call carries the doctor skill, and Connect's log refuses no pass.",
    run: async (ctx, state) => {
      const refused = refusalsFrom(ctx);
      const before = doctorCalls(state).length;
      const repair = await ctx.change("repair-moved-again", "agents.attach", { kind: "repair", agentId: "opencode" }, { timeoutMs: 300_000 });
      await pause(5000);
      const { count, path } = refused("moved-again-pass-refused");
      const asked = doctorCalls(state).length - before;
      if (repair.result.status !== "applied") fail(`The repair of OpenCode moved again was not applied: ${repair.result.reason ?? repair.result.status}.`, repair.paths);
      if (asked > 0 || count > 0) fail("Repairing OpenCode moved again asked the doctor or had its pass refused.", ...repair.paths, path);
      return [...repair.paths, path];
    },
  },
];

/** The doctor report, held for the owner, naming what the doctor answered, with nothing private in it. */
const reportStep = (fix) => ({
  user: "Types enclavis-connect report list.",
  see: "A report for the failed repair from the doctor, held for the owner to send as the ask setting says, naming the doctor's answer. Shown in full, it holds no planted key, no email, no home folder path and no Connect pass.",
  run: async (ctx, state) => {
    const listed = await ctx.check("reports", "enclavis-connect report list", "doctor:opencode");
    const report = JSON.parse(listed.out).reports.find((each) => each.component === "doctor:opencode");
    if (report?.errorClass !== `Doctor_${fix(state)}` || report.status !== "held") fail("The doctor report does not name the doctor's answer, or was not held for the owner.", listed.path);
    const shown = await ctx.check("report-shown", `enclavis-connect report show ${report.reportId}`, "OpenCode");
    if (Object.values(grep(ctx, shown.out)).some(Boolean)) fail("The problem report holds a planted value, a home folder path or a Connect pass.", shown.path);
    return [listed.path, shown.path];
  },
});

const scripted = [
  {
    setup: "Connect has a model and the Team notes tool service. OpenCode is attached to Connect. The stand in model answers the doctor as the script says.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      state.model = state.fixtures.model;
      state.fixtures.model.reply = script(state);
      ctx.onStop(() => state.fixtures.stop());
      return [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "opencode")];
    },
  },
  ...repairPasses,
  ...movedRepairs,
  {
    setup: "The settings drift again, with a planted key and email in the Connect tools address. The stand in model now answers the tool test without the tool: a made up failure, to test the doctor's own path. The doctor will propose a repair.",
    run: async (ctx, state) => {
      state.breakTools = true;
      state.doctorSays = JSON.stringify({ fix: "repair", why: "OpenCode did not use the Connect tool in the test — testing again can pass once the model uses it. \u{1F527}" });
      return drift(ctx, state, "drift-broken");
    },
  },
  {
    user: "In the Connect window: opens Harnesses, clicks Repair, then Repair OpenCode.",
    see: "\"Stopped at step 5.\", then \"Your model proposes a fix.\" with \"Repair OpenCode again.\" and an Apply the fix button. The words have no dash and no emoji.",
    run: async (ctx, state) => {
      await state.browser.click("Harnesses");
      await state.browser.see("Needs attention", { name: "no-needs-attention" });
      await state.browser.click("Repair");
      await state.browser.see("Repair OpenCode", { name: "no-repair-dialog" });
      const before = doctorCalls(state).length;
      await state.browser.click("Repair OpenCode");
      await state.browser.see("Stopped at step 5.", { timeoutMs: 120_000, name: "not-stopped" });
      await state.browser.see("Your model proposes a fix.", { timeoutMs: 60_000, name: "no-proposal" });
      await state.browser.see("Repair OpenCode again. OpenCode did not use the Connect tool in the test, testing again can pass once the model uses it.", { name: "no-plain-why" });
      await state.browser.see("Apply the fix", { name: "no-apply" });
      const shot = await state.browser.shot("doctor-proposes");
      if (doctorCalls(state).length === before) fail("No model call carried the connect-doctor skill for this failure.", shot);
      return shot;
    },
  },
  {
    user: "Reads what Connect sent to the model.",
    see: "The bundle holds the harness, the canaries, the settings diff and the errors, with a mark where each planted value was. A grep of the whole request finds no planted key, no email, no scratch home path and no Connect pass. The same grep finds all three in the drifted file and its path.",
    run: async (ctx, state) => grepBundle(ctx, state),
  },
  {
    setup: "The stand in model uses the tool in the tool test again: the made up cause is gone.",
    run: async (ctx, state) => { state.breakTools = false; return ctx.save("tools-fixed.txt", "tool test broken: false\n"); },
  },
  {
    user: "Clicks Apply the fix.",
    see: "Connect runs the repair again and tests again: \"Repaired. 6 of 6 steps done\". The Connect tools entry points at Connect again.",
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
  reportStep(() => "repair"),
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
  {
    setup: "The model passes the tool test again. The settings still hold the hand edit.",
    run: async (ctx, state) => { state.breakTools = false; return ctx.save("tools-fixed-again.txt", "tool test broken: false\n"); },
  },
  {
    user: "From the terminal: repairs OpenCode. A second after Connect writes the settings, while the tests run, the owner saves the hand edit again. Then reads the progress as plain text.",
    see: "The repair is rolled back. The failed step says \"Your OpenCode settings changed while Connect tested them. Run Repair again.\", not that a model or tool failed.",
    run: async (ctx, state) => {
      const hand = editDuringTests(ctx, state, "drift-during-tests");
      let repair;
      try { repair = await ctx.change("repair-edited", "agents.attach", { kind: "repair", agentId: "opencode" }, { timeoutMs: 300_000 }); } finally { hand.stop(); }
      const edited = hand.edited();
      if (edited === undefined) fail("The hand edit never landed during the tests.", repair.paths);
      if (repair.result.status !== "rolled_back") fail(`The repair with an edit during its tests was not rolled back: ${repair.result.status}.`, repair.paths, edited);
      const { path } = await answered(ctx, repair.result.planId, "progress-edited");
      const typed = await ctx.check("progress-edited-text", `enclavis-connect control agents.progress query '${JSON.stringify({ planId: repair.result.planId })}'`, "Your OpenCode settings changed while Connect tested them. Run Repair again.");
      return [...repair.paths, edited, path, typed.path];
    },
  },
  {
    user: "In the Connect window: opens Harnesses, clicks Repair, then Repair OpenCode. A second after Connect writes the settings, while the tests run, the owner saves the hand edit again.",
    see: "\"Stopped at step N.\" with \"Your OpenCode settings changed while Connect tested them. Run Repair again.\", and no hint to check Models or Connections. No model call carries the doctor skill, and the problem report still records the failure with its known cause.",
    run: async (ctx, state) => {
      const before = doctorCalls(state).length;
      await state.browser.click("Harnesses");
      await state.browser.see("Needs attention", { name: "no-needs-attention-edited" });
      await state.browser.click("Repair");
      await state.browser.see("Repair OpenCode", { name: "no-repair-dialog-edited" });
      const hand = editDuringTests(ctx, state, "drift-during-window-tests");
      try {
        await state.browser.click("Repair OpenCode");
        await state.browser.see(/Stopped at step \d\.|Repaired\./, { timeoutMs: 300_000, name: "not-stopped-edited" });
      } finally { hand.stop(); }
      const edited = hand.edited();
      if (edited === undefined) fail("The hand edit never landed during the tests.");
      const shown = await state.browser.see("Your OpenCode settings changed while Connect tested them. Run Repair again.", { name: "no-cause-in-window" });
      const shot = await state.browser.shot("repair-edited-window");
      const hints = ["Check that the model answers in Models", "Check that your tools answer in Connections"].filter((hint) => shown.includes(hint));
      /* The doctor's work is over once it asked the model, or once the report names the known cause. */
      let known = false;
      for (const until = Date.now() + 60_000; !known && doctorCalls(state).length === before && Date.now() < until; await pause(1000)) {
        const listed = await ctx.type("enclavis-connect report list");
        try { known = JSON.parse(listed.out).reports.some((each) => each.component === "doctor:opencode" && each.errorClass === "Doctor_settings_changed"); } catch { known = false; }
      }
      const asked = doctorCalls(state).length - before;
      const said = ctx.save("repair-edited-window.txt", `generic hints shown: ${hints.length ? hints.join("; ") : "none"}\nmodel calls with the doctor skill during this repair: ${asked}\nreport names the known cause: ${known}\n\nthe window:\n${shown}\n`);
      if (hints.length > 0 || asked > 0) fail(`The window ${hints.length ? "added a generic hint" : "showed no generic hint"} and Connect ${asked > 0 ? "asked" : "did not ask"} the doctor.`, shot, said);
      const listed = await ctx.check("reports-edited", "enclavis-connect report list", "Doctor_settings_changed");
      return [edited, shot, said, listed.path];
    },
  },
];

/**
 * Passes each call on to the installed Connect's model address as it came, the credential Connect holds included,
 * and keeps the body sent and the answer for the journey to read. It never keeps a header. A call `untooled` picks
 * goes on without its tools, so the model cannot use one.
 */
const relay = (target, untooled) => new Promise((resolve) => {
  const calls = []; const answers = new Map();
  const server = createServer((incoming, outgoing) => {
    const chunks = [];
    incoming.on("data", (chunk) => chunks.push(chunk));
    incoming.on("end", () => {
      let raw = Buffer.concat(chunks);
      let sent;
      try { sent = JSON.parse(raw.toString("utf8")); calls.push(sent); answers.set(sent, ""); } catch { sent = undefined; }
      if (sent !== undefined && untooled(sent)) { delete sent.tools; delete sent.tool_choice; raw = Buffer.from(JSON.stringify(sent)); }
      const headers = { "content-length": raw.length };
      for (const name of ["authorization", "content-type", "accept"]) if (incoming.headers[name]) headers[name] = incoming.headers[name];
      const onward = forward(`${target}${incoming.url.replace(/^\/v1/, "")}`, { method: incoming.method, headers }, (answer) => {
        outgoing.writeHead(answer.statusCode, { "content-type": answer.headers["content-type"] ?? "application/json" });
        answer.on("data", (chunk) => { if (sent) answers.set(sent, answers.get(sent) + chunk); outgoing.write(chunk); });
        answer.on("end", () => outgoing.end());
      });
      onward.on("error", () => { outgoing.writeHead(502); outgoing.end(); });
      onward.end(raw);
    });
  });
  server.listen(0, "127.0.0.1", () => resolve({ calls, answers, origin: `http://127.0.0.1:${server.address().port}`, stop: () => new Promise((done) => server.close(done)) }));
});

/* The doctor's work ends when the window stops saying it is asking the model. Its answer is free text, so no fixed words. */
const doctorEnded = /^(?![\s\S]*Connect is asking your model)[\s\S]*Stopped at step \d\./;

const delegated = [
  {
    setup: "Connect's model is the owner's own, through a delegation from the installed Connect. Connect has the Team notes tool service. OpenCode is attached, and passes the model and tool tests on that model.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      state.model = await relay(process.env.UAL_DELEGATION_URL, (sent) => state.breakTools === true && !isDoctor(sent) && toolCheck.test(words((sent.messages ?? []).filter((message) => message.role === "user").at(-1)?.content)));
      ctx.onStop(() => Promise.all([state.fixtures.stop(), state.model.stop()]));
      const added = await connectPrivateSource(ctx, "add-model", {
        kind: "add_model", provider: "openai-compatible", endpoint: `${state.model.origin}/v1`, label: "Owner model", modelKey: delegatedModel,
        credential: { kind: "api_key", value: readDelegation(process.env.UAL_DELEGATION_FILE) },
      });
      const notes = await connectNotes(ctx, state.fixtures);
      const attached = await ctx.change("attach-opencode", "agents.attach", { kind: "attach", agentId: "opencode" }, { timeoutMs: 300_000 });
      const { status, verification } = attached.result;
      if (status !== "applied" || verification?.modelCanary !== "pass" || verification?.mcpToolCanary !== "pass") fail(`OpenCode did not pass the model and tool tests on ${delegatedModel}.`, attached.paths);
      if (state.model.calls.length === 0) fail("No call reached the owner's model through the relay.", attached.paths);
      return [added.path, ...notes, ...attached.paths];
    },
  },
  ...repairPasses,
  ...movedRepairs,
  {
    setup: "The settings drift again, with a planted key and email in the Connect tools address. The relay now sends the tool test to the owner's model without its tools: a made up failure, to test the doctor's own path. Nothing scripts the doctor's answer.",
    run: async (ctx, state) => { state.breakTools = true; return drift(ctx, state, "drift-before-repair"); },
  },
  {
    user: "In the Connect window: opens Harnesses, clicks Repair, then Repair OpenCode.",
    see: "\"Stopped at step 5.\", as the owner's model had no tool to use. Then the doctor's answer from the owner's model: a fix from the list, or no fix.",
    run: async (ctx, state) => {
      await state.browser.click("Harnesses");
      await state.browser.see("Needs attention", { name: "no-needs-attention" });
      await state.browser.click("Repair");
      await state.browser.see("Repair OpenCode", { name: "no-repair-dialog" });
      const before = state.model.calls.length;
      await state.browser.click("Repair OpenCode");
      state.stopped = /Stopped at step \d\./.exec(await state.browser.see(/Stopped at step \d\.|Repaired\./, { timeoutMs: 300_000, name: "not-stopped" }))?.[0];
      if (state.stopped !== "Stopped at step 5.") fail(`The repair did not stop at the tool test: ${state.stopped ?? "it passed"}.`);
      const answered = () => state.model.calls.slice(before).filter(isDoctor).some((sent) => { try { return Boolean(JSON.parse(state.model.answers.get(sent))); } catch { return false; } });
      for (const until = Date.now() + 180_000; !answered() && Date.now() < until;) await pause(500);
      const shown = await state.browser.see(doctorEnded, { timeoutMs: 30_000, name: "no-doctor-answer" });
      const shot = await state.browser.shot("doctor-answers");
      const asked = doctorCalls(state).at(-1);
      let said = "";
      try { said = JSON.parse(state.model.answers.get(asked) ?? "").choices?.[0]?.message?.content ?? ""; } catch { said = state.model.answers.get(asked) ?? ""; }
      state.fix = shown.includes("Your model proposes a fix.") ? (shown.includes("Give OpenCode a new pass") ? "new_pass" : "repair") : "no_fix";
      const lines = shown.split("\n").map((each) => each.trim()).filter(Boolean);
      const line = lines[lines.findIndex((each) => /^Stopped at step \d\./.test(each)) - 1] ?? "";
      const answer = ctx.save("doctor-answer.txt", `model: ${delegatedModel}\nmodel calls during the repair: ${state.model.calls.length - before}\nthe repair: ${state.stopped}\nfix chosen: ${state.fix}\nthe model said: ${said}\nthe window says: ${line}\n`);
      if (Object.values(grep(ctx, said)).some(Boolean)) fail("The model's answer holds a planted value, a home folder path or a Connect pass.", answer);
      if (/did not answer|could not ask|has no model/.test(line)) fail("The owner's model gave the doctor no answer.", shot, answer);
      if (said === "") fail("The relay saw no answer to the doctor request.", answer);
      return [shot, answer];
    },
  },
  {
    user: "Reads what Connect sent to the model.",
    see: "The bundle holds the harness, the canaries with the failed step, the settings diff and the errors, with a mark where each planted value was. A grep of the whole request finds no planted key, no email, no home path and no Connect pass. The same grep finds all three in the drifted file and its path.",
    run: async (ctx, state) => grepBundle(ctx, state),
  },
  {
    setup: "The relay sends the tool test with its tools again: the made up cause is gone.",
    run: async (ctx, state) => { state.breakTools = false; return ctx.save("tools-fixed.txt", "tool test sent without tools: false\n"); },
  },
  {
    user: "Clicks Apply the fix, if the owner's model proposed one.",
    see: "With a fix: Connect repairs and tests again on the owner's model: \"Repaired. 6 of 6 steps done\", and the Connect tools entry points at Connect again. With no fix there is nothing to apply, and the evidence says so.",
    run: async (ctx, state) => {
      if (state.fix === "no_fix") return ctx.save("fix-applied.txt", "The owner's model proposed no fix, so there was nothing to apply.\n");
      const before = state.model.calls.length;
      await state.browser.click("Apply the fix");
      await state.browser.see(/Repaired\. 6 of 6 steps done|Stopped at step/, { timeoutMs: 300_000, name: "fix-not-done" });
      const shot = await state.browser.shot("doctor-fix-applied");
      const file = ctx.save("fix-applied.txt", `fix applied: ${state.fix}\nmodel calls during the fix: ${state.model.calls.length - before}\n${toolsAt(ctx) === state.toolsUrl ? "the Connect tools entry points at Connect" : "the Connect tools entry does NOT point at Connect"}\n`);
      await state.browser.see("Repaired. 6 of 6 steps done", { timeoutMs: 1000, name: "not-repaired" });
      if (toolsAt(ctx) !== state.toolsUrl) fail("The fix said repaired, but the settings do not point the Connect tools entry at Connect.", shot, file);
      if (state.model.calls.length === before) fail("The fix's tests never reached the owner's model.", shot, file);
      await state.browser.click("Done");
      return [shot, file];
    },
  },
  reportStep((state) => state.fix),
  {
    user: "Looks through the run folder's evidence and Connect's log for the delegation.",
    see: "The delegation shows nowhere. The same search finds the model's name in the doctor request, so it reads those files.",
    run: async (ctx) => {
      const secret = readDelegation(process.env.UAL_DELEGATION_FILE);
      const texts = [...readdirSync(ctx.evidence).map((name) => join(ctx.evidence, name)), join(ctx.dir, "daemon.log")]
        .map((path) => { try { return [path, readFileSync(path, "utf8")]; } catch { return [path, ""]; } });
      const leaks = texts.filter(([, text]) => text.includes(secret) || text.includes(passPrefix)).map(([path]) => path);
      const found = texts.filter(([, text]) => text.includes(delegatedModel)).length;
      const report = ctx.save("credential-search.txt", `searched ${texts.length} files\nfiles holding the delegation or a Connect pass: ${leaks.length}\n${leaks.join("\n")}\nfiles holding "${delegatedModel}": ${found}\n`);
      if (leaks.length > 0) fail("The delegation or a Connect pass shows in the run folder.", report, leaks);
      if (found === 0) fail("The search did not find the model's name, so it did not read the files.", report);
      return report;
    },
  },
];

export const steps = live ? delegated : scripted;
