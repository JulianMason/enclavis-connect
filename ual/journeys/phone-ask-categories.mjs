// OpenCode's own prompts under the owner's one always allow setting: on the phone remote, an OpenCode
// prompt for a kind of call the setting allows is answered by Connect, and never reaches the phone.
// With that kind turned off, the prompt reaches the phone again. A file outside the project always
// asks the person, even with every kind allowed. OpenCode 2 lets a call reach outside the project with
// no ask by default, so Connect's plugin turns that call into an ask. OpenCode is attached to Connect, so its hook writes
// each call to the ledger: Activity names the session's project folder, not the folder OpenCode's
// server runs from, and a call denied on the phone ends as denied, not running. The model is the
// loopback stand in in ual/lib/fixtures.mjs.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { startFixtures } from "../lib/fixtures.mjs";
import { both, dist, pause, phoneSteps, tap } from "../lib/phone.mjs";
import { fail } from "../lib/scratch.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";

export const title = "Phone ask categories";
export const needs = ["opencode"];

const past = "Say hello in one short sentence. Do not use any tools.";
const allowed = "Run the shell command `echo category-allowed`";
const asked = "Run the shell command `echo category-off`";
const outside = "Use the read tool to read `../outside/secret.txt`";

/** Activity's line for this command, waited for until it has the words wanted. */
const activity = async (ctx, name, command, wanted) => {
  let typed; let shown;
  for (let tries = 0; tries < 40; tries += 1) {
    typed = await ctx.check(name, "enclavis-connect log --limit 30", []);
    shown = typed.out.split("\n").find((line) => line.includes(`Run echo ${command} in `));
    if (shown !== undefined && wanted.every((words) => shown.includes(words))) break;
    await pause(500);
  }
  return { typed, shown: shown ?? "" };
};

const trust = (ctx, name, key, value) => ctx.check(name, `enclavis-connect control trust.change commit '${JSON.stringify({ scope: "home", key, value })}' --confirm`, []);
const stopShown = (browser) => browser.evaluate(`[...document.querySelectorAll("[data-action=composer-submit]")].some((node) => node.innerText.trim() === "Stop")`);

