// Droid's own question on the phone: while the phone remote is on, the question Droid asks the person
// shows on the phone as a form. The answer typed there reaches Droid, and Droid says it. The control:
// with the phone remote off, the next question shows on the Mac's Home only, and the phone has no form.
// Droid runs with no --auto flag on the loopback stand in model in ual/lib/fixtures.mjs.
import { join } from "node:path";
import { openBrowser, openWindow } from "../lib/browser.mjs";
import { harnessToolSteps, npmInstall } from "../lib/harness-tool-journey.mjs";
import { both, pause, phoneSteps, tap } from "../lib/phone.mjs";
import { fail } from "../lib/scratch.mjs";

export const title = "Droid's question on the phone";
export const needs = ["opencode"];

const version = process.env.UAL_DROID_VERSION ?? "1.33.0";
const line = "enclavis-connect run droid 'Ask me which plan, `Free` or `Team`'";
const asked = "Which plan should new users start on?";
const typed = "Team, with a two week trial";

const status = async (ctx) => JSON.parse((await ctx.type("enclavis-connect status")).out || "{}");
const ended = (ctx, name, done) => ctx.save(`${name}.txt`, `$ ${line}\nexit ${done.code}\n--- stdout\n${done.out}\n--- stderr\n${done.err}`);
/** Types the ask and waits until Droid's question waits in Connect. */
const questionWaits = async (ctx, name) => {
  const asking = ctx.type(line, { timeoutMs: 300_000 });
  let question;
  for (let tries = 0; tries < 120 && question === undefined; tries += 1) {
    question = ((await status(ctx)).questions ?? []).find((each) => each.harness === "Droid");
    if (question === undefined && await Promise.race([asking, pause(2_000)])) break;
  }
  if (question === undefined) fail("Droid's question did not wait in Connect.", ended(ctx, `${name}-none`, await asking));
  const path = ctx.save(`${name}-waiting.json`, `${JSON.stringify(question, null, 2)}\n`);
  const options = question.questions[0]?.options.map((each) => each.label).join(", ");
  if (options !== "Free, Team") fail(`The question offers ${options}, not Free and Team.`, path);
  return { asking, question, path };
};
/** The forms the phone gets over its own link, or what it got in place of them. */
const phoneForms = (browser) => browser.evaluate(`Promise.race([
  fetch("/api/form").then((answer) => answer.json()).then((body) => body.data ?? body),
  new Promise((done) => setTimeout(() => done("no answer in 20 seconds"), 20000)),
]).catch((error) => "failed: " + error.message)`);
/** A finger on the smallest visible element that shows these words. */
const tapWords = async (browser, words, scope = "body") => {
  const box = await browser.evaluate(`(() => {
    const found = [...document.querySelectorAll(${JSON.stringify(`${scope} *`)})].filter((node) => node.getBoundingClientRect().height > 0 && node.innerText?.trim().includes(${JSON.stringify(words)}));
    const node = found.find((each) => ![...each.children].some((child) => found.includes(child)));
    if (!node) return null; node.scrollIntoView({ block: "center" });
    const box = node.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  })()`);
  if (!box) fail(`Nothing on the phone shows ${words}.`, await browser.shot("nothing-to-tap"));
  for (const [type, touchPoints] of [["touchStart", [box]], ["touchEnd", []]]) await browser.send("Input.dispatchTouchEvent", { type, touchPoints });
  await pause(300);
};
/** How long the Mac takes to answer the phone's calls, each on its own: a stall shows which part of Connect holds it. */
const timings = (browser) => browser.evaluate(`Promise.all(["/api/info", "/api/project", "/api/session", "/api/form", "/api/provider"].map((path) => { const started = Date.now(); return Promise.race([fetch(path).then((answer) => path + " " + answer.status + " in " + (Date.now() - started) + " ms"), new Promise((done) => setTimeout(() => done(path + " no answer in 15 s"), 15000))]).catch((error) => path + " failed: " + error.message); }))`);
/** The question dock as the phone shows it: its words, its options, and its buttons. */
const dockNow = (browser) => browser.evaluate(`(() => {
  const dock = document.querySelector("[data-component=session-question-dock]");
  if (!dock) return null;
  return { text: dock.innerText, options: [...dock.querySelectorAll("[data-slot=option-label]")].map((each) => each.innerText.trim()), field: !!dock.querySelector("[data-slot=question-custom-input]"), buttons: [...dock.querySelectorAll("button")].filter((each) => each.getBoundingClientRect().width > 0).map((each) => each.innerText.trim()).filter(Boolean) };
})()`);

