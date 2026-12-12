// Phone remote: the owner pairs a phone with Connect over the real relay, then reads and drives a
// real OpenCode session from the phone app. The phone is Chrome as an iPhone, with a passkey store
// that makes PRF keys as iOS 18 does. It loads the built phone app at the relay's own address;
// only the relay socket goes to the network, and the Mac only dials out.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { openBrowser } from "../lib/browser.mjs";
import { fail, repo } from "../lib/scratch.mjs";

export const title = "Phone remote";
export const needs = ["opencode"];

const model = process.env.UAL_ZEN_MODEL ?? "opencode/big-pickle";
const relay = "relay.enclavis.io";
const dist = join(repo, "apps/phone/dist");
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json", ".webmanifest": "application/manifest+json", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".txt": "text/plain", ".wasm": "application/wasm" };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const past = "Say hello in one short sentence. Do not use any tools.";
const followUp = "Use the read tool, not the shell, to read README.txt. Then tell me in one sentence what it says.";
const story = "Write a 600 word story about a lighthouse keeper.";
const shell = "Run the shell command: echo phone-remote-ok";

/** Each screen in light, then in dark, as the phone's own setting shows it. */
const both = async (browser, name) => {
  const light = await browser.shot(`${name}-light`);
  await browser.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
  await pause(400);
  const dark = await browser.shot(`${name}-dark`);
  await browser.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
  await pause(400);
  return [light, dark];
};

/** A finger on the first visible element the selector finds. */
const tap = async (browser, selector, { timeoutMs = 20_000 } = {}) => {
  const find = () => browser.evaluate(`(() => {
    const node = [...document.querySelectorAll(${JSON.stringify(selector)})].find((each) => each.getBoundingClientRect().height > 0);
    if (!node) return null; node.scrollIntoView({ block: "center" });
    const box = node.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  })()`);
  let box = await find();
  for (const deadline = Date.now() + timeoutMs; !box && Date.now() < deadline; box = await find()) await pause(300);
  if (!box) fail(`Nothing on the phone matched ${selector}.`, await browser.shot("nothing-to-tap"));
  for (const [type, touchPoints] of [["touchStart", [box]], ["touchEnd", []]]) await browser.send("Input.dispatchTouchEvent", { type, touchPoints });
  await pause(300);
};

