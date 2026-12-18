// Phone files and titles: from the phone, the owner renames an OpenCode session, finds project files
// with @ in the composer and sends them with a message, then archives the session and brings it
// back. The Mac's own OpenCode record shows each change.
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { beforeStart as prepareAstra } from "./phone-live-reconnect.mjs";
import { seedSession } from "./phone-remote.mjs";
import { delegationProvider } from "../lib/delegation.mjs";
import { both, home, pause, phoneSteps, rowFor, stopShown, tap } from "../lib/phone.mjs";
import { fail } from "../lib/scratch.mjs";

export const title = "Phone files and titles";
export const needs = ["opencode"];

const model = "gpt-6.3-astra";
const route = `${delegationProvider}/${model}`;
export { prepareAstra as beforeStart };

const past = "Say hello in one short sentence.";
const question = "What do these hold? Read the imported file in the mentioned folder and reply with 'Output: ' followed by the exact string main.ts logs, without quotes.";
const answer = /Output:\s*lit at dusk/i;
const renamed = "Harbour notes";
const helperLine = "export const lamp = \"lit at dusk\";";
const editor = "[data-component=composer-editor]";

/** Check the actual replies, including intermediate tool calls, not just the configured default. */
const exported = async (ctx, state, name) => {
  const { out, path } = await ctx.check(name, `opencode session export --standalone ${state.session}`);
  const { info, messages } = JSON.parse(out);
  const onRoute = (ref) => ref?.providerID === delegationProvider && ref.id === model;
  if (info.id !== state.session || !info.time) fail("Expected the seeded OpenCode session.", path);
  const replies = messages.filter(row => row.type === "assistant");
  if ((info.model && !onRoute(info.model)) || messages.some(row =>
    (row.type === "assistant" || row.type === "model-switched" || row.model) && !onRoute(row.model))) {
    fail(`Expected only ${route} in the session export.`, path);
  }
  const last = replies.at(-1);
  if (!last?.time?.completed || last.error) fail(`Expected a completed reply from ${route}.`, path);
  return { info, messages, path };
};
// Standalone exports carry the resolved file and directory listing as base64 on the user turn.
const selected = (file, mime, uri, text) => file.mime === mime && file.source?.type === "uri" &&
  uri.test(file.source.uri) && typeof file.data === "string" && Buffer.from(file.data, "base64").toString().includes(text);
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
    setup: `A git project with README.txt, src/main.ts and src/deep/helper.ts. One OpenCode 2.5.1 session using only ${route}.`,
    run: async (ctx, state) => {
      mkdirSync(join(ctx.work, "src/deep"), { recursive: true });
      writeFileSync(join(ctx.work, "src/main.ts"), "import { lamp } from \"./deep/helper\";\nconsole.log(lamp);\n");
      writeFileSync(join(ctx.work, "src/deep/helper.ts"), `${helperLine}\n`);
      const seeded = await seedSession(ctx, route, (held) => {
        const provider = held.provider?.[delegationProvider];
        const card = provider?.models?.[model];
        if (!card) fail(`Missing scratch provider configuration for ${route}.`);
        return { ...held, enabled_providers: [delegationProvider], provider: { [delegationProvider]: { ...provider, models: { [model]: card } } } };
      });
      const listed = await ctx.check("past-session-id", "opencode session list --format json");
      const sessions = JSON.parse(listed.out);
      if (sessions.length !== 1 || !/^ses_[a-zA-Z0-9]+$/.test(sessions[0].id)) fail("Expected one scratch session.", listed.path);
      state.session = sessions[0].id;
      const seed = await exported(ctx, state, "mac-seed");
      return [seeded, listed.path, seed.path];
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
      const mac = await ctx.check("mac-title", "opencode session list --format json");
      if (!JSON.parse(mac.out).some(({ id, title }) => id === state.session && title === renamed)) fail("OpenCode did not rename the session.", mac.path);
      return [...menu, mac.path, ...await both(browser, "renamed")];
    },
  },
  {
    user: `Opens the session, types @main and taps src/main.ts, types @deep and taps src/deep, then writes "${question}" and taps Send.`,
    see: `The search offers the file and folder. The Mac's session export shows both selections and ${route} answering “Output: lit at dusk”.`,
    run: async (ctx, state) => {
      const { browser } = state;
      await tap(browser, "[data-slot=enclavis-harness-logo]");
      await browser.see(past, { timeoutMs: 30_000, name: "no-thread" });
      await tap(browser, editor);
      const file = await mention(browser, "main", "src/main.ts");
      const folder = await mention(browser, "deep", "src/deep/");
      await browser.send("Input.insertText", { text: ` ${question}` });
      const composed = await both(browser, "composed");
      await browser.click("Send");
      await browser.see(answer, { timeoutMs: 180_000, name: "no-mentions-answer" });
      for (let tries = 0; await stopShown(browser); tries += 1) {
        if (tries === 100) fail("The file reply did not finish.", await browser.shot("mentions-busy"));
        await pause(300);
      }
      const offers = ctx.save("search-offers.txt", `@main offered:\n${file.offered}\n\n@deep offered:\n${folder.offered}\n`);
      const { messages, path } = await exported(ctx, state, "mac-mentions");
      const users = messages.filter(row => row.type === "user");
      const turn = users[1];
      if (users.length !== 2 || !turn.text.includes(question) || turn.files?.length !== 2) fail("Expected one phone turn with both mentions.", path);
      const [main, deep] = turn.files;
      if (!selected(main, "text/plain", /^file:\/\/.*\/src\/main\.ts$/, "console.log(lamp)")) fail("Missing src/main.ts or its contents.", path);
      if (!selected(deep, "application/x-directory", /^file:\/\/.*\/src\/deep\/?$/, "helper.ts")) fail("Missing src/deep or its helper.ts listing.", path);
      const reply = messages.slice(messages.indexOf(turn) + 1).findLast(row => row.type === "assistant");
      const text = reply?.content.filter(part => part.type === "text").map(part => part.text).join("");
      if (!answer.test(text)) fail(`Expected the file answer from ${route}.`, path);
      return [file.shot, folder.shot, offers, ...composed, path, ...await both(browser, "mentions-answered")];
    },
  },
  {
    user: "On the phone's keyboard, presses Command Shift S in the session.",
    see: "The session is archived: it leaves the phone's list, and the Mac's OpenCode marks it archived.",
    run: async (ctx, state) => {
      const { browser } = state;
      state.thread = await browser.evaluate("location.href");
      await press(browser, "S", "KeyS", 83, 12);
      const mac = await exported(ctx, state, "mac-archived");
      if (!(mac.info.time.archived > 0)) fail("OpenCode did not archive the session.", mac.path);
      if (!(await browser.text()).includes("All projects")) await home(browser);
      await pause(1_500);
      if (await rowFor(browser, renamed, { timeoutMs: 3_000 })) fail("The archived session still shows in the phone's list.", await browser.shot("still-listed"));
      return [mac.path, ...await both(browser, "archived")];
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
      const mac = await exported(ctx, state, "mac-unarchived");
      if (mac.info.time.archived !== undefined && mac.info.time.archived !== 0) fail("OpenCode still marks the session archived.", mac.path);
      await home(browser);
      if (!await rowFor(browser, renamed)) fail("The session did not come back to the phone's list.", await browser.shot("not-back"));
      return [mac.path, ...await both(browser, "unarchived")];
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
      const outside = join(ctx.home, "outside-project.txt");
      const link = join(ctx.work, "linked-note.txt");
      writeFileSync(outside, "Outside the scratch project.", { flag: "wx", mode: 0o600 });
      symlinkSync(outside, link);
      let linked;
      try { linked = await prompt(pathToFileURL(link).href); }
      finally { unlinkSync(link); }
      const answers = { inside: await find(ctx.work), outside: await find(ctx.home), pasted: await prompt("data:text/plain;base64,aGk="), elsewhere: await prompt(pathToFileURL(outside).href), linked };
      const path = ctx.save("refusals.txt", Object.entries(answers).map(([name, answer]) => `${name}: ${answer.slice(0, 400)}`).join("\n"));
      if (!/^200 .*"src\/main\.ts"/.test(answers.inside)) fail("The search inside the project did not find src/main.ts.", path);
      if (!answers.outside.startsWith("403 ") || !answers.outside.includes("That folder is not a project on this Mac.")) fail("A search outside any project was not refused.", path);
      if (!answers.pasted.startsWith("400 ") || !answers.pasted.includes("The phone cannot send attachments yet.")) fail("A pasted file was not refused.", path);
      if (!answers.elsewhere.startsWith("403 ") || !answers.elsewhere.includes("That file is not in a project on this Mac.")) fail("A file outside any project was not refused.", path);
      if (!linked.startsWith("403 ") || !linked.includes("That file is not in a project on this Mac.")) fail("A linked file outside the project was not refused.", path);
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
