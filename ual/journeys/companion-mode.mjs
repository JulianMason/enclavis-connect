// Companion mode: a Connect not linked to Enclavis first offers the link, with Connect on its own as the quiet way
// out, which opens the first run as before and is remembered. Linked, the window is the companion: what it is
// linked to, whether this computer is ready, Open Enclavis, Unlink and Show full Connect. The Enclavis web is the
// check page from link-enclavis over the real relay. Then Sign in with Claude on the Anthropic tile runs Claude
// Code's own `claude auth login`. The real Claude Code must not run here: it keeps its sign in in the keychain.
// A stand in `claude` answers `auth status --json` and `auth login --claudeai` as Claude Code does: it opens its
// sign in page through BROWSER and prints it, then takes the code pasted back. No claude.ai page loads; each
// gets a blank page. The linked web reads connections.snapshot: no Claude Code models before the sign in
// (control), Claude Code and its models after. Last, on its own again, the window lists every model provider.
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { openBrowser } from "../lib/browser.mjs";
import { csp, pause, relay } from "../lib/phone.mjs";
import { fail, repo } from "../lib/scratch.mjs";
import { both, pageScript, tabOf, waitFor } from "./link-enclavis.mjs";

export const title = "Companion mode: link first, Connect on its own, the linked companion, Sign in with Claude";
export const needs = [];

const site = "https://app.enclavis.io/";
const linkSay = "Opens Enclavis in your browser and links this computer.";
const plan = "Your Claude Pro or Max plan, through Claude Code.";
const claudePages = /^https:\/\/([a-z0-9-]+\.)*(claude\.ai|claude\.com|anthropic\.com)\//;

/** A stand in `claude` for the sign in: Claude Code's `auth status --json` and `auth login --claudeai`, run by this Node. */
const claudeStandIn = (bin, signedIn) => {
  const path = join(bin, "claude");
  writeFileSync(path, `#!${process.execPath}
const { existsSync, writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const args = process.argv.slice(2).join(" ");
const marker = ${JSON.stringify(signedIn)};
if (args === "--version") { process.stdout.write("2.1.323 (Claude Code)\\n"); process.exit(0); }
if (args === "auth status --json") { process.stdout.write(JSON.stringify({ loggedIn: existsSync(marker) }) + "\\n"); process.exit(0); }
if (args !== "auth login --claudeai") { process.stderr.write("stand in: " + args + "\\n"); process.exit(2); }
const page = "https://claude.ai/oauth/authorize?code=true&client_id=stand-in&response_type=code&redirect_uri=" + encodeURIComponent("https://claude.ai/oauth/code/callback") + "&state=stand-in";
process.stdout.write("Opening browser to sign in\\nBrowser didn't open? Use the url below to sign in:\\n\\n" + page + "\\n\\nPaste code here if prompted > ");
if (process.env.BROWSER) spawn(process.env.BROWSER, [page], { stdio: "ignore" });
let typed = "";
process.stdin.on("data", (chunk) => {
  typed += chunk;
  if (!typed.includes("\\n")) return;
  if (typed.trim()) writeFileSync(marker, "signed in\\n");
  process.stdout.write("Login successful.\\n");
  process.exit(0);
});
`);
  chmodSync(path, 0o755);
  return path;
};
const tiles = (browser) => browser.evaluate(`document.querySelectorAll(".tile").length`);
const models = (snapshot) => snapshot?.body?.harnessModels ?? null;

