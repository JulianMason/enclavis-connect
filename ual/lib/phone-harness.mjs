// One harness driven from the phone: the owner finds the harness's past session in the phone's list
// under its logo, opens it, sends a message and sees the answer, then stops a long answer. Codex,
// Pi and Claude Code journeys share these steps; each brings its own past session and stand in.
import { both, pause, phoneSteps, rows, signs, stopShown, write } from "./phone.mjs";
import { fail } from "./scratch.mjs";

const story = "Write a 600 word story about a keeper, slowly.";
const tapRow = async (browser, row) => { for (const [type, touchPoints] of [["touchStart", [row]], ["touchEnd", []]]) await browser.send("Input.dispatchTouchEvent", { type, touchPoints }); };
/** The composer's model and its OpenCode agent and model pickers, as the thread shows them. */
const composerNow = (browser) => browser.evaluate(`(() => {
  const composer = [...document.querySelectorAll("[data-component=composer]")].find((each) => each.getBoundingClientRect().height > 0 && each.querySelector("[data-component=composer-editor]")) ?? document.body;
  return { model: composer.querySelector("[data-slot=enclavis-harness-model]")?.innerText.trim() ?? null, text: composer.innerText, pickers: [...composer.querySelectorAll("button")].map((each) => each.innerText.trim()).filter((words) => /Build|Plan|Flint|Free/.test(words)) };
})()`);
/** The thread's words after the last time the owner's message shows. */
const after = async (browser, said) => { const text = await browser.text(); const at = text.lastIndexOf(said); return at < 0 ? "" : text.slice(at + said.length); };

/**
 * The steps for one harness. `setup` makes its past session and returns evidence; `past` is that
 * session's first question; `send` is the message the owner sends and `answer` what shows after it.
 * With `allow`, the harness asks first and the owner taps Allow once and gives the passkey. `model` is
 * the model the harness reports for the session, which the composer shows in place of OpenCode's pickers.
 */
