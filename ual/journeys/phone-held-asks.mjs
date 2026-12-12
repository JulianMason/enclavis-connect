// Phone held asks: while the phone remote is on, Claude Code's own ask is held for the phone. The
// owner sees it in the phone's list under the Claude logo, allows it once with the passkey or denies
// it there, and both show in Activity. With the phone remote off, the ask goes back to Claude Code's
// own prompt at once. Claude Code is never run: ual/lib/claude-hook.mjs feeds its hook. No model runs.
import { bash, behavior, hook, saved } from "../lib/claude-hook.mjs";
import { both, home, pause, phoneSteps, rowFor, rows, signs } from "../lib/phone.mjs";
import { fail } from "../lib/scratch.mjs";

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

export const steps = [
  ...phoneSteps,
  {
    user: "Types the six digits on the Mac: enclavis-connect devices phone confirm <code>.",
    see: "Connect says the phone is paired, and the phone opens its list.",
    run: async (ctx, state) => {
      const confirmed = await ctx.check("phone-confirm", `enclavis-connect devices phone confirm ${state.code} --confirm`, "The phone is paired");
      await state.browser.see("All projects", { timeoutMs: 60_000, name: "no-list" });
      return [confirmed.path, ...await both(state.browser, "list")];
    },
  },
  {
    user: "Claude Code, in the project, wants to run rm old.txt and asks. Its PermissionRequest hook runs while the phone remote is on.",
    see: "Connect holds the ask. The phone's list, empty before, shows it with the Claude logo and the label Claude Code.",
    run: async (ctx, state) => {
      const { browser } = state;
      state.rmPre = { hook_event_name: "PreToolUse", ...bash("rm old.txt"), tool_use_id: "toolu_ual_phone_rm" };
      saved(ctx, "hook-pre-rm.txt", state.rmPre, await hook(ctx, state.rmPre));
      const before = ctx.save("list-before.txt", JSON.stringify(await rows(browser), null, 2));
      // The control: before the ask, no row paints the Claude logo.
      if ((await rows(browser)).some((each) => each.logo.includes("claude.svg"))) fail("A Claude row shows before Claude Code asked.", before);
      state.rm = await heldAsk(ctx, state, "rm old.txt");
      const found = await rowFor(browser, "rm old.txt");
      const listed = ctx.save("held-list.txt", JSON.stringify(await rows(browser), null, 2));
      if (!found) fail("The held ask did not show in the phone's list.", listed, await browser.shot("no-held-row"));
      if (!found.logo.includes("claude.svg") || !found.text.includes("Claude Code")) fail("The held ask's row does not show the Claude logo and label.", listed);
      return [before, state.rm.path, listed, ...await both(browser, "held-list")];
    },
  },
  {
    user: "Taps the ask.",
    see: "Permission required, what Claude Code wants to do, and a countdown to when Claude Code asks on the Mac. Only Deny and Allow once: a phone never remembers an answer.",
    run: async (ctx, state) => {
      const { browser } = state;
      const found = await rowFor(browser, "rm old.txt");
      for (const [type, touchPoints] of [["touchStart", [found]], ["touchEnd", []]]) await browser.send("Input.dispatchTouchEvent", { type, touchPoints });
      await browser.see("Permission required", { name: "no-held-dock" });
      const shown = await browser.see(/Answer within \d+ seconds?, or Claude Code asks on your Mac\./, { timeoutMs: 5_000, name: "no-countdown" });
      const page = ctx.save("held-dock-page.txt", shown);
      if (!/Allow once/.test(shown) || !/Deny/.test(shown)) fail("The dock does not offer Allow once and Deny.", page);
      if (/Allow always/.test(shown)) fail("The dock offers Allow always for a harness's own ask.", page);
      return [page, ...await both(browser, "held-dock")];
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
    see: "The answered rm old.txt ask is gone from the list. A no asks no passkey. Claude Code's hook answers deny, so rm does not run, and Activity shows it denied by you.",
    run: async (ctx, state) => {
      const { browser } = state;
      const notes = await heldAsk(ctx, state, "rm notes.md");
      await home(browser);
      const found = await rowFor(browser, "rm notes.md");
      const listed = ctx.save("deny-list.txt", JSON.stringify(await rows(browser), null, 2));
      if (!found) fail("The second held ask did not show in the phone's list.", listed, ctx.save("phone-console.txt", state.console.join("\n")), await browser.shot("no-deny-row"));
      if ((await rows(browser)).some((each) => each.text.includes("rm old.txt"))) fail("The answered ask is still in the phone's list.", listed);
      const listShots = await both(browser, "deny-list");
      for (const [type, touchPoints] of [["touchStart", [found]], ["touchEnd", []]]) await browser.send("Input.dispatchTouchEvent", { type, touchPoints });
      await browser.see("Permission required", { name: "no-deny-dock" });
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
      return [notes.path, listed, ...listShots, askPath, passkey, waitingPath, log.path, ...await both(browser, "held-denied")];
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