export const steps = [
  {
    setup: "Connect points at the relay. The stand in claude is in the scratch bin. Every app.enclavis.io request gets the check page, every Claude sign in page a blank one, and each opened page is noted.",
    run: async (ctx, state) => {
      const relayed = await ctx.check("relay", `enclavis-connect devices relay wss://${relay}/relay`);
      const bundled = await build({ stdin: { contents: pageScript, resolveDir: join(repo, "apps/phone"), loader: "js" }, bundle: true, format: "esm", write: false, target: "es2022" });
      state.script = bundled.outputFiles[0].text;
      state.opened = [];
      state.signedIn = join(ctx.dir, "claude-signed-in");
      const standIn = claudeStandIn(ctx.bin, state.signedIn);
      const link = await ctx.check("window-link", "enclavis-connect link", "This link opens Connect once");
      state.window = link.out.trim().split("\n").at(-1);
      state.browser = await openBrowser(ctx);
      const { browser } = state;
      browser.root.on("Fetch.requestPaused", ({ requestId, request, resourceType }) => {
        if (resourceType === "Document") state.opened.push(request.url + (request.urlFragment ?? ""));
        const claude = claudePages.test(request.url);
        const script = !claude && new URL(request.url).pathname.endsWith(".js");
        const body = claude ? "<!doctype html><title>Claude</title>" : script ? state.script : "<!doctype html><title>Enclavis</title><script type=module src=/link-check.js></script>";
        browser.root.send("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: script ? "text/javascript" : "text/html" }, { name: "content-security-policy", value: csp }], body: Buffer.from(body).toString("base64") }).catch(() => {});
      });
      await browser.root.send("Fetch.enable", { patterns: ["https://app.enclavis.io/*", "https://claude.ai/*", "https://*.claude.ai/*", "https://claude.com/*", "https://*.claude.com/*", "https://*.anthropic.com/*"].map((urlPattern) => ({ urlPattern, requestStage: "Request" })) });
      return [relayed.path, link.path, ctx.save("stand-in.txt", `stand in claude: ${standIn.slice(ctx.dir.length + 1)}\n`)];
    },
  },
  {
    user: "Opens the Connect window for the first time.",
    see: "Enclavis Connect, Opens Enclavis in your browser and links this computer, Link Enclavis, and Use Connect on its own. No Harnesses and no model cards. Light and dark.",
    run: async (ctx, state) => {
      const { browser } = state;
      await browser.go(state.window);
      const shown = await browser.see("Use Connect on its own", { name: "no-link-first" });
      const saved = ctx.save("link-first.txt", `${shown}\n--- tiles: ${await tiles(browser)}\n`);
      if (!shown.includes(linkSay) || !shown.includes("Link Enclavis") || shown.includes("Harnesses") || await tiles(browser) !== 0) fail("The first screen is not the link offer alone.", saved, await browser.shot("link-first-wrong"));
      return [saved, ...await both(browser, "link-first")];
    },
  },
  {
    user: "Clicks Use Connect on its own, then reloads the window.",
    see: "The first run as before, with Skip for now and its model cards. After the reload the first run shows at once: the choice is remembered.",
    run: async (ctx, state) => {
      const { browser } = state;
      await browser.click("Use Connect on its own");
      const first = await browser.see("Skip for now", { name: "no-first-run" });
      const shot = await browser.shot("own-first-run");
      await browser.send("Page.reload");
      await pause(3000);
      const again = await browser.see("Skip for now", { name: "not-remembered" });
      const saved = ctx.save("own.txt", `--- after the press\n${first}\n--- after the reload\n${again}\n`);
      if (again.includes("Use Connect on its own")) fail("Connect on its own was not remembered.", saved);
      return [saved, shot, await browser.shot("own-remembered")];
    },
  },
  {
    user: "A fresh window again: the remembered choice is cleared and the window reloads. Clicks Link Enclavis, and types the six digits the browser shows.",
    see: "The browser opens app.enclavis.io with the pairing link. After the six digits the window is the companion: Linked to Enclavis, This computer Ready or what stops it, Open Enclavis, Unlink, Show full Connect. The linked web reads connections.snapshot with no Claude Code models yet. Light and dark.",
    run: async (ctx, state) => {
      const { browser } = state;
      await browser.evaluate(`localStorage.removeItem("connect.setup.own")`);
      await browser.send("Page.reload");
      await browser.see("Use Connect on its own", { name: "no-link-first-again" });
      await browser.click("Link Enclavis");
      state.tab = await tabOf(ctx, (each) => each.url.startsWith(site));
      const code = await waitFor(state.tab, "window.code", (value) => /^\d{6}$/.test(value ?? ""));
      if (!/^\d{6}$/.test(code ?? "")) fail("The web showed no six digits.", ctx.save("opened.txt", state.opened.join("\n").replace(/(p%3D|p=).*/g, "$1<code>")));
      await browser.click("Type the six digits your browser shows");
      await browser.evaluate(`document.getElementById("phone-digits").select()`);
      await browser.send("Input.insertText", { text: code });
      await browser.click("Confirm");
      const shown = await browser.see("Show full Connect", { name: "no-companion" });
      const paired = await waitFor(state.tab, "window.paired", (value) => value !== undefined);
      const linked = paired === "paired" ? await state.tab("window.connect()") : "not tried";
      const snapshot = await state.tab(`control("connections.snapshot", "query", {})`);
      const saved = ctx.save("companion.txt", shown);
      const web = ctx.save("web-before.json", JSON.stringify({ paired, linked, snapshot: snapshot?.status, harnessModels: models(snapshot) }, null, 2));
      if (!/Linked to/.test(shown) || !/Open Enclavis/.test(shown) || !/Unlink/.test(shown) || shown.includes(linkSay)) fail("The linked window is not the companion.", saved, await browser.shot("companion-wrong"));
      if (linked !== "linked" || snapshot?.status !== 200 || models(snapshot) !== null) fail("The linked web did not read Connect, or read Claude Code models before any sign in.", web);
      return [saved, web, ...await both(browser, "companion")];
    },
  },
  {
    user: "Clicks Show full Connect.",
    see: "The full Connect first run with its model cards. The Anthropic card says Sign in with Claude.",
    run: async (ctx, state) => {
      const { browser } = state;
      await browser.click("Show full Connect");
      const shown = await browser.see("Skip for now", { name: "no-full" });
      const card = await browser.evaluate(`[...document.querySelectorAll(".tile")].map((tile) => tile.innerText.replace(/\\n+/g, " | ")).find((said) => said.startsWith("Anthropic")) ?? ""`);
      const saved = ctx.save("full.txt", `${shown}\n--- Anthropic card: ${card}\n`);
      if (card !== "Anthropic | Sign in with Claude") fail("The Anthropic card does not offer Sign in with Claude.", saved, await browser.shot("no-claude-card"));
      await browser.evaluate(`[...document.querySelectorAll(".tile")].find((tile) => tile.innerText.startsWith("Anthropic"))?.scrollIntoView({ block: "center" })`);
      return [saved, ...await both(browser, "full-connect")];
    },
  },
  {
    user: "Clicks the Anthropic card.",
    see: "The sheet offers Sign in with Claude next to API key, and says: Your Claude Pro or Max plan, through Claude Code. Claude Code agents use it. Other apps through Connect need an API key. Light and dark.",
    run: async (ctx, state) => {
      const { browser } = state;
      await browser.click("Sign in with Claude");
      const shown = await browser.see(plan, { name: "no-plan-note" });
      const saved = ctx.save("sheet.txt", shown);
      if (!shown.includes("Other apps through Connect need an API key.") || !shown.includes("API key")) fail("The sheet does not say what the plan covers.", saved);
      return [saved, ...await both(browser, "claude-sheet")];
    },
  },
  {
    user: "Clicks Sign in with Claude in the sheet.",
    see: "Connect runs claude auth login --claudeai. Its Claude sign in page opens in a new tab, and the sheet asks for the code from Claude.",
    run: async (ctx, state) => {
      const { browser } = state;
      const before = state.opened.length;
      await browser.click("Sign in with Claude");
      const shown = await browser.see("Code from Claude", { name: "no-code-ask", timeoutMs: 40_000 });
      for (let tries = 0; tries < 30 && !state.opened.slice(before).some((url) => claudePages.test(url)); tries += 1) await pause(300);
      const page = state.opened.slice(before).find((url) => claudePages.test(url));
      const saved = ctx.save("claude-link.txt", `${shown}\n--- opened: ${page ?? "nothing"}\n`);
      if (page === undefined || !page.startsWith("https://claude.ai/oauth/authorize?")) fail("Connect did not open the Claude sign in page Claude Code gave it.", saved, await browser.shot("no-claude-page"));
      return [saved, ...await both(browser, "claude-link")];
    },
  },
  {
    user: "Pastes the code from Claude and clicks Finish.",
    see: "Claude Code is signed in with your Claude plan. Claude Code agents can use Claude models now. The linked web's connections.snapshot now lists Claude Code with opus, sonnet and haiku.",
    run: async (ctx, state) => {
      const { browser } = state;
      await browser.evaluate(`document.getElementById("claude-code").focus()`);
      await browser.send("Input.insertText", { text: "stand-in-code" });
      await browser.click("Finish");
      const shown = await browser.see("Claude Code is signed in with your Claude plan.", { name: "not-signed-in", timeoutMs: 40_000 });
      const shot = await browser.shot("claude-signed-in");
      const snapshot = await state.tab(`control("connections.snapshot", "query", {})`);
      const listed = models(snapshot);
      const web = ctx.save("web-after.json", JSON.stringify({ snapshot: snapshot?.status, harnessModels: listed }, null, 2));
      const pair = Array.isArray(listed) ? listed.find((each) => each.agentId === "claude-code") : undefined;
      if (pair?.harness !== "Claude Code" || pair.models.join() !== "opus,sonnet,haiku") fail("The linked web does not see Claude Code and its models.", web);
      await browser.click("Done");
      return [ctx.save("signed-in.txt", shown), shot, web];
    },
  },
  {
    user: "Opens the window afresh, so the companion shows again, clicks Unlink and confirms.",
    see: "Connect lists no live Enclavis web, and the window offers Link Enclavis again.",
    run: async (ctx, state) => {
      const { browser } = state;
      await browser.evaluate(`sessionStorage.removeItem("connect.companion.full")`);
      await browser.send("Page.reload");
      await browser.see("Show full Connect", { name: "no-companion-again" });
      await browser.click("Unlink");
      await browser.see("Unlink Enclavis?", { name: "no-unlink-ask" });
      const ask = await browser.shot("unlink-ask");
      await browser.click("Unlink");
      const shown = await browser.see(/Use Connect on its own|Harnesses/, { name: "not-unlinked" });
      const listed = await ctx.check("devices-after-unlink", "enclavis-connect devices list");
      const live = JSON.parse(listed.out).devices.filter((each) => each.name === "Enclavis web" && !each.removedAt);
      const saved = ctx.save("unlinked.txt", shown);
      if (live.length !== 0 || shown.includes("Show full Connect")) fail("Unlink left the Enclavis web linked.", saved, listed.path);
      return [saved, listed.path, ask, await browser.shot("unlinked")];
    },
  },
  {
    user: "Uses Connect on its own and opens the list of all model providers.",
    see: "The providers catalogue: Anthropic, OpenAI, OpenRouter and Any OpenAI compatible endpoint, each with its logo and how it signs in. Light and dark.",
    run: async (ctx, state) => {
      const { browser } = state;
      if ((await browser.text()).includes("Use Connect on its own")) await browser.click("Use Connect on its own");
      if ((await browser.text()).includes("Browse all providers")) await browser.click("Browse all providers");
      else { await browser.click("Models"); await browser.click("Add provider"); }
      const shown = await browser.see("OpenRouter", { name: "no-catalogue" });
      const saved = ctx.save("catalogue.txt", shown);
      if (!["Anthropic", "OpenAI", "Any OpenAI compatible endpoint"].every((name) => shown.includes(name))) fail("The providers catalogue is missing providers.", saved);
      return [saved, ...await both(browser, "models-catalogue")];
    },
  },
];
