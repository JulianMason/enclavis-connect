// Phone pairing in the Connect window: the owner opens Pair your phone from Home, the phone scans
// the QR code off the screen, and the owner types the six digits it shows. A wrong code and an
// expired one are refused. The phone then lists sessions, and Remove in Settings unpairs it.
// Codes last a minute here (ENCLAVIS_CONNECT_SCRATCH_PAIRING_MS), so one expires in the run.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openBrowser, openWindow } from "../lib/browser.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { both, dist, pause, phoneSteps, relay } from "../lib/phone.mjs";
import { fail } from "../lib/scratch.mjs";

export const title = "Phone pairing in the window";
export const needs = ["opencode"];

const past = "Say hello in one short sentence. Do not use any tools.";
const digitsLabel = "Type the six digits your phone shows";

/** Reads the QR code off a screenshot of the window, as a phone camera reads the screen. */
const scan = async (mac, ctx, name) => {
  const shot = await mac.browser.shot(name);
  const png = readFileSync(shot).toString("base64");
  const link = await mac.browser.evaluate(`(async () => {
    try {
      const bytes = Uint8Array.from(atob("${png}"), (letter) => letter.charCodeAt(0));
      const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      const [code] = await new BarcodeDetector({ formats: ["qr_code"] }).detect(image);
      return code?.rawValue ?? "no QR code found";
    } catch (error) { return "could not read: " + error.message; }
  })()`);
  const saved = ctx.save(`${name}.txt`, `QR code read from ${shot.slice(ctx.dir.length + 1)}:\n${link}\n`);
  if (!link?.startsWith(`https://${relay}/pair#p=`)) fail("The QR code did not read as a pairing link.", shot, saved);
  return { link, shot, saved };
};

/** The phone opens the link and makes its passkey, then shows six digits. */
const phoneShowsDigits = async (state, link) => {
  const { browser } = state;
  await browser.go(link);
  const opened = await browser.evaluate("location.href");
  if (opened !== link) fail(`The phone opened ${opened.slice(0, 60)}, not the scanned link.`, await browser.shot("wrong-link"));
  await browser.see("Pair this phone", { name: "no-pair-screen" });
  await browser.click("Make passkey and pair");
  await browser.see("Check this code on your Mac", { timeoutMs: 60_000, name: "no-pair-code" });
  const code = await browser.evaluate(`document.querySelector("[data-slot=enclavis-pair-code]")?.innerText.replace(/\\D/g, "")`);
  if (!/^\d{6}$/.test(code ?? "")) fail("The phone did not show six digits.", await browser.shot("no-digits"));
  return code;
};

/** Types six digits into the sheet and presses Confirm, with real keys. */
const typeDigits = async (mac, digits) => {
  await mac.browser.click(digitsLabel);
  await mac.browser.evaluate(`document.getElementById("phone-digits").select()`);
  await mac.browser.send("Input.insertText", { text: digits });
  await mac.browser.click("Confirm");
};

