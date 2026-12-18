// An OpenCode window that was open before its pass changed keeps sending the old pass, and Connect refuses it. OpenCode
// 2 loads Connect's new plugin by itself when it watches files, so the window here runs with OpenCode's own
// OPENCODE_DISABLE_FILEWATCHER=1, as on a Mac where OpenCode's file watch is off or failed. One
// refused ask is not enough for a card: a refusal that clears at once is normal. Refusals that go on for a while are,
// and Home shows the same Fix card as a harness whose own service turned Connect off. When the owner opens that window
// again, its next ask works and the card goes by itself. The open window is a real `opencode serve`, asked with
// `opencode run --server`, as OpenCode's own app does.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fail, freePort } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";
import { openWindow } from "../lib/browser.mjs";

export const title = "A harness that Connect keeps refusing";
export const needs = ["opencode"];

const card = "OpenCode stopped using Connect";
const cause = "Connect refused OpenCode again and again.";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ask = (state) => `opencode run --server ${state.server} -m enclavis-connect/echo "Reply with the single word ok"`;
const refusals = (ctx) => readFileSync(join(ctx.dir, "daemon.log"), "utf8").split("\n").filter((line) => line.includes("\"harness_refused\""));

/** Starts OpenCode's own server, as its app does, and waits until it answers. */
const openOpenCode = async (ctx, state) => {
  const port = await freePort();
  // The server asks every client for this password, and the lines typed below send it.
  ctx.env.OPENCODE_PASSWORD ??= randomBytes(24).toString("base64url");
  state.window = ctx.spawn("/usr/bin/env", ["OPENCODE_DISABLE_FILEWATCHER=1", join(ctx.bin, "opencode"), "serve", "--hostname", "127.0.0.1", "--port", String(port)], { log: join(ctx.dir, `opencode-serve-${port}.log`) });
  state.server = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i += 1) {
    if (await fetch(state.server).then(() => true, () => false)) return ctx.save(`opencode-open-${port}.txt`, `OPENCODE_DISABLE_FILEWATCHER=1 opencode serve --hostname 127.0.0.1 --port ${port}\n`);
    await pause(250);
  }
  fail("OpenCode's server did not start.", join(ctx.dir, `opencode-serve-${port}.log`));
};
const quitOpenCode = async (state) => {
  const ended = new Promise((resolve) => state.window.once("exit", resolve));
  state.window.kill("SIGTERM");
  await ended;
};
const status = async (ctx, name) => {
  const read = await ctx.check(name, "enclavis-connect control product.status query '{}' --json", "\"agentAccess\"");
  return { path: read.path, failing: read.out.includes("\"harness_failing\"") };
};
const askFails = async (ctx, state, name) => {
  const before = state.fixtures.model.calls.length;
  const asked = await ctx.check(name, ask(state), [], { code: "any", timeoutMs: 120_000 });
  if (/^ok\s*$/m.test(asked.out)) fail("The open window answered ok with its old pass.", asked.path);
  if (state.fixtures.model.calls.length !== before) fail("A call with the old pass reached Connect's model.", asked.path);
  return asked.path;
};
const homeShows = async (ctx, state, name) => {
  const link = await openWindow(ctx, state);
  await state.browser.see("Harnesses", { name: `${name}-window` });
  await pause(5_000);
  return { link, shot: await state.browser.shot(name), text: await state.browser.text() };
};

export const steps = [
  {
    setup: "Connect has a model and the Team notes tool service. OpenCode is attached. An OpenCode window is open: OpenCode's own server, in the scratch home.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      return [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "opencode"), await openOpenCode(ctx, state)];
    },
  },
  {
    user: "Asks the open OpenCode window: Reply with the single word ok",
    see: "OpenCode answers ok through Connect's model.",
    run: async (ctx, state) => (await ctx.check("ask-before", ask(state), [/^ok\s*$/m], { timeoutMs: 180_000 })).path,
  },
  {
    user: "From the terminal: makes a new pass for OpenCode, a repair with newPass, and commits it with --confirm.",
    see: "The result says applied, and that an OpenCode that is running must restart.",
    run: async (ctx) => {
      const repair = await ctx.change("new-pass", "agents.attach", { kind: "repair", agentId: "opencode", newPass: true }, { timeoutMs: 300_000 });
      if (repair.result.status !== "applied") fail(`The new pass was not applied: ${repair.result.reason ?? repair.result.status}.`, repair.paths);
      if (repair.result.runningHarness !== "restart_required") fail("The result does not say a running OpenCode must restart.", repair.paths);
      return repair.paths;
    },
  },
  {
    user: "Control: asks the window that is still open once, then opens the Connect window on Home at once.",
    see: `The ask fails, and Connect refused it. One refused ask is not enough: no "${card}" card, and Connect's status does not say OpenCode is failing.`,
    run: async (ctx, state) => {
      const asked = await askFails(ctx, state, "ask-once");
      const lines = ctx.save("refusals-once.txt", `${refusals(ctx).join("\n")}\n`);
      if (refusals(ctx).length === 0) fail("Connect logged no refusal for OpenCode, so the old pass was not seen.", asked, lines);
      const read = await status(ctx, "status-once");
      const home = await homeShows(ctx, state, "home-once");
      if (read.failing) fail("Connect's status says OpenCode is failing after one refused ask.", read.path);
      if (home.text.includes(card)) fail("Home shows the card after one refused ask.", home.shot);
      return [asked, lines, read.path, home.link, home.shot];
    },
  },
  {
    user: "Half a minute later, asks the same open window again.",
    see: `The ask fails again. Home shows a "${card}" card that says "${cause}" with a Fix button. Connect's status says OpenCode needs repair because it is failing.`,
    run: async (ctx, state) => {
      await pause(35_000);
      const asked = await askFails(ctx, state, "ask-again");
      const lines = ctx.save("refusals-again.txt", `${refusals(ctx).join("\n")}\n`);
      const link = await openWindow(ctx, state);
      await state.browser.see(card, { timeoutMs: 30_000, name: "no-card" });
      await state.browser.see(cause, { name: "no-cause" });
      const shot = await state.browser.shot("card");
      const read = await status(ctx, "status-again");
      if (!read.failing) fail("Connect's status does not say OpenCode is failing.", read.path);
      return [asked, lines, link, shot, read.path];
    },
  },
  {
    user: "Quits the open OpenCode window, opens it again and asks: Reply with the single word ok. Then opens the Connect window on Home.",
    see: `OpenCode answers ok through Connect's model. The "${card}" card is gone with no Fix, and Connect's status no longer says OpenCode is failing.`,
    run: async (ctx, state) => {
      await quitOpenCode(state);
      const opened = await openOpenCode(ctx, state);
      const before = state.fixtures.model.calls.length;
      const asked = await ctx.check("ask-after-reopen", ask(state), [/^ok\s*$/m], { timeoutMs: 180_000 });
      if (state.fixtures.model.calls.length === before) fail("OpenCode answered, but no call reached Connect's model.", asked.path);
      const home = await homeShows(ctx, state, "home-healed");
      const read = await status(ctx, "status-healed");
      if (home.text.includes(card)) fail("Home still shows the card after OpenCode worked again.", home.shot);
      if (read.failing) fail("Connect's status still says OpenCode is failing after it worked again.", read.path);
      return [opened, asked.path, home.link, home.shot, read.path];
    },
  },
];