/** Clears the composer, types a message and taps Send, as a thumb does. */
const write = async (browser, text) => {
  await tap(browser, "[data-component=composer-editor]");
  // A stopped prompt comes back into the composer, so a person clears it before typing anew.
  await browser.evaluate(`(() => { const node = document.querySelector("[data-component=composer-editor]"); const range = document.createRange(); range.selectNodeContents(node); getSelection().removeAllRanges(); getSelection().addRange(range); })()`);
  for (const type of ["keyDown", "keyUp"]) await browser.send("Input.dispatchKeyEvent", { type, key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
  const left = await browser.evaluate(`document.querySelector("[data-component=composer-editor]").innerText.trim()`);
  if (left) fail(`The composer did not clear: ${left.slice(0, 80)}`, await browser.shot("composer-not-clear"));
  await browser.send("Input.insertText", { text });
  await browser.click("Send");
};

const stopShown = (browser) => browser.evaluate(`[...document.querySelectorAll("[data-action=composer-submit]")].some((node) => node.innerText.trim() === "Stop")`);

export const steps = [
  {
    setup: "A project folder with a README. OpenCode runs on its free model and asks before any shell command. One past OpenCode session in that folder.",
    run: async (ctx) => {
      if (!existsSync(join(dist, "index.html"))) fail("The phone app is not built. Run node apps/phone/build.mjs first.");
      await ctx.check("project", "git init -q && printf 'The harbour light turns on at dusk.\\n' > README.txt");
      const config = join(ctx.env.XDG_CONFIG_HOME, "opencode");
      mkdirSync(config, { recursive: true });
      writeFileSync(join(config, "opencode.json"), JSON.stringify({ $schema: "https://opencode.ai/config.json", model, permission: { bash: "ask" } }, null, 2));
      return (await ctx.check("past-session", `opencode run -m ${model} "${past}"`, [], { timeoutMs: 300_000 })).path;
    },
  },
  {
    setup: "The phone: Chrome as an iPhone at 2x with touch, and a passkey store with PRF. It loads the built phone app at the relay address. The relay socket itself goes to the real relay.",
    run: async (ctx, state) => {
      const browser = await openBrowser(ctx, { phone: true });
      state.browser = browser;
      await browser.send("WebAuthn.enable");
      state.authenticator = (await browser.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true } })).authenticatorId;
      // The phone app is not published yet, so the browser gets each of its files from this build.
      // Set on the whole browser, so the service worker's own script comes from the build as well.
      browser.root.on("Fetch.requestPaused", ({ requestId, request }) => {
        const path = decodeURIComponent(new URL(request.url).pathname);
        const file = join(dist, normalize(path));
        const found = file.startsWith(dist) && existsSync(file) && statSync(file).isFile() ? file : path.startsWith("/api/") ? undefined : join(dist, "index.html");
        const answer = found === undefined
          ? { requestId, responseCode: 404, body: "" }
          : { requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: types[extname(found)] ?? "application/octet-stream" }], body: readFileSync(found).toString("base64") };
        browser.root.send("Fetch.fulfillRequest", answer).catch(() => {});
      });
      await browser.root.send("Fetch.enable", { patterns: [{ urlPattern: `https://${relay}/*`, requestStage: "Request" }] });
      // The app's own errors and warnings, kept as evidence.
      state.console = [];
      browser.on("Runtime.consoleAPICalled", ({ type, args }) => { if (type === "error" || type === "warning") state.console.push(`${type}: ${args.map((arg) => arg.value ?? arg.description ?? "").join(" ").slice(0, 400)}`); });
      browser.on("Runtime.exceptionThrown", ({ exceptionDetails }) => state.console.push(`exception: ${(exceptionDetails.exception?.description ?? exceptionDetails.text).slice(0, 400)}`));
      await browser.send("Runtime.enable");
      return ctx.save("phone.txt", `iPhone 390x844 at 2x, touch, virtual passkey store with PRF\nApp files from ${dist.slice(repo.length + 1)}\n`);
    },
  },
  {
    user: "Points Connect at the relay, turns the phone remote on and asks for a pairing link.",
    see: `A link to ${relay}/pair that works once.`,
    run: async (ctx, state) => {
      const relayed = await ctx.check("relay", `enclavis-connect devices relay wss://${relay}/relay`);
      const on = await ctx.check("phone-on", "enclavis-connect devices phone on --confirm");
      const pair = await ctx.check("phone-pair", "enclavis-connect devices phone pair --confirm", `https://${relay}/pair#p=`);
      state.link = pair.out.match(/https:\/\/\S+/)[0];
      return [relayed.path, on.path, pair.path];
    },
  },
  {
    user: "Opens the link on the phone and taps Make passkey and pair.",
    see: "The phone makes its passkey and shows six digits to check on the Mac.",
    run: async (ctx, state) => {
      const { browser } = state;
      await browser.go(state.link);
      await browser.see("Pair this phone", { name: "no-pair-screen" });
      const first = await both(browser, "pair");
      await browser.click("Make passkey and pair");
      await browser.see("Check this code on your Mac", { timeoutMs: 60_000, name: "no-pair-code" });
      state.code = await browser.evaluate(`document.querySelector("[data-slot=enclavis-pair-code]")?.innerText.trim()`);
      if (!/^\d{6}$/.test(state.code ?? "")) fail("The phone did not show six digits.", await browser.shot("no-digits"));
      return [...first, ...await both(browser, "pair-code")];
    },
  },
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
      await pause(1_000);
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
      const signs = async () => (await browser.send("WebAuthn.getCredentials", { authenticatorId: state.authenticator })).credentials.reduce((sum, each) => sum + each.signCount, 0);
      const before = await signs();
      await browser.click("Allow once");
      // The session's own record over the same link: a shell tool that completed with the echo's output.
      const output = () => browser.evaluate(`(async () => {
        const read = async (path) => { const body = await (await fetch(path)).json(); return body.data ?? body; };
        const [newest] = await read("/api/session?limit=1&order=desc&parentID=null");
        const items = newest === undefined ? [] : await read("/api/session/" + encodeURIComponent(newest.id) + "/message");
        return items.flatMap((item) => item.content ?? []).some((part) => part.type === "tool" && part.name === "shell" && part.state?.status === "completed" && JSON.stringify(part.state.content ?? []).includes("phone-remote-ok"));
      })()`);
      for (let tries = 0; tries < 400 && !(await output() && !(await browser.text()).includes("Permission required") && !await stopShown(browser)); tries += 1) await pause(300);
      const after = await signs();
      const page = ctx.save("allowed-page.txt", await browser.text());
      const passkey = ctx.save("passkey-signs.txt", `passkey signatures before Allow once: ${before}\nafter: ${after}\n`);
      if (after <= before) fail("The passkey was not asked for the yes.", passkey, page);
      if (!await output()) fail("The command output did not show after Allow once.", page, await browser.shot("no-output"));
      return [...asked, passkey, page, ...await both(browser, "allowed")];
    },
  },
];