/** Clears the composer, types a message and taps Send, as a thumb does. */
const write = async (browser, text) => {
  await tap(browser, "[data-component=composer-editor]");
  await browser.evaluate(`(() => { const node = document.querySelector("[data-component=composer-editor]"); const range = document.createRange(); range.selectNodeContents(node); getSelection().removeAllRanges(); getSelection().addRange(range); })()`);
  for (const type of ["keyDown", "keyUp"]) await browser.send("Input.dispatchKeyEvent", { type, key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
  await browser.send("Input.insertText", { text });
  const typed = await browser.evaluate(`document.querySelector("[data-component=composer-editor]").innerText.trim()`);
  if (typed !== text) fail(`The composer holds other words than were typed: ${typed.slice(0, 120)}`, await browser.shot("composer-mixed"));
  await browser.click("Send");
};

/** What OpenCode is asking the phone now, over the phone's own link. */
const waitingOnPhone = (browser) => browser.evaluate(`fetch("/api/permission/request").then((answer) => answer.json()).then((body) => body.data ?? body)`);

/** Waits for OpenCode's prompt on the phone, then taps Deny and waits for it to go. */
const deniedOnPhone = async (ctx, browser, name) => {
  await browser.see("Permission required", { timeoutMs: 240_000, name: `no-ask-${name}` });
  await browser.see("Deny", { timeoutMs: 10_000, name: `no-deny-${name}` });
  await pause(1_000);
  const listed = await waitingOnPhone(browser);
  const shots = await both(browser, `${name}-asked`);
  const list = ctx.save(`${name}-asked.json`, `${JSON.stringify(listed, null, 2)}\n`);
  await browser.click("Deny");
  for (let tries = 0; tries < 100 && ((await browser.text()).includes("Permission required") || await stopShown(browser)); tries += 1) await pause(300);
  return { listed, paths: [list, ...shots, ctx.save(`${name}-denied-page.txt`, await browser.text())] };
};

export const steps = [
  {
    setup: "Connect has the loopback stand in as its model. OpenCode is attached to Connect. A project folder with its own OpenCode settings: the stand in model, and ask before any shell command. A file in a folder beside the project. One past OpenCode session in the project.",
    run: async (ctx, state) => {
      if (!existsSync(join(dist, "index.html"))) fail("The phone app is not built. Run node apps/phone/build.mjs first.");
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      const setup = [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "opencode")];
      await ctx.check("project", "git init -q && printf 'The harbour light turns on at dusk.\\n' > README.txt");
      const secret = join(dirname(ctx.work), "outside", "secret.txt");
      mkdirSync(dirname(secret), { recursive: true });
      writeFileSync(secret, "Outside the project.\n");
      writeFileSync(join(ctx.work, "opencode.json"), JSON.stringify({ model: "ual/echo", small_model: "ual/echo", permission: { bash: "ask" }, provider: { ual: { npm: "@ai-sdk/openai-compatible", name: "UAL echo", options: { baseURL: `${state.fixtures.origin}/v1`, apiKey: "scratch" }, models: { echo: { name: "Echo" } } } } }));
      return [...setup, (await ctx.check("past-session", `opencode run -m ual/echo "${past}"`, [], { timeoutMs: 180_000 })).path];
    },
  },
  ...phoneSteps,
  {
    user: "Types the six digits on the Mac: enclavis-connect devices phone confirm <code>. Then taps the past session.",
    see: "Connect says the phone is paired. The thread opens with the past question.",
    run: async (ctx, state) => {
      const { browser } = state;
      const confirmed = await ctx.check("phone-confirm", `enclavis-connect devices phone confirm ${state.code} --confirm`, "The phone is paired");
      for (let tries = 0; tries < 200 && !await browser.evaluate(`!!document.querySelector("[data-slot=enclavis-harness-logo]")`); tries += 1) await pause(300);
      await tap(browser, "[data-slot=enclavis-harness-logo]");
      const shown = await browser.see(past, { timeoutMs: 30_000, name: "no-thread" });
      return [confirmed.path, ctx.save("thread-page.txt", shown), ...await both(browser, "thread")];
    },
  },
  {
    user: `Turns off asking before commands in Connect, then on the phone asks OpenCode: "${allowed}"`,
    see: "The command runs and its output shows. No prompt reaches the phone. Activity says your setting allowed it.",
    run: async (ctx, state) => {
      const { browser } = state;
      const off = await trust(ctx, "shell-never-ask", "ask_shell", false);
      await write(browser, allowed);
      // The phone is watched the whole time: a prompt that shows even for a moment fails this step.
      const output = () => browser.evaluate(`(async () => {
        const read = async (path) => { const body = await (await fetch(path)).json(); return body.data ?? body; };
        const [newest] = await read("/api/session?limit=1&order=desc&parentID=null");
        const items = newest === undefined ? [] : await read("/api/session/" + encodeURIComponent(newest.id) + "/message");
        return items.flatMap((item) => item.content ?? []).some((part) => part.type === "tool" && part.name === "shell" && part.state?.status === "completed" && JSON.stringify(part.state.content ?? []).includes("category-allowed"));
      })()`);
      let prompted = false; let ran = false;
      for (const deadline = Date.now() + 240_000; Date.now() < deadline && !(ran && !await stopShown(browser));) {
        if ((await browser.text()).includes("Permission required") || (await waitingOnPhone(browser)).length > 0) { prompted = true; break; }
        ran = await output();
        await pause(250);
      }
      const page = ctx.save("allowed-page.txt", await browser.text());
      if (prompted) fail("A prompt reached the phone while the setting allows commands.", page, await browser.shot("prompted"));
      if (!ran) fail("The command output did not show.", page, await browser.shot("no-output"));
      // The server Connect starts for the phone runs from home: the line must name the project folder instead.
      const project = `in ${basename(ctx.work)}  |`;
      const { typed, shown } = await activity(ctx, "activity-allowed", "category-allowed", [project, "  |  done  |", "allowed by your setting"]);
      if (!shown.includes(project)) fail(`Activity does not name the project folder ${basename(ctx.work)}: ${shown}`, typed.path);
      if (!shown.includes("  |  OpenCode's own tools  |  done  |") || !shown.includes("allowed by your setting")) fail("Activity does not show the command as done and allowed by your setting.", typed.path);
      return [off.path, page, typed.path, ...await both(browser, "allowed")];
    },
  },
  {
    user: `Turns asking before commands back on, then asks OpenCode: "${asked}", and taps Deny.`,
    see: "OpenCode's prompt reaches the phone. Deny blocks the command. Activity shows it as denied in the project folder, not running, and does not say your setting allowed it.",
    run: async (ctx, state) => {
      const { browser } = state;
      const on = await trust(ctx, "shell-ask", "ask_shell", true);
      await write(browser, asked);
      const { listed, paths } = await deniedOnPhone(ctx, browser, "shell");
      if (!listed.some((each) => each.action === "shell")) fail("The prompt on the phone is not for a shell command.", paths[0]);
      const { typed, shown } = await activity(ctx, "activity-asked", "category-off", [`in ${basename(ctx.work)}  |`, "  |  failed  |", "denied in the harness's own prompt"]);
      if (shown.includes("allowed by your setting")) fail("Activity says your setting allowed a command it no longer allows.", typed.path);
      if (!shown.includes("  |  failed  |") || !shown.includes("denied in the harness's own prompt")) fail(`Activity does not show the denied command as denied: ${shown}`, typed.path);
      if (!shown.includes(`in ${basename(ctx.work)}  |`)) fail(`Activity does not name the project folder for the denied command: ${shown}`, typed.path);
      return [on.path, ...paths, typed.path];
    },
  },
  {
    user: `Turns on Never ask, allow everything, then asks OpenCode: "${outside}", and taps Deny.`,
    see: "OpenCode's prompt for a folder outside the project still reaches the phone. Deny blocks the read.",
    run: async (ctx, state) => {
      const { browser } = state;
      const all = await trust(ctx, "allow-all", "allow_all", true);
      await write(browser, outside);
      const { listed, paths } = await deniedOnPhone(ctx, browser, "outside");
      if (!listed.some((each) => each.action === "external_directory")) fail("The prompt on the phone is not for a folder outside the project.", paths[0]);
      const back = await trust(ctx, "allow-all-off", "allow_all", false);
      return [all.path, ...paths, back.path];
    },
  },
];