export const steps = [
  ...harnessToolSteps({ name: "Droid", agentId: "droid", version, how: "with npm, under their own Node in their home", install: (ctx) => npmInstall(ctx, "droid", `droid@${version}`, version), ask: () => "" }).slice(0, 2),
  ...phoneSteps,
  {
    user: "Types the six digits on the Mac: enclavis-connect devices phone confirm <code>.",
    see: "Connect says the phone is paired, and the phone opens its list.",
    run: async (ctx, state) => {
      const confirmed = await ctx.check("phone-confirm", `enclavis-connect devices phone confirm ${state.code} --confirm`, "The phone is paired");
      await state.browser.see("All projects", { timeoutMs: 60_000, name: "no-list" });
      return [confirmed.path, ...await both(state.browser, "list")];
    },
  },
  {
    user: `With the phone remote on, types on the Mac: ${line}`,
    see: "Droid's question waits in Connect with Free and Team. The phone's list shows Droid's question, and the phone gets it as a form.",
    run: async (ctx, state) => {
      const { browser } = state;
      // The phone's own warning when its requests queue names each slow request.
      await browser.evaluate(`(() => { const warn = console.warn; console.warn = (...args) => warn(...args.map((each) => each?.inflight ? JSON.stringify([...each.inflight, ...each.queued].map((item) => item.method + " " + new URL(item.url).pathname + " " + item.ms)) : each)); })()`);
      state.on = await questionWaits(ctx, "remote-on");
      let forms;
      for (let tries = 0; tries < 60; tries += 1) {
        forms = await phoneForms(browser);
        if (Array.isArray(forms) && forms.some((each) => each.sessionID?.startsWith("ses_waitq"))) break;
        await pause(500);
      }
      const formPath = ctx.save("phone-forms-on.json", `${JSON.stringify(forms, null, 2)}\n`);
      const form = Array.isArray(forms) ? forms.find((each) => each.sessionID?.startsWith("ses_waitq")) : undefined;
      if (form === undefined) fail("The phone did not get Droid's question as a form.", formPath, ctx.save("phone-console.txt", state.console.join("\n")));
      if (form.metadata?.kind !== "question" || form.fields?.[0]?.description !== asked || form.fields[0].options?.map((each) => each.label).join(", ") !== "Free, Team") fail("The phone's form is not Droid's question with Free and Team.", formPath);
      state.form = form;
      for (let tries = 0; tries < 100 && !(await browser.text()).includes("Droid asks"); tries += 1) await pause(300);
      const shown = await browser.text();
      const page = ctx.save("phone-list-on.txt", shown);
      if (!shown.includes("Droid asks")) fail("The phone's list does not show Droid's question.", page, await browser.shot("no-question-row"));
      return [state.on.path, formPath, page, ...await both(browser, "list-question")];
    },
  },
  {
    user: `Taps Droid's question on the phone, types "${typed}" as the answer and taps Send.`,
    see: `The phone shows the question with Free, Team and a field for an answer of their own, in light and dark. Droid gets the typed answer and says it. The question no longer waits on the Mac or the phone.`,
    run: async (ctx, state) => {
      const { browser } = state;
      await tapWords(browser, "Droid asks");
      await browser.see(asked, { timeoutMs: 30_000, name: "no-question-dock" });
      let dock = await dockNow(browser);
      for (let tries = 0; tries < 30 && dock === null; tries += 1) { await pause(300); dock = await dockNow(browser); }
      const dockPath = ctx.save("phone-dock.json", `${JSON.stringify(dock, null, 2)}\n`);
      if (dock === null) fail("The phone shows no question form.", dockPath, await browser.shot("no-dock"));
      if (dock.options.join(", ") !== "Free, Team" || !dock.field) fail("The phone's form does not offer Free, Team and a field of their own.", dockPath);
      const shots = await both(browser, "question-form");
      const fieldAt = "[data-component=session-question-dock] [data-slot=question-custom-input]";
      for (let tries = 0; tries < 5 && !(await browser.evaluate(`document.activeElement === document.querySelector(${JSON.stringify(fieldAt)})`)); tries += 1) await tap(browser, fieldAt);
      await browser.send("Input.insertText", { text: typed });
      const filled = await browser.evaluate(`document.querySelector(${JSON.stringify(fieldAt)}).value`);
      if (filled !== typed) fail(`The answer field holds other words than were typed: ${filled}`, await browser.shot("field-mixed"));
      const typedShots = await both(browser, "question-typed");
      // The form shows Send in its answer field, or Submit under the options, as the phone's setting has it.
      const ready = await dockNow(browser);
      const submit = ["Send", "Submit"].find((words) => ready.buttons.some((each) => each.split("\n").includes(words)));
      if (submit === undefined) fail("The phone's form has no Send or Submit.", ctx.save("phone-dock-typed.json", JSON.stringify(ready, null, 2)));
      await tapWords(browser, submit, "[data-component=session-question-dock]");
      const done = await Promise.race([state.on.asking, pause(60_000)]);
      if (!done) {
        const left = ctx.save("phone-after-send.json", `${JSON.stringify({ timed: await timings(browser), dock: await dockNow(browser), forms: await phoneForms(browser), console: state.console }, null, 2)}\n`);
        fail("Droid got no answer within a minute of Send on the phone.", left, await browser.shot("after-send"));
      }
      const said = ended(ctx, "remote-on-droid", done);
      if (done.code !== 0) fail(`Droid ended with exit ${done.code}.`, said);
      if (!done.out.includes(`You answered:`) || !done.out.includes(typed)) fail("Droid did not get the answer typed on the phone.", said);
      if (((await status(ctx)).questions ?? []).length > 0) fail("The question still waits on the Mac after the answer.", said);
      let after;
      for (let tries = 0; tries < 12; tries += 1) {
        after = await phoneForms(browser);
        if (Array.isArray(after) && !after.some((each) => each.id === state.form.id)) break;
        await pause(2_000);
      }
      const afterPath = ctx.save("phone-forms-after.json", `${JSON.stringify(after, null, 2)}\n`);
      if (!Array.isArray(after)) fail("The phone could not list its forms after the answer.", afterPath, ctx.save("phone-after-answer.json", `${JSON.stringify({ timed: await timings(browser), console: state.console }, null, 2)}\n`), await browser.shot("after-answer"));
      if (after.some((each) => each.id === state.form.id)) fail("The phone still has the answered question.", afterPath);
      return [dockPath, ...shots, ...typedShots, said, afterPath];
    },
  },
  {
    user: `Control: turns the phone remote off on the Mac, then types again: ${line}`,
    see: "Droid's question waits on the Mac's Home, where the Connect window shows it. The phone gets no form. Answered with Team on the Mac, Droid says Team.",
    run: async (ctx, state) => {
      const off = await ctx.check("phone-off", "enclavis-connect devices phone off --confirm", '"phone": false');
      const control = await questionWaits(ctx, "remote-off");
      await pause(3_000);
      const forms = await phoneForms(state.browser);
      const formPath = ctx.save("phone-forms-off.json", `${JSON.stringify(forms, null, 2)}\n`);
      if (Array.isArray(forms) && forms.some((each) => each.sessionID === `ses_waitq${control.question.id}`)) fail("With the phone remote off the phone still got Droid's question.", formPath);
      const phoneShots = await both(state.browser, "phone-off");
      const mac = {};
      mac.browser = await openBrowser(ctx, { profile: join(ctx.dir, "mac-profile"), log: join(ctx.dir, "mac-browser.log") });
      const link = await openWindow(ctx, mac);
      await mac.browser.see("Droid asks you a question", { name: "no-question-on-home" });
      const home = await mac.browser.shot("mac-home-question");
      await mac.browser.click("Answer");
      await mac.browser.see(asked, { name: "no-question-sheet" });
      await mac.browser.click("Team");
      await pause(300);
      await mac.browser.click("Send answer");
      const done = await control.asking;
      const said = ended(ctx, "remote-off-droid", done);
      if (done.code !== 0) fail(`Droid ended with exit ${done.code}.`, said);
      if (!/You answered:.*\bTeam\b/.test(done.out) || done.out.includes(typed)) fail("Droid did not get Team from the Mac.", said);
      return [off.path, control.path, formPath, ...phoneShots, link, home, said];
    },
  },
];
