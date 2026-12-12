// Phone held asks: while the phone remote is on, Claude Code's own ask is held for the phone. The
// owner sees it as the waiting dot on that session's one row in the phone's list, allows it once with
// the passkey or denies it there, and both show in Activity. With the phone remote off, the ask goes
// back to Claude Code's own prompt at once. Claude Code is never run: ual/lib/claude-hook.mjs feeds
// its hook, and ual/lib/sessions.mjs writes the session's transcript. No model runs.
import { bash, behavior, hook, saved, session } from "../lib/claude-hook.mjs";
import { both, home, pause, phoneSteps, rows, signs } from "../lib/phone.mjs";
import { fail } from "../lib/scratch.mjs";
import { claudeCodeSession } from "../lib/sessions.mjs";

const named = "Tidy the work folder";

export const title = "Phone held asks";
export const needs = ["opencode"];

/** What Connect holds for the owner now, from the owner terminal. */
const waitingNow = async (ctx, name) => {
  const typed = await ctx.type("enclavis-connect waiting");
  return { items: JSON.parse(typed.out || "[]"), path: ctx.save(`waiting-${name}.txt`, `$ enclavis-connect waiting\nexit ${typed.code}\n${typed.out}${typed.err}`) };
};
/** Starts Claude Code's ask and waits until Connect holds it for the phone. */
const heldAsk = async (ctx, state, words) => {
  const ask = { hook_event_name: "PermissionRequest", ...bash(words) };
  const asking = hook(ctx, ask);
  for (let tries = 0; tries < 30; tries += 1) {
    const { items, path } = await waitingNow(ctx, words.replace(/\W+/g, "-"));
    const item = items.find((each) => each.kind === "harness_ask" && each.summary.includes(words));
    if (item) return { ask, asking, item, path };
    await pause(500);
  }
  fail(`Connect did not hold Claude Code's ask to run ${words}.`, saved(ctx, "hook-not-held.txt", ask, await asking));
};
/** The Home rows of held asks shown as sessions of their own. A held ask of a listed session has none. */
const heldRows = async (browser) => (await rows(browser)).filter((each) => each.session?.startsWith("ses_wait"));
/** The Home rows that show the Claude Code session's name. */
const namedRows = async (browser) => (await rows(browser)).filter((each) => each.text.includes(named));
/** Waits for the Claude Code session's one row to carry the waiting dot, with no held ask row beside it. */
const heldRow = async (browser) => {
  for (const deadline = Date.now() + 20_000; Date.now() < deadline; await pause(300)) {
    const found = await namedRows(browser);
    if (found.length === 1 && found[0].harness === "claude" && found[0].dot && (await heldRows(browser)).length === 0) return found[0];
  }
  return undefined;
};
/** OpenCode's tip to connect providers. Connect sets up providers on the Mac, so the phone never shows it. */
const providerTip = (browser) => browser.evaluate(`!!document.querySelector("[data-component=new-session-tip]") || document.body.innerText.includes("providers to use other models")`);
/** The open ask as the phone shows it: the header, the dock's words, its mono lines, and its two buttons' widths. */
const dockNow = (browser) => browser.evaluate(`(() => {
  const dock = document.querySelector("[data-component=dock-prompt]") ?? document.body;
  const width = (words) => [...dock.querySelectorAll("button")].find((each) => each.innerText.trim() === words)?.getBoundingClientRect().width;
  return { header: [...document.querySelectorAll("[data-slot=mobile-tabs-trigger], .session-header-title")].map((each) => each.innerText.trim()).join(" | "), text: dock.innerText, mono: [...dock.querySelectorAll("code")].map((each) => each.innerText.trim()), deny: width("Deny"), allow: width("Allow once") };
})()`);
/** The dock says what Claude Code wants in words, shows the command on its own mono line, and keeps the session's name above it. */
const checkDock = (ctx, name, dock, command) => {
  const path = ctx.save(`${name}.json`, JSON.stringify(dock, null, 2));
  if (!dock.text.includes("Claude Code wants to run a shell command in work")) fail("The dock does not say what Claude Code wants in words.", path);
  if (!dock.mono.includes(command)) fail(`The dock does not show ${command} on its own mono line.`, path);
  if (dock.mono.some((line) => line.startsWith("rm ") && line !== command)) fail("The dock still shows an ask that was answered.", path);
  if (/asks to delete|Delete rm/.test(dock.text)) fail("The dock still shows the command as prose.", path);
  if (!dock.header.includes(named)) fail("The header does not show the session's name.", path);
  if (!(dock.deny > 0) || Math.abs(dock.deny - dock.allow) > 1) fail("Deny and Allow once are not one width.", path);
  return path;
};

