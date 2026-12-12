// Phone remote: the owner pairs a phone with Connect over the real relay, then reads and drives a
// real OpenCode session from the phone app. The model is the loopback stand in in ual/lib/fixtures.mjs,
// so no outside model runs. The phone and its pairing are in ual/lib/phone.mjs.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startFixtures } from "../lib/fixtures.mjs";
import { both, dist, pause, phoneSteps, signs, tap } from "../lib/phone.mjs";
import { fail } from "../lib/scratch.mjs";

export const title = "Phone remote";
export const needs = ["opencode"];

const past = "Say hello in one short sentence. Do not use any tools.";
const followUp = "Use the read tool to read `README.txt`, then tell me in one sentence what it says.";
const story = "Write a 600 word story about a lighthouse keeper.";
const shell = "Run the shell command `echo phone-remote-ok`";

/** Clears the composer, types a message and taps Send, as a thumb does. */
const write = async (browser, text) => {
  await tap(browser, "[data-component=composer-editor]");
  // A stopped prompt comes back into the composer, so a person clears it before typing anew.
  await browser.evaluate(`(() => { const node = document.querySelector("[data-component=composer-editor]"); const range = document.createRange(); range.selectNodeContents(node); getSelection().removeAllRanges(); getSelection().addRange(range); })()`);
  for (const type of ["keyDown", "keyUp"]) await browser.send("Input.dispatchKeyEvent", { type, key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
  const left = await browser.evaluate(`document.querySelector("[data-component=composer-editor]").innerText.trim()`);
  if (left) fail(`The composer did not clear: ${left.slice(0, 80)}`, await browser.shot("composer-not-clear"));
  await browser.send("Input.insertText", { text });
  const typed = await browser.evaluate(`document.querySelector("[data-component=composer-editor]").innerText.trim()`);
  if (typed !== text) fail(`The composer holds other words than were typed: ${typed.slice(0, 120)}`, await browser.shot("composer-mixed"));
  await browser.click("Send");
};

const stopShown = (browser) => browser.evaluate(`[...document.querySelectorAll("[data-action=composer-submit]")].some((node) => node.innerText.trim() === "Stop")`);

export const steps = [
  {
    setup: "A project folder with a README. OpenCode answers from the loopback stand in model and asks before any shell command. One past OpenCode session in that folder.",
    run: async (ctx, state) => {
      if (!existsSync(join(dist, "index.html"))) fail("The phone app is not built. Run node apps/phone/build.mjs first.");
      await ctx.check("project", "git init -q && printf 'The harbour light turns on at dusk.\\n' > README.txt");
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      const config = join(ctx.env.XDG_CONFIG_HOME, "opencode");
      mkdirSync(config, { recursive: true });
      writeFileSync(join(config, "opencode.json"), JSON.stringify({ autoupdate: false, share: "disabled", model: "ual/echo", small_model: "ual/echo", permission: { bash: "ask" }, provider: { ual: { npm: "@ai-sdk/openai-compatible", name: "UAL echo", options: { baseURL: `${state.fixtures.origin}/v1`, apiKey: "scratch" }, models: { echo: { name: "Echo" } } } } }));
      return (await ctx.check("past-session", `opencode run -m ual/echo "${past}"`, [], { timeoutMs: 180_000 })).path;
    },
  },
  ...phoneSteps,
  {
    user: "Types the six digits on the Mac: enclavis-connect devices phone confirm <code>.",
    see: "Connect says the phone is paired. The phone opens its list: the past session under the project, with the OpenCode logo and label.",
    run: async (ctx, state) => {
      const { browser } = state;
      const confirmed = await ctx.check("phone-confirm", `enclavis-connect devices phone confirm ${state.code} --confirm`, "The phone is paired");
      for (let tries = 0; tries < 200 && !await browser.evaluate(`!!document.querySelector("[data-slot=enclavis-harness-logo]")`); tries += 1) await pause(300);
      // What the Mac answers the phone for its list, asked over the same link, kept as evidence.
      ctx.save("phone-console.txt", state.console.join("\n"));
      ctx.save("phone-list-answer.txt",await browser.evaluate(`Promise.all(["/api/session?limit=50&order=desc&parentID=null", "/api/project"].map(async (path) => { const answer = await fetch(path); return path + " -> " + answer.status + " " + (await answer.text()).slice(0, 600); })).then((lines) => lines.join("\\n"))`));
      const shown = await browser.see("OpenCode", { timeoutMs: 5_000, name: "no-harness-row" });
      if (!await browser.evaluate(`!!document.querySelector("[data-slot=enclavis-harness-logo]")`)) fail("No session row shows the OpenCode logo.", await browser.shot("no-logo"), ctx.save("list-page.txt", shown));
      return [confirmed.path, ctx.save("list-page.txt", shown), ...await both(browser, "list")];
    },
  },
  {
    user: "Taps the session.",
    see: "The thread, with the past question and OpenCode's answer.",
    run: async (ctx, state) => {
      const { browser } = state;
      await tap(browser, "[data-slot=enclavis-harness-logo]");
      const shown = await browser.see(past, { timeoutMs: 30_000, name: "no-thread" });
      return [ctx.save("thread-page.txt", shown), ...await both(browser, "thread")];
    },
  },
  {
    user: `Writes a follow-up and taps Send: "${followUp}"`,
    see: "The reply streams in while Stop shows: a Read tool row, then the answer about the harbour light.",
    run: async (ctx, state) => {
      const { browser } = state;
      await write(browser, followUp);
      const seen = []; let busy = false; let busyShot;
      for (const deadline = Date.now() + 240_000; Date.now() < deadline;) {
        const text = await browser.text(); const stop = await stopShown(browser);
        if (stop && !busy) { busy = true; busyShot = await browser.shot("follow-up-streaming-light"); }
        if (seen.at(-1)?.text !== text) seen.push({ at: new Date().toISOString(), stop, text: text.slice(text.indexOf(followUp)) });
        if (!stop && /harbou?r|dusk/i.test(text.slice(text.indexOf(followUp) + followUp.length))) break;
        await pause(400);
      }
      const frames = ctx.save("follow-up-frames.txt", seen.map((each) => `--- ${each.at} stop=${each.stop}\n${each.text}`).join("\n"));
      const last = seen.at(-1)?.text ?? "";
      if (!busy) fail("The phone never showed the run as busy, so nothing streamed.", frames);
      if (!/harbou?r|dusk/i.test(last.slice(followUp.length))) fail("The answer about the README did not show.", frames, await browser.shot("no-answer"));
      if (!/Read/.test(last.slice(followUp.length))) fail("No Read tool row showed.", frames);
      return [frames, busyShot, ...await both(browser, "follow-up-done")];
    },
  },
  {
    user: `Asks for a long story and taps Stop while OpenCode works: "${story}"`,
    see: "The run stops: Stop turns back into Send.",
    run: async (ctx, state) => {
      const { browser } = state;
      await write(browser, story);
      for (let tries = 0; tries < 100 && !await stopShown(browser); tries += 1) await pause(300);
      if (!await stopShown(browser)) fail("Stop never showed after the story was sent.", await browser.shot("no-stop"));
      // Stop once the story is on its way, so OpenCode has the prompt and stops a real run.
      const telling = async () => { const text = await browser.text(); const at = text.indexOf(story); return at >= 0 && /light|keeper|sea|wave/i.test(text.slice(at + story.length)); };
      for (let tries = 0; tries < 400 && !await telling(); tries += 1) await pause(300);
      if (!await telling()) fail("The story never started to show.", await browser.shot("no-story"));
      const working = await both(browser, "story-working");
      await browser.click("Stop");
      for (let tries = 0; tries < 100 && await stopShown(browser); tries += 1) await pause(300);
      if (await stopShown(browser)) fail("The run did not stop in 30 seconds.", await browser.shot("still-running"));
      // OpenCode gives a prompt the model has not answered back to the composer; wait for it to land.
      const composer = () => browser.evaluate(`document.querySelector("[data-component=composer-editor]")?.innerText.trim() ?? ""`);
      for (let tries = 0; tries < 20 && await composer() !== story; tries += 1) await pause(300);
      ctx.save("stopped-composer.txt", `composer after Stop: ${await composer() === story ? "the story prompt, given back" : "empty, the story stays in the thread"}\n`);
      return [...working, ctx.save("stopped-page.txt", await browser.text()), ...await both(browser, "story-stopped")];
    },
  },
  {
    user: `Asks OpenCode to run a shell command, then taps Allow once and gives the passkey: "${shell}"`,
    see: "OpenCode asks to run echo phone-remote-ok. After Allow once and the passkey, the command runs and its output shows.",
    run: async (ctx, state) => {
      const { browser } = state;
      await write(browser, shell);
      await browser.see("Permission required", { timeoutMs: 240_000, name: "no-permission-ask" });
      await browser.see("Allow once", { timeoutMs: 10_000, name: "no-allow-button" });
      await pause(1_000);
      const asked = await both(browser, "permission");
      const before = await signs(browser, state);
      await browser.click("Allow once");
      // The session's own record over the same link: a shell tool that completed with the echo's output.
      const output = () => browser.evaluate(`(async () => {
        const read = async (path) => { const body = await (await fetch(path)).json(); return body.data ?? body; };
        const [newest] = await read("/api/session?limit=1&order=desc&parentID=null");
        const items = newest === undefined ? [] : await read("/api/session/" + encodeURIComponent(newest.id) + "/message");
        return items.flatMap((item) => item.content ?? []).some((part) => part.type === "tool" && part.name === "shell" && part.state?.status === "completed" && JSON.stringify(part.state.content ?? []).includes("phone-remote-ok"));
      })()`);
      for (let tries = 0; tries < 400 && !(await output() && !(await browser.text()).includes("Permission required") && !await stopShown(browser)); tries += 1) await pause(300);
      const after = await signs(browser, state);
      const page = ctx.save("allowed-page.txt", await browser.text());
      const passkey = ctx.save("passkey-signs.txt", `passkey signatures before Allow once: ${before}\nafter: ${after}\n`);
      if (after <= before) fail("The passkey was not asked for the yes.", passkey, page);
      if (!await output()) fail("The command output did not show after Allow once.", page, await browser.shot("no-output"));
      return [...asked, passkey, page, ...await both(browser, "allowed")];
    },
  },
];