export const steps = [
  {
    setup: "Connect restarts with pairing codes that last a minute. A project folder and one past OpenCode session, answered by the loopback stand in model.",
    run: async (ctx, state) => {
      if (!existsSync(join(dist, "index.html"))) fail("The phone app is not built. Run node apps/phone/build.mjs first.");
      ctx.env.ENCLAVIS_CONNECT_SCRATCH_PAIRING_MS = "60000";
      await ctx.stopConnect();
      const started = await ctx.start();
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      await ctx.check("project", "git init -q && printf 'The harbour light turns on at dusk.\\n' > README.txt");
      const config = join(ctx.env.XDG_CONFIG_HOME, "opencode");
      mkdirSync(config, { recursive: true });
      writeFileSync(join(config, "opencode.json"), JSON.stringify({ autoupdate: false, share: "disabled", model: "ual/echo", small_model: "ual/echo", provider: { ual: { npm: "@ai-sdk/openai-compatible", name: "UAL echo", options: { baseURL: `${state.fixtures.origin}/v1`, apiKey: "scratch" }, models: { echo: { name: "Echo" } } } } }));
      const session = await ctx.check("past-session", `opencode run -m ual/echo "${past}"`, [], { timeoutMs: 180_000 });
      return [started, session.path];
    },
  },
  phoneSteps[0],
  {
    user: "Opens the Connect window and clicks Pair your phone on the line Use Connect from your phone.",
    see: "The Pair your phone sheet: a QR code, how long it works, and the box for six digits. No link shows as text.",
    run: async (ctx, state) => {
      const mac = state.mac = {};
      mac.browser = await openBrowser(ctx, { profile: join(ctx.dir, "mac-profile"), log: join(ctx.dir, "mac-browser.log") });
      const link = await openWindow(ctx, mac);
      await mac.browser.see("Use Connect from your phone", { name: "no-home-entry" });
      const home = await mac.browser.shot("home-entry");
      await mac.browser.click("Pair your phone");
      const shown = await mac.browser.see(/Works for \d:\d\d/, { name: "no-sheet" });
      if (!shown.includes(digitsLabel)) fail("The sheet has no box for the six digits.", await mac.browser.shot("no-digits-box"));
      if (shown.includes(`${relay}/pair`)) fail("The sheet shows the link as text.", ctx.save("sheet-page.txt", shown));
      return [link, home, ctx.save("sheet-page.txt", shown), ...await both(mac.browser, "sheet")];
    },
  },
  {
    user: "Points the phone at the QR code, opens the link and taps Make passkey and pair. Waits until the code runs out, then types the six digits and clicks Confirm.",
    see: "The QR code reads as a pairing link. The phone shows six digits. Once the sheet says the code has expired, Confirm is refused.",
    run: async (ctx, state) => {
      const { mac } = state;
      const scanned = await scan(mac, ctx, "qr-first");
      const code = await phoneShowsDigits(state, scanned.link);
      await mac.browser.see("This code has expired.", { timeoutMs: 90_000, name: "never-expired" });
      await typeDigits(mac, code);
      const refused = await mac.browser.see("No phone is waiting.", { name: "expired-not-refused" });
      return [scanned.shot, scanned.saved, ctx.save("expired-page.txt", refused), await mac.browser.shot("expired-refused")];
    },
  },
  {
    user: "Clicks Show a new code, scans it with the phone, and types six digits that are not the ones the phone shows.",
    see: "A new QR code that reads as a new link. The phone shows six digits. The wrong six are refused.",
    run: async (ctx, state) => {
      const { mac } = state;
      await mac.browser.click("Show a new code");
      await mac.browser.see(/Works for \d:\d\d/, { name: "no-new-code" });
      const scanned = await scan(mac, ctx, "qr-second");
      state.code = await phoneShowsDigits(state, scanned.link);
      const wrong = String((Number(state.code) + 1) % 1_000_000).padStart(6, "0");
      await typeDigits(mac, wrong);
      const refused = await mac.browser.see("That code is not the one the phone shows.", { name: "wrong-not-refused" });
      return [scanned.shot, scanned.saved, ctx.save("wrong-page.txt", `typed ${wrong}, the phone showed ${state.code}\n\n${refused}`), await mac.browser.shot("wrong-refused"), ...await both(state.browser, "phone-digits")];
    },
  },
  {
    user: "Types the six digits the phone shows and clicks Confirm.",
    see: "The sheet says Paired. The phone opens its list: the past session, with the OpenCode logo.",
    run: async (ctx, state) => {
      const { mac, browser } = state;
      await typeDigits(mac, state.code);
      await mac.browser.see("Your phone now shows your sessions", { name: "not-paired" });
      const paired = await both(mac.browser, "sheet-paired");
      for (let tries = 0; tries < 200 && !await browser.evaluate(`!!document.querySelector("[data-slot=enclavis-harness-logo]")`); tries += 1) await pause(300);
      if (!await browser.evaluate(`!!document.querySelector("[data-slot=enclavis-harness-logo]")`)) fail("The phone lists no session with the OpenCode logo.", await browser.shot("no-list"), ctx.save("phone-console.txt", state.console.join("\n")));
      await mac.browser.click("Done");
      return [...paired, ctx.save("phone-list-page.txt", await browser.text()), ...await both(browser, "phone-list")];
    },
  },
  {
    user: "Clicks Settings, then Remove on the phone and Remove again to confirm.",
    see: "The Phone section lists the phone with Remove. After Remove neither Settings nor enclavis-connect devices list shows a phone, and the phone says This phone was removed and to pair it again from Connect on the Mac.",
    run: async (ctx, state) => {
      const { mac, browser } = state;
      await mac.browser.click("Settings");
      await mac.browser.see("Phone remote", { name: "no-phone-section" });
      await mac.browser.evaluate(`document.querySelector("[data-find=set-phone]").scrollIntoView({ block: "start" })`);
      await pause(400);
      const section = await both(mac.browser, "settings-phone");
      const phones = (typed) => JSON.parse(typed.out).devices.filter((each) => each.kind === "phone" && !each.removedAt).length;
      const before = await ctx.check("devices-before", "enclavis-connect devices list");
      if (phones(before) !== 1) fail("Connect does not list the one paired phone.", before.path);
      await mac.browser.click("Remove");
      await mac.browser.see("It loses the phone remote at once.", { name: "no-remove-ask" });
      await mac.browser.click("Remove");
      const listed = () => mac.browser.evaluate(`[...document.querySelectorAll("[data-find=set-phone] button")].filter((each) => each.innerText.trim() === "Remove").length`);
      for (let tries = 0; tries < 50 && await listed() > 0; tries += 1) await pause(300);
      if (await listed() > 0) fail("Settings still lists the phone after Remove.", await mac.browser.shot("still-paired"));
      const after = await ctx.check("devices-after", "enclavis-connect devices list");
      if (phones(after) !== 0) fail("Connect still lists a phone after Remove.", after.path);
      const told = await browser.see("This phone was removed", { timeoutMs: 45_000, name: "phone-not-told" });
      const toldPath = ctx.save("phone-removed.txt", told);
      if (!told.includes("Pair it again from Connect on your Mac.")) fail("The removed phone does not say how to pair again.", toldPath);
      return [...section, before.path, after.path, await mac.browser.shot("settings-removed"), toldPath, ...await both(browser, "phone-removed")];
    },
  },
  {
    user: "Clicks Activity.",
    see: "Activity shows Paired a phone and Removed a phone.",
    run: async (ctx, state) => {
      const { mac } = state;
      await mac.browser.click("Activity");
      await mac.browser.see("Removed a phone", { name: "no-removed-row" });
      const page = await mac.browser.see("Paired a phone", { name: "no-paired-row" });
      return [ctx.save("activity-page.txt", page), await mac.browser.shot("activity")];
    },
  },
  {
    user: "Types enclavis-connect devices phone pair in the terminal, with no --confirm.",
    see: "Connect points at the window: Open Settings, Phone, Pair your phone.",
    run: async (ctx) => {
      const typed = await ctx.check("cli-pair", "enclavis-connect devices phone pair", "Open Settings, Phone, Pair your phone", { code: "any" });
      return typed.path;
    },
  },
];