export const steps = [
  ...phoneSteps,
  {
    user: "Types the six digits on the Mac: enclavis-connect devices phone confirm <code>.",
    see: "Connect says the phone is paired, and the phone opens its list. The list shows the Claude Code session under the Claude logo, and no tip to connect providers.",
    run: async (ctx, state) => {
      claudeCodeSession(ctx.home, ctx.work, session, named, "The folder is tidy.");
      const confirmed = await ctx.check("phone-confirm", `enclavis-connect devices phone confirm ${state.code} --confirm`, "The phone is paired");
      await state.browser.see("All projects", { timeoutMs: 60_000, name: "no-list" });
      const listed = async () => (await rows(state.browser)).some((each) => each.harness === "claude" && each.text.includes(named));
      for (let tries = 0; tries < 200 && !await listed(); tries += 1) await pause(300);
      if (!await listed()) fail("The Claude Code session does not show in the list.", ctx.save("list.txt", JSON.stringify(await rows(state.browser), null, 2)), await state.browser.shot("no-session-row"));
      if (await providerTip(state.browser)) fail("The list shows OpenCode's tip to connect providers.", await state.browser.shot("provider-tip"));
      return [confirmed.path, ...await both(state.browser, "list")];
    },
  },
  {
    user: "Claude Code, in the project, wants to run rm old.txt and asks. Its PermissionRequest hook runs while the phone remote is on.",
    see: "Connect holds the ask. The Claude Code session's row, with no dot before, shows the waiting dot. No second row with the same name shows.",
    run: async (ctx, state) => {
      const { browser } = state;
      state.rmPre = { hook_event_name: "PreToolUse", ...bash("rm old.txt"), tool_use_id: "toolu_ual_phone_rm" };
      saved(ctx, "hook-pre-rm.txt", state.rmPre, await hook(ctx, state.rmPre));
      const before = ctx.save("list-before.txt", JSON.stringify(await rows(browser), null, 2));
      // The control: before the ask, the session's own row shows, with no dot, and no held ask does.
      const own = (await namedRows(browser)).find((each) => each.harness === "claude");
      if (own === undefined) fail("The Claude Code session does not show in the list.", before);
      if (own.dot) fail("The Claude Code session's row shows the waiting dot before Claude Code asked.", before, await browser.shot("dot-before-ask"));
      if ((await heldRows(browser)).length > 0) fail("A held ask shows before Claude Code asked.", before);
      state.rm = await heldAsk(ctx, state, "rm old.txt");
      const found = await heldRow(browser);
      const listed = ctx.save("held-list.txt", JSON.stringify(await rows(browser), null, 2));
      if (!found) fail("The Claude Code session's one row does not show the waiting dot, or a second row shows the ask.", listed, await browser.shot("no-held-row"));
      if (found.session !== own.session || !found.logo.includes("claude.svg")) fail("The waiting dot is not on the Claude Code session's own row.", listed);
      if (await providerTip(browser)) fail("The list shows OpenCode's tip to connect providers.", await browser.shot("provider-tip"));
      return [before, state.rm.path, listed, ...await both(browser, "held-list")];
    },
  },
  {
    user: "Taps the Claude Code session's row.",
    see: "The session opens with the ask in its dock. The session's name in the header. Permission required, Claude Code wants to run a shell command in work, rm old.txt on its own mono line, and a countdown to when Claude Code asks on the Mac. Only Deny and Allow once, one width: a phone never remembers an answer.",
    run: async (ctx, state) => {
      const { browser } = state;
      const found = await heldRow(browser);
      for (const [type, touchPoints] of [["touchStart", [found]], ["touchEnd", []]]) await browser.send("Input.dispatchTouchEvent", { type, touchPoints });
      await browser.see("Permission required", { name: "no-held-dock" });
      const shown = await browser.see(/Answer within \d+ seconds?, or Claude Code asks on your Mac\./, { timeoutMs: 5_000, name: "no-countdown" });
      const page = ctx.save("held-dock-page.txt", shown);
      if (!/Allow once/.test(shown) || !/Deny/.test(shown)) fail("The dock does not offer Allow once and Deny.", page);
      if (/Allow always/.test(shown)) fail("The dock offers Allow always for a harness's own ask.", page);
      const dock = checkDock(ctx, "held-dock", await dockNow(browser), "rm old.txt");
      return [page, dock, ...await both(browser, "held-dock")];
    },
  },
  {
    user: "Taps Allow once and gives the passkey.",
    see: "The passkey is asked. Claude Code's hook answers allow, Claude Code runs rm once, the ask leaves the waiting list, and Activity shows it approved by you.",
    run: async (ctx, state) => {
      const { browser } = state;
      const before = await signs(browser, state);
      await browser.click("Allow once");
      const asked = await state.rm.asking;
      state.heldMs = asked.ms;
      const askPath = saved(ctx, "hook-ask-rm.txt", state.rm.ask, asked);
      if (behavior(asked) !== "allow") fail("Claude Code's hook did not answer allow.", askPath);
      const post = { ...state.rmPre, hook_event_name: "PostToolUse", tool_response: { stdout: "", stderr: "", interrupted: false } };
      const postPath = saved(ctx, "hook-post-rm.txt", post, await hook(ctx, post));
      for (let tries = 0; tries < 50 && await signs(browser, state) <= before; tries += 1) await pause(300);
      const after = await signs(browser, state);
      const passkey = ctx.save("held-passkey-signs.txt", `passkey signatures before Allow once: ${before}\nafter: ${after}\n`);
      if (after <= before) fail("The passkey was not asked for the yes.", passkey);
      const { items, path: waitingPath } = await waitingNow(ctx, "after-allow");
      if (items.some((each) => each.id === state.rm.item.id)) fail("The allowed ask still waits.", waitingPath);
      const log = await ctx.check("activity-allow", "enclavis-connect log --limit 10", /Claude Code {2}\| {2}Delete rm old\.txt in work {2}\| {2}Claude Code's own tools {2}\| {2}done {2}\|.*approved by you/);
      return [askPath, postPath, passkey, waitingPath, log.path, ...await both(browser, "held-allowed")];
    },
  },
  {
    user: "Claude Code asks to run rm notes.md. The owner opens it from Home on the phone and taps Deny.",
    see: "The session's one row shows the waiting dot again, and its dock shows rm notes.md, not the answered rm old.txt. A no asks no passkey. Claude Code's hook answers deny, so rm does not run, and Activity shows it denied by you.",
    run: async (ctx, state) => {
      const { browser } = state;
      const notes = await heldAsk(ctx, state, "rm notes.md");
      await home(browser);
      // One row for the session, with the dot: the rm notes.md ask waits in it, and no ask has a row of its own.
      const found = await heldRow(browser);
      const listed = ctx.save("deny-list.txt", JSON.stringify(await rows(browser), null, 2));
      if (!found) fail("The Claude Code session's one row does not show the waiting dot for the new ask.", listed, ctx.save("phone-console.txt", state.console.join("\n")), await browser.shot("no-deny-row"));
      const listShots = await both(browser, "deny-list");
      for (const [type, touchPoints] of [["touchStart", [found]], ["touchEnd", []]]) await browser.send("Input.dispatchTouchEvent", { type, touchPoints });
      await browser.see("Permission required", { name: "no-deny-dock" });
      const dock = checkDock(ctx, "deny-dock", await dockNow(browser), "rm notes.md");
      const before = await signs(browser, state);
      await browser.click("Deny");
      const asked = await notes.asking;
      const askPath = saved(ctx, "hook-ask-notes.txt", notes.ask, asked);
      if (behavior(asked) !== "deny") fail("Claude Code's hook did not answer deny.", askPath);
      const after = await signs(browser, state);
      const passkey = ctx.save("deny-passkey-signs.txt", `passkey signatures before Deny: ${before}\nafter: ${after}\n`);
      if (after !== before) fail("The passkey was asked for a no.", passkey);
      const { items, path: waitingPath } = await waitingNow(ctx, "after-deny");
      if (items.some((each) => each.id === notes.item.id)) fail("The denied ask still waits.", waitingPath);
      const log = await ctx.check("activity-deny", "enclavis-connect log --limit 10", /Claude Code {2}\| {2}Delete rm notes\.md in work {2}\| {2}Claude Code's own tools {2}\|.*denied by you/);
      return [notes.path, listed, ...listShots, dock, askPath, passkey, waitingPath, log.path, ...await both(browser, "held-denied")];
    },
  },
  {
    user: "Turns the phone remote off on the Mac. Claude Code asks to run rm draft.txt.",
    see: "The hook ends at once with no decision and nothing waits, so Claude Code asks in its own prompt. With the remote on, the rm old.txt ask was held until the phone answered.",
    run: async (ctx, state) => {
      const off = await ctx.check("phone-off", "enclavis-connect devices phone off --confirm", '"phone": false');
      const ask = { hook_event_name: "PermissionRequest", ...bash("rm draft.txt") };
      const asked = await hook(ctx, ask);
      const askPath = saved(ctx, "hook-ask-off.txt", ask, asked);
      const { items, path: waitingPath } = await waitingNow(ctx, "phone-off");
      const compared = ctx.save("held-versus-off.txt", `remote on: the rm old.txt ask was held ${state.heldMs} ms, until the phone answered\nremote off: the rm draft.txt ask ended after ${asked.ms} ms with "${asked.out}"\n`);
      if (asked.code !== 0 || asked.out !== "" || asked.ms > 5_000) fail(`With the phone remote off the ask ended with exit ${asked.code}, said "${asked.out}", after ${asked.ms} ms.`, askPath);
      if (items.some((each) => each.summary.includes("rm draft.txt"))) fail("With the phone remote off Connect still holds the ask.", waitingPath);
      if (!(state.heldMs > asked.ms)) fail("The positive control failed: the held ask ended no later than the handed back one.", compared);
      return [off.path, askPath, waitingPath, compared];
    },
  },
];
