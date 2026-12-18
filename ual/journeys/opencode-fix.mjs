// OpenCode's background service turns Connect's plugin off and keeps it off, as it did on 2026-12-13. Connect sees
// it, Home shows a Fix card, and Fix brings chats back with no restart by hand. The fault: OpenCode cannot read the
// plugin folder when it loads the plugin in a project, then can again. OpenCode 2.5 watches that folder and loads
// the plugin again by itself, and then Connect shows nothing. A service whose file watch is off, with OpenCode's own
// OPENCODE_DISABLE_FILEWATCHER=1, never loads it again there: that is the service Fix repairs. Control: the same
// Connect with its harness watch off shows no card.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fail, freePort } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";
import { openWindow } from "../lib/browser.mjs";

export const title = "Fix a harness that stopped using Connect";
export const needs = ["opencode"];

const connectModel = "enclavis-connect/echo";
const card = "OpenCode stopped using Connect";
const grantError = "This request carried no live Connect grant.";
const ask = `opencode run -m ${connectModel} "Reply with the single word ok"`;
const plugins = (ctx) => join(ctx.home, ".config/opencode/plugins");
const log = (ctx) => join(ctx.home, ".local/share/opencode/log/opencode.log");
const pluginLines = (ctx) => existsSync(log(ctx)) ? readFileSync(log(ctx), "utf8").split("\n").filter((line) => line.includes("enclavis-connect") && /plugin"/.test(line)) : [];
const failures = (ctx) => pluginLines(ctx).filter((line) => /failed to (load|restore) plugin|deactivat/.test(line));
const loadedAfterFailure = (ctx) => pluginLines(ctx).slice(pluginLines(ctx).findLastIndex((line) => failures(ctx).includes(line)) + 1).some((line) => /"loading plugin"/.test(line));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const project = (ctx, name) => {
  const folder = join(ctx.home, name);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  execFileSync("/usr/bin/git", ["init", "-q"], { cwd: folder, env: { HOME: ctx.home, PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1" }, stdio: "ignore" });
  return folder;
};
const status = async (ctx, state) => (await ctx.check(`service-status-${Date.now()}`, "opencode service status", [], { cwd: state.folder, code: "any" }));
const summary = async (ctx, name) => {
  const read = await ctx.check(name, "enclavis-connect control product.status query '{}' --json", "\"agentAccess\"");
  return { path: read.path, failing: read.out.includes("\"harness_failing\"") };
};
/** Connect stops, and OpenCode cannot read its plugin folder for one chat in the project. Then the folder reads again. */
const breakPlugin = async (ctx, state, name) => {
  await ctx.stopConnect();
  const before = failures(ctx).length;
  chmodSync(plugins(ctx), 0o400);
  const broken = await ctx.check(name, ask, [], { cwd: state.folder, code: "any" });
  chmodSync(plugins(ctx), 0o700);
  const lines = ctx.save(`${name}-failure-lines.txt`, `${failures(ctx).join("\n")}\n`);
  if (failures(ctx).length === before) fail("OpenCode's service logged no plugin failure, so the fault did not happen.", broken.path, lines);
  return [broken.path, lines];
};
const restartConnect = async (ctx, watch) => {
  await ctx.stopConnect();
  if (watch) delete ctx.env.ENCLAVIS_CONNECT_HARNESS_WATCH; else ctx.env.ENCLAVIS_CONNECT_HARNESS_WATCH = "off";
  await ctx.start();
};

export const steps = [
  {
    setup: "Connect has a model and the Team notes tool service. OpenCode 2 is attached. OpenCode's own background service is on, on a port of its own in the scratch home.",
    run: async (ctx, state) => {
      const version = await ctx.type("opencode --version");
      if (!/(?:^|\sv?)(?:[2-9]|\d{2,})\.\d+\.\d+/.test(version.out.trim())) fail(`This journey needs OpenCode 2, which has a background service. This is ${version.out.trim()}. Name OpenCode 2 with UAL_OPENCODE.`);
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      const paths = [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "opencode")];
      writeFileSync(join(ctx.home, ".config/opencode/service.json"), `${JSON.stringify({ port: await freePort() })}\n`);
      ctx.onStop(async () => { chmodSync(plugins(ctx), 0o700); await ctx.type("opencode service stop"); });
      state.folder = project(ctx, "broken-project");
      state.plugin = readFileSync(join(plugins(ctx), "enclavis-connect.js"), "utf8");
      const started = await ctx.check("service-start", "opencode service start", [/^http:\/\/127\.0\.0\.1:\d+/m]);
      return [...paths, started.path];
    },
  },
  {
    setup: "The plugin folder fault, with the service as it ships. OpenCode loads the plugin again by itself once the folder reads again. Connect starts with its harness watch on, then once more, so no call from OpenCode reached the Connect that runs now.",
    run: async (ctx, state) => {
      const paths = await breakPlugin(ctx, state, "chat-folder-unreadable-watched");
      for (let i = 0; i < 40 && !loadedAfterFailure(ctx); i += 1) await pause(500);
      const lines = ctx.save("plugin-lines-reloaded.txt", `${pluginLines(ctx).join("\n")}\n`);
      if (!loadedAfterFailure(ctx)) fail("OpenCode did not load the plugin again by itself.", lines);
      await restartConnect(ctx, true);
      // The plugin OpenCode loaded again asks Connect for its model list as soon as Connect answers; that call ends the
      // signal by itself, so Connect starts once more and only OpenCode's log can say the plugin is back.
      await pause(10_000);
      await restartConnect(ctx, true);
      state.calls = state.fixtures.model.calls.length;
      return [...paths, lines];
    },
  },
  {
    user: "Opens the Connect window on Home, before any chat.",
    see: `No "${card}" card. Connect's status does not say OpenCode is failing.`,
    run: async (ctx, state) => {
      const link = await openWindow(ctx, state);
      await state.browser.see("Harnesses", { name: "reloaded-window" });
      await pause(5_000);
      const shot = await state.browser.shot("reloaded-no-card");
      const read = await summary(ctx, "reloaded-status");
      if ((await state.browser.text()).includes(card)) fail("Home shows the card after OpenCode loaded the plugin again.", shot);
      if (read.failing) fail("Connect's status says OpenCode is failing after OpenCode loaded the plugin again.", read.path);
      if (state.fixtures.model.calls.length !== state.calls) fail("A chat reached Connect's model, so this did not read the log alone.", read.path);
      return [link, shot, read.path];
    },
  },
  {
    setup: "OpenCode's service starts again with its file watch off. The same plugin folder fault in the project. Connect starts with its harness watch off.",
    run: async (ctx, state) => {
      const stopped = await ctx.check("service-stop-watched", "opencode service stop", [], { code: "any" });
      const started = await ctx.check("service-start-unwatched", "OPENCODE_DISABLE_FILEWATCHER=1 opencode service start", [/^http:\/\/127\.0\.0\.1:\d+/m]);
      const paths = await breakPlugin(ctx, state, "chat-folder-unreadable");
      await pause(5_000);
      if (loadedAfterFailure(ctx)) fail("OpenCode loaded the plugin again with its file watch off.", ctx.save("plugin-lines-unwatched.txt", `${pluginLines(ctx).join("\n")}\n`));
      await restartConnect(ctx, false);
      return [stopped.path, started.path, ...paths];
    },
  },
  {
    user: `In that project, types: ${ask}`,
    see: `The chat fails with "${grantError}", and no call reaches Connect's model. OpenCode's service still runs, and the plugin file is the one Connect wrote.`,
    run: async (ctx, state) => {
      const before = state.fixtures.model.calls.length;
      const asked = await ctx.check("chat-plugin-off", ask, [grantError], { cwd: state.folder, code: "any" });
      if (/^ok\s*$/m.test(asked.out)) fail("OpenCode answered ok, so its service did not keep the plugin off.", asked.path);
      if (state.fixtures.model.calls.length !== before) fail("A call reached Connect's model with the plugin off.", asked.path);
      const running = await status(ctx, state);
      if (!/^https?:\/\//m.test(running.out)) fail("OpenCode's service is not running.", running.path);
      if (readFileSync(join(plugins(ctx), "enclavis-connect.js"), "utf8") !== state.plugin) fail("The plugin file changed, so this is not the fault the journey tests.", asked.path);
      return [asked.path, running.path];
    },
  },
  {
    user: "Control: with Connect's harness watch off, opens the Connect window on Home.",
    see: `No "${card}" card. Connect's status does not say OpenCode is failing.`,
    run: async (ctx, state) => {
      const link = await openWindow(ctx, state);
      await state.browser.see("Harnesses", { name: "control-window" });
      await pause(5_000);
      const shot = await state.browser.shot("control-no-card");
      const read = await summary(ctx, "control-status");
      if ((await state.browser.text()).includes(card)) fail("Home shows the card with the watch off.", shot);
      if (read.failing) fail("Connect's status says OpenCode is failing with the watch off.", read.path);
      return [link, shot, read.path];
    },
  },
  {
    setup: "Connect starts again with its harness watch on, as it ships.",
    run: async (ctx) => { await restartConnect(ctx, true); return ctx.save("watch-on.txt", "ENCLAVIS_CONNECT_HARNESS_WATCH unset\n"); },
  },
  {
    user: "Opens the Connect window on Home.",
    see: `A "${card}" card says OpenCode's background service turned off Connect's plugin, with a Fix button. Harnesses shows OpenCode as Needs attention. Connect's status says OpenCode needs repair because it is failing.`,
    run: async (ctx, state) => {
      const link = await openWindow(ctx, state);
      await state.browser.see(card, { timeoutMs: 30_000, name: "no-fix-card" });
      await state.browser.see("OpenCode's background service turned off Connect's plugin.", { name: "no-cause" });
      const shot = await state.browser.shot("fix-card");
      await state.browser.click("Harnesses");
      await state.browser.see("Needs attention", { name: "no-row-needs-attention" });
      const row = await state.browser.shot("harness-row");
      await state.browser.click("Home");
      await state.browser.see(card, { name: "no-card-back-home" });
      const read = await summary(ctx, "watch-status");
      if (!read.failing) fail("Connect's status does not say OpenCode is failing.", read.path);
      return [link, shot, row, read.path];
    },
  },
  {
    user: "Clicks Fix, then Repair OpenCode in the dialog, and waits.",
    see: "The repair steps run. The write step says OpenCode's background service stopped. \"Repaired. 6 of 6 steps done\". The card is gone.",
    run: async (ctx, state) => {
      await state.browser.click("Fix");
      await state.browser.see("Repair OpenCode", { name: "no-repair-dialog" });
      await state.browser.click("Repair OpenCode");
      await state.browser.see("Repaired. 6 of 6 steps done", { timeoutMs: 240_000, name: "not-repaired" });
      await state.browser.see("background service stopped", { name: "no-service-stop" });
      const shot = await state.browser.shot("fixed");
      await state.browser.click("Done");
      const running = await status(ctx, state);
      if (/^https?:\/\//m.test(running.out)) fail("OpenCode's old service still runs after Fix.", running.path);
      await state.browser.go((await ctx.check("window-link-after", "enclavis-connect link", "This link opens Connect once")).out.trim().split("\n").at(-1));
      await state.browser.see("Harnesses", { name: "window-after-fix" });
      await pause(5_000);
      const after = await state.browser.shot("home-after-fix");
      if ((await state.browser.text()).includes(card)) fail("Home still shows the card after Fix.", after);
      return [shot, running.path, after];
    },
  },
  {
    user: `In the same project, types: ${ask}`,
    see: "OpenCode answers ok through Connect's model. Nobody restarted OpenCode by hand.",
    run: async (ctx, state) => {
      const before = state.fixtures.model.calls.length;
      const asked = await ctx.check("chat-after-fix", ask, [/^ok\s*$/m], { cwd: state.folder, timeoutMs: 180_000 });
      if (state.fixtures.model.calls.length === before) fail("OpenCode answered, but no call reached Connect's model.", asked.path);
      return [asked.path, ctx.save("plugin-lines.txt", `${pluginLines(ctx).join("\n")}\n`)];
    },
  },
];