export const phoneHarnessSteps = ({ label, harness, logo, setup, past, send, answer, model, allow = false }) => [
  { setup: setup.says, run: setup.run },
  ...phoneSteps,
  {
    user: "Types the six digits on the Mac: enclavis-connect devices phone confirm <code>.",
    see: `Connect says the phone is paired. The phone's list shows the past ${label} session under the ${label} logo.`,
    run: async (ctx, state) => {
      const { browser } = state;
      const confirmed = await ctx.check("phone-confirm", `enclavis-connect devices phone confirm ${state.code} --confirm`, "The phone is paired");
      await browser.see("All projects", { timeoutMs: 60_000, name: "no-list" });
      let found;
      for (const deadline = Date.now() + 60_000; !found && Date.now() < deadline; await pause(300)) found = (await rows(browser)).find((each) => each.harness === harness);
      const listed = ctx.save("list-rows.txt", JSON.stringify(await rows(browser), null, 2));
      ctx.save("phone-console.txt", state.console.join("\n"));
      if (!found) fail(`No row in the phone's list shows the ${label} logo.`, listed, await browser.shot("no-row"));
      // The control: the row paints this harness's own logo, and no other harness's.
      if (!found.logo.includes(logo) || !found.session.startsWith(`ses.${harness}.`)) fail(`The ${label} row paints another logo, or is not a ${label} session.`, listed);
      if (!found.text.includes(past.slice(0, 20))) fail(`The ${label} row does not show its session's name.`, listed);
      state.row = found.session;
      return [confirmed.path, listed, ...await both(browser, "list")];
    },
  },
  {
    user: `Taps the ${label} session.`,
    see: `The thread, with the past question and ${label}'s answer. The composer shows ${model}, ${label}'s model, and no OpenCode agent or model picker.`,
    run: async (ctx, state) => {
      const { browser } = state;
      const row = (await rows(browser)).find((each) => each.session === state.row);
      if (!row) fail(`The ${label} row left the list.`, await browser.shot("row-gone"));
      await tapRow(browser, row);
      const shown = await browser.see(past, { timeoutMs: 30_000, name: "no-thread" });
      let composer = await composerNow(browser);
      for (let tries = 0; tries < 30 && composer.model !== model; tries += 1) { await pause(300); composer = await composerNow(browser); }
      const path = ctx.save("thread-composer.json", JSON.stringify(composer, null, 2));
      if (composer.model !== model) fail(`The composer does not show ${label}'s model ${model}.`, path, await browser.shot("no-model"));
      if (composer.pickers.length > 0) fail(`The composer shows OpenCode's agent or model picker in a ${label} thread.`, path);
      return [ctx.save("thread-page.txt", shown), path, ...await both(browser, "thread")];
    },
  },
  {
    user: allow ? `Sends "${send}", then taps Allow once when ${label} asks, and gives the passkey.` : `Sends "${send}".`,
    see: `Stop shows while ${label} works.${allow ? ` ${label} asks first; after Allow once and the passkey it goes on.` : ""} Then the answer shows and Stop turns back into Send.`,
    run: async (ctx, state) => {
      const { browser } = state;
      await write(browser, send);
      let busy = false; let busyShot; const evidence = [];
      for (let tries = 0; tries < 100 && !busy; tries += 1) { busy = await stopShown(browser); if (!busy) await pause(200); }
      if (busy) busyShot = await browser.shot("send-working-light");
      if (allow) {
        await browser.see("Permission required", { timeoutMs: 120_000, name: "no-permission-ask" });
        await browser.see("Allow once", { timeoutMs: 10_000, name: "no-allow-button" });
        await pause(800);
        evidence.push(...await both(browser, "permission"));
        const before = await signs(browser, state);
        await browser.click("Allow once");
        for (let tries = 0; tries < 50 && await signs(browser, state) <= before; tries += 1) await pause(300);
        const signed = await signs(browser, state);
        const passkey = ctx.save("passkey-signs.txt", `passkey signatures before Allow once: ${before}\nafter: ${signed}\n`);
        if (signed <= before) fail("The passkey was not asked for the yes.", passkey);
        evidence.push(passkey);
      }
      // The ask's card shows the command too, so the answer counts only once the card is gone.
      const answered = async () => { const shown = await after(browser, send); return answer.test(shown) && !shown.includes("Permission required"); };
      for (let tries = 0; tries < 400 && !(await answered() && !await stopShown(browser)); tries += 1) await pause(300);
      const page = ctx.save("sent-page.txt", await browser.text());
      if (!busy) fail("The phone never showed the run as busy.", page);
      if (!await answered()) fail(`${label}'s answer did not show.`, page, await browser.shot("no-answer"));
      if (await stopShown(browser)) fail("Stop still shows after the answer.", page);
      return [busyShot, ...evidence, page, ...await both(browser, "sent")];
    },
  },
  {
    user: `Asks for a long story and taps Stop while ${label} writes it: "${story}"`,
    see: "The story starts to stream. After Stop, the run stops: Stop turns back into Send, and the story stays as far as it got.",
    run: async (ctx, state) => {
      const { browser } = state;
      await write(browser, story);
      const telling = async () => /Night \d|word\d/.test(await after(browser, story));
      for (let tries = 0; tries < 400 && !(await telling() && await stopShown(browser)); tries += 1) await pause(300);
      if (!await stopShown(browser) || !await telling()) fail("The story did not start to stream with Stop showing.", ctx.save("story-page.txt", await browser.text()), await browser.shot("no-story"));
      const working = await both(browser, "story-working");
      await browser.click("Stop");
      for (let tries = 0; tries < 100 && await stopShown(browser); tries += 1) await pause(300);
      const page = ctx.save("stopped-page.txt", await browser.text());
      if (await stopShown(browser)) fail("The run did not stop in 30 seconds.", page, await browser.shot("still-running"));
      return [...working, page, ...await both(browser, "story-stopped")];
    },
  },
];
