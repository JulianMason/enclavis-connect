// Logins from browsers: Connect finds the logins Chrome keeps, imports them, then keeps them in
// step. A login saved in Chrome shows in Connect with no press; a changed password reaches the vault.
import { randomBytes } from "node:crypto";
import { readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fail } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";
import { openWindow } from "../lib/browser.mjs";
import { openPersonalChrome } from "../lib/chrome-logins.mjs";

export const title = "Logins from browsers";
export const needs = ["opencode"];

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A loopback site that takes a login as a bearer. It records which password came, never the value. */
const startSite = () => new Promise((resolve) => {
  const site = { passwords: { first: randomBytes(12).toString("hex"), changed: randomBytes(12).toString("hex") }, seen: [] };
  const server = createServer((request, response) => {
    const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
    const which = Object.entries(site.passwords).find(([, value]) => value === bearer)?.[0] ?? (bearer === undefined ? "none" : "other");
    site.seen.push(which);
    response.writeHead(which === "changed" ? 200 : 401, { "content-type": "application/json" });
    response.end(JSON.stringify(which === "changed" ? { user: "ada", password: "current" } : { error: "not signed in" }));
  });
  server.listen(0, "127.0.0.1", () => {
    site.origin = `http://127.0.0.1:${server.address().port}`;
    site.stop = () => new Promise((done) => server.close(done));
    resolve(site);
  });
});

const activity = async (ctx, name, wants, { timeoutMs = 30_000 } = {}) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const typed = await ctx.type("enclavis-connect log --limit 30");
    const text = typed.out + typed.err;
    if ([wants].flat().every((want) => want instanceof RegExp ? want.test(text) : text.includes(want))) return ctx.save(`${name}.txt`, `$ enclavis-connect log --limit 30\n${text}`);
    if (Date.now() > deadline) fail(`Activity did not show: ${[wants].flat().join(" and ")}`, ctx.save(`${name}-missing.txt`, `$ enclavis-connect log --limit 30\n${text}`));
    await pause(1_000);
  }
};

const savedTitles = async (browser) => browser.evaluate(`[...document.querySelectorAll(".panel.logins section")].find((section) => section.querySelector("h2")?.innerText === "Saved logins")?.innerText ?? ""`);
const waitSaved = async (state, name, test, { timeoutMs = 30_000 } = {}) => {
  const deadline = Date.now() + timeoutMs;
  for (let shown = await savedTitles(state.browser); ; shown = await savedTitles(state.browser)) {
    if (test(shown)) return state.browser.shot(name);
    if (Date.now() > deadline) fail(`Saved logins did not change as expected: ${name}`, await state.browser.shot(`${name}-missing`));
    await pause(500);
  }
};

