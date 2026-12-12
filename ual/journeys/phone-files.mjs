// Phone files and titles: from the phone, the owner renames an OpenCode session, finds project files
// with @ in the composer and sends them with a message, then archives the session and brings it
// back. The Mac's own OpenCode record shows each change. The model is the loopback echo in
// ual/lib/fixtures.mjs, so no real model runs. The phone and its pairing are in ual/lib/phone.mjs.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startFixtures } from "../lib/fixtures.mjs";
import { both, home, pause, phoneSteps, rowFor, tap } from "../lib/phone.mjs";
import { fail } from "../lib/scratch.mjs";

export const title = "Phone files and titles";
export const needs = ["opencode"];

const past = "Say hello in one short sentence.";
const renamed = "Harbour notes";
const helperLine = "export const lamp = \"lit at dusk\";";
const editor = "[data-component=composer-editor]";

/** The Mac's own OpenCode record of the one session, as `opencode export` prints it. */
const exported = async (ctx, state, name, wants) => (await ctx.check(name, `opencode export ${state.session}`, wants)).path;
/** Asks the Mac over the phone's own link, as the app does, and keeps what came back. */
const asked = (browser, path, init = {}) => browser.evaluate(`fetch(${JSON.stringify(path)}, ${JSON.stringify(init)}).then(async (answer) => answer.status + " " + await answer.text())`);
/** Each keep awake hold that macOS's caffeinate has, by the command it holds for, and the assertions macOS lists. */
const holdsLine = "ps -ax -o pid=,command= | awk '$2 == \"/usr/bin/caffeinate\" && $3 == \"-s\" && $4 == \"-w\" {print $5}' | while read held; do ps -o command= -p \"$held\"; done; pmset -g assertions | grep -A1 caffeinate; true";
/** Whether this run's Connect holds the Mac awake, asked until it matches what is wanted or 15 seconds pass. */
const holds = async (ctx, name, wanted) => {
  const sidecar = join(ctx.home, "..", "data/runtime/connectd");
  for (let tries = 0; ; tries += 1) {
    const seen = await ctx.check(name, holdsLine, []);
    const held = seen.out.split("\n").some((line) => line.trim() === sidecar);
    if (held === wanted) return seen.path;
    if (tries === 15) fail(wanted ? "Connect did not keep the Mac awake." : "Connect still keeps the Mac awake.", seen.path);
    await pause(1_000);
  }
};
/** Presses a key on the phone's keyboard, as an iPad keyboard does: modifiers 4 is Command, 8 is Shift. */
const press = async (browser, key, code, keyCode, modifiers = 0) => {
  for (const type of ["rawKeyDown", "keyUp"]) await browser.send("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode: keyCode, modifiers });
  await pause(400);
};
/** Types @ and some words in the composer, then taps the file the search offers. */
const mention = async (browser, words, path) => {
  await browser.send("Input.insertText", { text: `@${words}` });
  const option = `[data-suggestion-id=${JSON.stringify(`file:${path}`)}]`;
  for (let tries = 0; tries < 60 && !await browser.evaluate(`!!document.querySelector(${JSON.stringify(option)})`); tries += 1) await pause(300);
  const offered = await browser.evaluate(`[...document.querySelectorAll("[data-suggestion-id]")].map((node) => node.dataset.suggestionId).join("\\n")`);
  if (!offered.split("\n").includes(`file:${path}`)) fail(`The search did not offer ${path}. It offered: ${offered || "nothing"}`, await browser.shot("no-file-offered"));
  const shot = await browser.shot(`offered-${words}`);
  await tap(browser, option);
  return { offered, shot };
};

export const steps = [
  {
    setup: "A git project with README.txt, src/main.ts and src/deep/helper.ts. OpenCode answers from the loopback echo model. One past OpenCode session in that folder.",
    run: async (ctx, state) => {
      mkdirSync(join(ctx.work, "src/deep"), { recursive: true });
      writeFileSync(join(ctx.work, "README.txt"), "The harbour light turns on at dusk.\n");
      writeFileSync(join(ctx.work, "src/main.ts"), "import { lamp } from \"./deep/helper\";\nconsole.log(lamp);\n");
      writeFileSync(join(ctx.work, "src/deep/helper.ts"), `${helperLine}\n`);
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      const config = join(ctx.env.XDG_CONFIG_HOME, "opencode");
      mkdirSync(config, { recursive: true });
      writeFileSync(join(config, "opencode.json"), JSON.stringify({ autoupdate: false, share: "disabled", model: "ual/echo", small_model: "ual/echo", provider: { ual: { npm: "@ai-sdk/openai-compatible", name: "UAL echo", options: { baseURL: `${state.fixtures.origin}/v1`, apiKey: "scratch" }, models: { echo: { name: "Echo" } } } } }));
      const ran = await ctx.check("past-session", `opencode run -m ual/echo "${past}"`, [], { timeoutMs: 180_000 });
      const listed = await ctx.check("past-session-id", "opencode session list --format json", /"id": "ses_/);
      state.session = JSON.parse(listed.out)[0].id;
      return [ran.path, listed.path];
    },
  },
  ...phoneSteps,
  {
    user: "Types the six digits on the Mac: enclavis-connect devices phone confirm <code>.",
    see: "Connect says the phone is paired. The phone's list shows the past session with the OpenCode logo.",
    run: async (ctx, state) => {
      const before = await holds(ctx, "awake-before-pairing", false);
      const confirmed = await ctx.check("phone-confirm", `enclavis-connect devices phone confirm ${state.code} --confirm`, "The phone is paired");
      state.row = await rowFor(state.browser, "OpenCode", { timeoutMs: 60_000 });
      if (!state.row) fail("No session row shows the OpenCode logo.", await state.browser.shot("no-row"));
      const awake = await holds(ctx, "awake-paired", true);
      return [before, confirmed.path, awake, ...await both(state.browser, "list")];
    },
  },
  {
    user: `Holds a finger on the session, taps Rename, types "${renamed}" and taps return.`,
    see: `The row now reads ${renamed}. The Mac's OpenCode has the same title.`,
    run: async (ctx, state) => {
      const { browser, row } = state;
      await browser.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: row.x, y: row.y }] });
      await pause(900);
      await browser.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await browser.see("Rename", { timeoutMs: 5_000, name: "no-row-menu" });
      const menu = await both(browser, "row-menu");
      await browser.click("Rename");
      await browser.evaluate(`(() => { const input = document.querySelector("[data-component=home-session-rename]"); input.focus(); input.select(); })()`);
      await browser.send("Input.insertText", { text: renamed });
      await press(browser, "Enter", "Enter", 13);
      if (!await rowFor(browser, renamed)) fail("The row did not take the new title.", await browser.shot("no-rename"));
      const mac = await ctx.check("mac-title", "opencode session list --format json", `"title": "${renamed}"`);
      return [...menu, mac.path, ...await both(browser, "renamed")];
    },
  },
  {
    user: "Opens the session, types @main and taps src/main.ts, types @deep and taps src/deep, then writes \"What do these hold?\" and taps Send.",
    see: "The search offers each file as it is typed. OpenCode on the Mac gets the message with the file and the folder, reads them, and answers.",
    run: async (ctx, state) => {
      const { browser } = state;
      await tap(browser, "[data-slot=enclavis-harness-logo]");
      await browser.see(past, { timeoutMs: 30_000, name: "no-thread" });
      await tap(browser, editor);
      const file = await mention(browser, "main", "src/main.ts");
      const folder = await mention(browser, "deep", "src/deep");
      await browser.send("Input.insertText", { text: " What do these hold?" });
      const composed = await both(browser, "composed");
      await browser.click("Send");
      await browser.see(/Resumed with \d+ messages/, { timeoutMs: 120_000, name: "no-echo-answer" });
      const offers = ctx.save("search-offers.txt", `@main offered:\n${file.offered}\n\n@deep offered:\n${folder.offered}\n`);
      const mac = await exported(ctx, state, "mac-mentions", [/"mime":\s*"text\/plain"/, /"mime":\s*"application\/x-directory"/, /file:\/\/\S*\/src\/main\.ts"/, /file:\/\/\S*\/src\/deep"/, "console.log(lamp)", "helper.ts"]);
      return [file.shot, folder.shot, offers, ...composed, mac, ...await both(browser, "mentions-answered")];
    },
  },
  {
    user: "On the phone's keyboard, presses Command Shift S in the session.",
    see: "The session is archived: it leaves the phone's list, and the Mac's OpenCode marks it archived.",
    run: async (ctx, state) => {
      const { browser } = state;
      state.thread = await browser.evaluate("location.href");
      await press(browser, "S", "KeyS", 83, 12);
      const mac = await exported(ctx, state, "mac-archived", /"archived":\s*[1-9]\d+/);
      if (!(await browser.text()).includes("All projects")) await home(browser);
      await pause(1_500);
      if (await rowFor(browser, renamed, { timeoutMs: 3_000 })) fail("The archived session still shows in the phone's list.", await browser.shot("still-listed"));
      return [mac, ...await both(browser, "archived")];
    },
  },
  {
    user: "Swipes back to the session and presses Command Shift S again.",
    see: "The session comes back: it shows in the phone's list again, and the Mac's OpenCode no longer marks it archived.",
    run: async (ctx, state) => {
      const { browser } = state;
      await browser.evaluate("history.back()");
      await browser.see(past, { timeoutMs: 30_000, name: "no-archived-thread" });
      await press(browser, "S", "KeyS", 83, 12);
      const mac = await exported(ctx, state, "mac-unarchived", /"archived":\s*0\b/);
      await home(browser);
      if (!await rowFor(browser, renamed)) fail("The session did not come back to the phone's list.", await browser.shot("not-back"));
      return [mac, ...await both(browser, "unarchived")];
    },
  },
  {
    user: "The phone asks for what Connect must refuse: a search outside any project, a pasted file, and a file outside any project.",
    see: "Each is refused in plain words. The search inside the project, asked the same way, finds src/main.ts.",
    run: async (ctx, state) => {
      const { browser } = state;
      const id = await browser.evaluate(`fetch("/api/session?limit=1&order=desc&parentID=null").then((answer) => answer.json()).then((body) => (body.data ?? body)[0].id)`);
      const find = (folder) => asked(browser, `/api/fs/find?${new URLSearchParams({ "location[directory]": folder, query: "main", type: "file" })}`);
      const prompt = (uri) => asked(browser, `/api/session/${encodeURIComponent(id)}/prompt`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Read this.", files: [{ uri, name: "note.txt" }] }) });
      const answers = { inside: await find(ctx.work), outside: await find(ctx.home), pasted: await prompt("data:text/plain;base64,aGk="), elsewhere: await prompt("file:///etc/hosts") };
      const path = ctx.save("refusals.txt", Object.entries(answers).map(([name, answer]) => `${name}: ${answer.slice(0, 400)}`).join("\n"));
      if (!/^200 .*"src\/main\.ts"/.test(answers.inside)) fail("The search inside the project did not find src/main.ts.", path);
      if (!answers.outside.startsWith("403 ") || !answers.outside.includes("That folder is not a project on this Mac.")) fail("A search outside any project was not refused.", path);
      if (!answers.pasted.startsWith("400 ") || !answers.pasted.includes("The phone cannot send attachments yet.")) fail("A pasted file was not refused.", path);
      if (!answers.elsewhere.startsWith("403 ") || !answers.elsewhere.includes("That file is not in a project on this Mac.")) fail("A file outside any project was not refused.", path);
      return [path];
    },
  },
  {
    user: "On the Mac, turns keep awake off, then on again, then turns the phone remote off.",
    see: "With a phone paired and keep awake on, macOS lists Connect's hold that stops sleep on power. Keep awake off ends the hold at once, on brings it back, and the remote off ends it.",
    run: async (ctx) => {
      const off = await ctx.check("awake-off", "enclavis-connect devices phone awake off", "This Mac sleeps as usual");
      const gone = await holds(ctx, "awake-after-off", false);
      const on = await ctx.check("awake-on", "enclavis-connect devices phone awake on", "this Mac stays awake on power");
      const back = await holds(ctx, "awake-after-on", true);
      const read = await ctx.check("awake-read", "enclavis-connect devices list", /"phoneAwake": true/);
      const remoteOff = await ctx.check("phone-off", "enclavis-connect devices phone off");
      const ended = await holds(ctx, "awake-after-remote-off", false);
      return [off.path, gone, on.path, back, read.path, remoteOff.path, ended];
    },
  },
];