export const steps = [
  {
    setup: "The person's Chrome, in the scratch HOME, keeps two saved logins: example.com and a loopback site that takes the login as a bearer. OpenCode is attached to Connect.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      state.site = await startSite();
      ctx.onStop(() => state.site.stop());
      const evidence = [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "opencode")];
      state.chrome = await openPersonalChrome(ctx);
      await state.chrome.save("https://example.com/login", "ada", randomBytes(12).toString("hex"));
      await state.chrome.save(`${state.site.origin}/login`, "ada", state.site.passwords.first);
      const listed = await state.chrome.list();
      if (listed.length !== 2) fail(`Chrome kept ${listed.length} logins, not 2.`);
      return [...evidence, ctx.save("chrome-saved.txt", `${JSON.stringify(listed.map((item) => ({ user: item.username, site: item.affiliatedDomains?.[0]?.name })), null, 2)}\n`)];
    },
  },
  {
    user: "Types: enclavis-connect logins create --confirm, then enclavis-connect logins unlock --confirm",
    see: "Logins is set up and unlocked.",
    run: async (ctx) => {
      const typed = await ctx.type("enclavis-connect logins create --confirm", { timeoutMs: 300_000 });
      // The recovery kit is the vault's own secret: the evidence keeps only that it came.
      const answer = (() => { try { return JSON.parse(typed.out); } catch { return {}; } })();
      const made = { path: ctx.save("logins-create.txt", `$ ${typed.line}\nexit ${typed.code}\n${JSON.stringify({ ...answer, recoveryKit: answer.recoveryKit ? "[shown once, not kept here]" : undefined }, null, 2)}\n--- stderr\n${typed.err}`) };
      if (typed.code !== 0 || !answer.recoveryKit) fail("Logins was not set up.", made.path);
      const opened = await ctx.check("logins-unlock", "enclavis-connect logins unlock --confirm", "\"state\": \"unlocked\"");
      return [made.path, opened.path];
    },
  },
  {
    user: "Opens the Connect window from enclavis-connect link, goes to Logins and presses Find my logins.",
    see: "Chrome, with its profile name, shows with the Chrome logo, \"2 logins\", and a tick.",
    run: async (ctx, state) => {
      const link = await openWindow(ctx, state);
      await state.browser.click("Logins");
      await state.browser.see("Find my logins", { name: "no-find" });
      await state.browser.click("Find my logins");
      const shown = await state.browser.see(/Chrome, .+ profile\s*\n?\s*2 logins/, { name: "no-chrome-row", timeoutMs: 30_000 });
      state.profileLabel = /(Chrome, .+ profile)/.exec(shown)[1];
      const tick = await state.browser.evaluate(`document.querySelector('[aria-label="Import ${state.profileLabel}"]')?.getAttribute("data-state")`);
      const logo = await state.browser.evaluate(`!!document.querySelector('.logins-sources .logo[style*="googlechrome.svg"], .logins-sources [style*="googlechrome.svg"]')`);
      const shot = await state.browser.shot("found-chrome");
      if (tick !== "checked") fail(`The Chrome row was not ticked: ${tick}.`, shot);
      if (!logo) fail("The Chrome row has no Chrome logo.", shot);
      return [link, shot];
    },
  },
  {
    user: "Imports the ticked profile. On a headless Connect the person types: enclavis-connect logins import-from <profile> --confirm",
    see: "Imported 2 logins, skipped 0 duplicates. With no press, the window shows \"2 logins. Kept in sync.\" and lists both sites. No copy of the browser file is left.",
    run: async (ctx, state) => {
      const found = await ctx.check("logins-find", "enclavis-connect logins find", "\"sources\"");
      state.source = JSON.parse(found.out).sources.find((source) => source.label === state.profileLabel);
      if (!state.source) fail(`Find did not list ${state.profileLabel}.`, found.path);
      const ran = await ctx.check("logins-import", `enclavis-connect logins import-from '${state.source.id}' --confirm`, [/"logins": 2,/, /"duplicates": 0/]);
      await state.browser.see("2 logins. Kept in sync.", { name: "no-kept-in-sync" });
      const shot = await waitSaved(state, "imported", (text) => text.includes("example.com") && text.includes("127.0.0.1"));
      const scan = join(ctx.data, "logins", "scan");
      const left = (() => { try { return readdirSync(scan); } catch { return []; } })();
      const scanned = ctx.save("scan-folder.txt", `${scan}\n${left.length} entries\n`);
      if (left.length !== 0) fail("A copy of the browser file was left behind.", scanned);
      return [found.path, ran.path, shot, scanned];
    },
  },
  {
    user: "Imports the same profile again.",
    see: "Imported 0 logins, skipped 2 duplicates.",
    run: async (ctx, state) => (await ctx.check("logins-import-again", `enclavis-connect logins import-from '${state.source.id}' --confirm`, [/"logins": 0,/, /"duplicates": 2/])).path,
  },
  {
    user: "Saves a new login in Chrome for new.example.net, and presses nothing in Connect.",
    see: "new.example.net shows in Connect's saved logins. Activity says \"Added 1 login from Chrome: new.example.net\".",
    run: async (ctx, state) => {
      await state.chrome.save("https://new.example.net/signup", "nia", randomBytes(12).toString("hex"));
      const shot = await waitSaved(state, "synced-new", (text) => text.includes("new.example.net"));
      return [shot, await activity(ctx, "activity-added", "Added 1 login from Chrome: new.example.net")];
    },
  },
  {
    user: "Changes the loopback site's password in Chrome.",
    see: "Activity says \"Updated 1 login from Chrome: 127.0.0.1\".",
    run: async (ctx, state) => {
      await state.chrome.change(`${state.site.origin}/login`, "ada", state.site.passwords.changed);
      return activity(ctx, "activity-updated", "Updated 1 login from Chrome: 127.0.0.1");
    },
  },
  {
    user: "Lets logins run without asking (enclavis-connect logins allow-all on --confirm). OpenCode then runs a program through the connect command line that calls Use a login for 127.0.0.1.",
    see: "The site gets the changed password and answers 200. The answer shows the site's reply, never the password.",
    run: async (ctx, state) => {
      const allowed = await ctx.check("allow-all", "enclavis-connect logins allow-all on --confirm", "\"allowAll\": true");
      const search = await ctx.check("find-use-login", "connect search login --as opencode", "Use a login");
      const path = JSON.parse(search.out).find((tool) => /use_login|use a login/i.test(`${tool.path} ${tool.name ?? ""} ${tool.description ?? ""}`) && !/save/i.test(tool.path))?.path;
      if (!path) fail("connect search did not list Use a login.", search.path);
      // OpenCode sees Connect's code surface, where a tool call runs inside one execute program.
      writeFileSync(join(ctx.work, "use-login.js"), `return await catalogue.invoke({ path: ${JSON.stringify(path)}, input: ${JSON.stringify({ login: "127.0.0.1", url: `${state.site.origin}/me` })} });\n`);
      const call = await ctx.check("use-login", "connect execute use-login.js --as opencode", [/\\*"status\\*": ?200/, "current"], { code: "any" });
      const seen = ctx.save("site-saw.txt", `${state.site.seen.join("\n")}\n`);
      if (state.site.seen.at(-1) !== "changed") fail(`The site did not get the changed password. It got: ${state.site.seen.at(-1) ?? "no call"}.`, seen, call.path);
      if (Object.values(state.site.passwords).some((value) => call.out.includes(value) || call.err.includes(value))) fail("The answer showed a password.", call.path);
      return [allowed.path, search.path, call.path, seen];
    },
  },
  {
    user: "Removes the example.com login in Chrome.",
    see: "Activity first says \"Chrome no longer has the login for example.com\". Then example.com leaves Connect's saved logins.",
    run: async (ctx, state) => {
      await state.chrome.remove("https://example.com", "ada");
      const said = await activity(ctx, "activity-removed", "Chrome no longer has the login for example.com. Connect moved it to deleted items in Logins.");
      const shot = await waitSaved(state, "synced-removed", (text) => text.includes("new.example.net") && !/^example\.com$/m.test(text));
      return [said, shot];
    },
  },
  {
    user: "Types: enclavis-connect log",
    see: "Activity names each read and the import, by You, with counts and sites only.",
    run: async (ctx, state) => {
      const path = await activity(ctx, "activity", [`Read 2 logins from ${state.profileLabel}.`, `Imported 2 logins from ${state.profileLabel}. Skipped 0 duplicates.`]);
      const text = (await ctx.type("enclavis-connect log --limit 60")).out;
      if (Object.values(state.site.passwords).some((value) => text.includes(value))) fail("Activity showed a password.", path);
      return path;
    },
  },
];
