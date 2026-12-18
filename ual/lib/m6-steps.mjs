import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openBrowser } from "./browser.mjs";
import { fail } from "./scratch.mjs";
import { isolated, scratchLink, signedIn, waitFor } from "../journeys/browser-recovery-live.mjs";

const permissions = async ctx => {
  const result = await ctx.type(`exec "$CONNECT" control trust.read query '{}'`, { timeoutMs: 10_000 });
  if (result.code) fail("Could not confirm Permissions.");
  const { press_for_yes: press, approve_from_notification: notice } = JSON.parse(result.out).home;
  if (typeof press !== "boolean" || typeof notice !== "boolean") fail("Incomplete Permissions.");
  return { press, notice };
};

const untouched = async ctx => {
  const result = await ctx.type(`exec "$CONNECT" control browser.status query '{}'`, { timeoutMs: 15_000 });
  const row = !result.code && JSON.parse(result.out);
  if (row.schema !== "BrowserSetupStatusV1" || row.state !== "not_set_up" || row.setUp !== false || row.paired !== false || row.connectionId || row.removing ||
      existsSync(join(ctx.data, "browser")) || existsSync(join(ctx.data, "browser-cleanup.json"))) fail("Unexpected Browser setup.");
};

// The public notice projection names a waiting tab without disclosing its ask ID.
const tabNotice = async (ctx, pending) => {
  const result = await ctx.type(`exec "$CONNECT" control notices.read query '{}'`, { timeoutMs: 10_000 });
  const answer = !result.code && JSON.parse(result.out);
  if (answer.schema !== "NoticesReadV1") fail("Could not read the notice projection.");
  const asks = answer.notices.filter(item => item.id === "ask-waiting");
  if (pending ? asks.length !== 1 || asks[0].title !== "A browser tab asks for your yes" || asks[0].actions?.length !== 1 || asks[0].actions[0] !== "open" : asks.length !== 0) fail("Unexpected Browser request notice.");
};

// Observe only the public surface identifier, never the session bearer.
const surface = browser => browser.evaluate(`JSON.parse(sessionStorage.getItem('enclavis-connect-surface'))?.surfaceSessionId`);
const signedOut = async browser => {
  await browser.see("enclavis-connect link");
  if (!await browser.evaluate(`!location.hash && !sessionStorage.getItem('enclavis-connect-surface') && !sessionStorage.getItem('enclavis-connect-session') && document.body.hasAttribute('data-outage')`)) fail("The rejected session remained available.");
};
const nextLink = async (browser, link) => {
  let loaded = false;
  browser.on("Page.loadEventFired", () => { loaded = true; });
  // Unlike browser.go, this never forces a reload. The product must handle hash-only navigation.
  await browser.send("Page.navigate", { url: link });
  await waitFor(() => loaded, "The tab ignored the new link.");
};

export const authentication = {
  user: "Open a second signed link in the same tab, reopen a spent link, then reconnect and check Permissions.",
  see: "A fresh session replaces the first. A spent link gives no access. A signed tab cannot relax Permissions.",
  run: async ctx => {
    const browser = await openBrowser(ctx, { noLoginImport: true });
    const first = await scratchLink(ctx);
    await browser.go(first);
    await signedIn(browser);
    const previous = await surface(browser);
    await nextLink(browser, await scratchLink(ctx));
    await signedIn(browser);
    const current = await surface(browser);
    if (!previous || !current || previous === current) fail("The previous session was reused.");
    const denied = new Set();
    browser.on("Network.responseReceived", ({ response }) => {
      if (response.status === 401 && response.url.startsWith(`${ctx.origin}/v1/ui/`)) denied.add(new URL(response.url).pathname);
    });
    await browser.send("Network.enable");
    await nextLink(browser, first);
    await signedOut(browser);
    if (!denied.has("/v1/ui/session")) fail("No server rejection for the spent link.");
    const refused = await browser.shot("spent-link");
    await nextLink(browser, await scratchLink(ctx));
    await signedIn(browser);
    const recovered = await surface(browser);
    if (!recovered || [previous, current].includes(recovered)) fail("No fresh session after refusal.");
    await browser.click("Permissions");
    await browser.see("Approve from the notification");
    const initial = await permissions(ctx);
    if (initial.press || !initial.notice) fail("Unexpected initial Permissions.");
    await browser.click("A yes needs your own click or key for every harness");
    await browser.see("This Connect has no window");
    const headless = await browser.shot("press-requires-app");
    await browser.click("Approve from the notification for every harness");
    await waitFor(async () => !(await permissions(ctx)).notice, "Tightening did not persist.");
    await waitFor(() => browser.evaluate(`document.querySelector('[data-find="trust:approve_from_notification"] [role=switch]')?.getAttribute('aria-checked') === 'false'`), "The switch did not reflect the protection.");
    await browser.click("Approve from the notification for every harness");
    await browser.click("Turn on");
    await browser.see("Only you can answer it there");
    const final = await permissions(ctx);
    if (final.press || final.notice) fail("The signed tab relaxed a protection.");
    const locked = await browser.shot("permissions-refused");
    await untouched(ctx);
    await browser.go("about:blank"); // Keep the old origin's tab storage, end its background polls.
    denied.clear();
    await ctx.stopConnect();
    await ctx.start();
    await browser.go(`${ctx.origin}/`);
    await signedOut(browser);
    if (!denied.has("/v1/ui/action")) fail("No server rejection for the old session on the same origin.");
    const revoked = await browser.shot("restart-revoked");
    await nextLink(browser, await scratchLink(ctx));
    await signedIn(browser);
    const fresh = await surface(browser);
    const persisted = await permissions(ctx);
    if (!fresh || [previous, current, recovered].includes(fresh) || persisted.notice || persisted.press) fail("Restart did not preserve Permissions and renew the session.");
    await browser.click("Permissions");
    await browser.see("Approve from the notification");
    if (!await browser.evaluate(`document.querySelector('[data-find="trust:approve_from_notification"] [role=switch]')?.getAttribute('aria-checked') === 'false'`)) fail("The restarted page showed the wrong permission.");
    return [refused, headless, locked, revoked, await browser.shot("fresh-permissions"), ctx.save("auth.json", JSON.stringify({ replaced: true, replay: 401, revokedOnRestart: 401, reconnected: true, initial, final, persisted }))];
  },
};

export const registration = {
  user: "Set up and remove Browser again with a pre-existing extension registration.",
  see: "The extension registration remains byte for byte. The new Browser source is gone.",
  run: async (ctx, state) => {
    // Use even the exact bytes Connect would write. Content alone is not ownership.
    const original = JSON.stringify({ external_update_url: "https://clients2.google.com/service/update2/crx" });
    mkdirSync(dirname(state.registration), { recursive: true });
    writeFileSync(state.registration, original, { flag: "wx" });
    const identity = lstatSync(state.registration, { bigint: true });
    const preserved = () => {
      const now = lstatSync(state.registration, { bigint: true });
      return now.dev === identity.dev && now.ino === identity.ino && readFileSync(state.registration, "utf8") === original;
    };
    mkdirSync(state.root, { mode: 0o700 });
    state.preload();
    state.removed = false;
    await state.browser.go(await scratchLink(ctx));
    await signedIn(state.browser);
    await state.browser.click("Connections");
    await state.browser.see(/Google Chrome\s+Not set up/);
    await state.browser.click("Set up");
    await state.browser.see("One step left");
    const setup = await ctx.type(`exec "$CONNECT" control browser.status query '{}'`, { timeoutMs: 30_000 });
    const next = !setup.code && JSON.parse(setup.out);
    if (!next.connectionId || next.connectionId === state.id || !next.setUp || next.paired || next.state !== "enable" || !preserved()) fail("Second setup failed or rewrote the registration.");
    await state.browser.go("about:blank");
    const stale = await ctx.type('exec "$CONNECT" control browser.remove commit "$INPUT"', { env: { INPUT: JSON.stringify({ connectionId: state.id }) }, timeoutMs: 15_000 });
    const kept = !stale.code && JSON.parse(stale.out);
    if (kept.problem?.reason !== "Browser changed" || kept.removing || kept.connectionId !== next.connectionId || !kept.setUp || !preserved()) fail("A stale removal affected the replacement.");
    const removed = await ctx.type(`exec "$CONNECT" control browser.remove commit '{}'`, { timeoutMs: 30_000 });
    if (removed.code || JSON.parse(removed.out).state !== "not_set_up" || !preserved()) fail("Pre-existing registration changed.");
    await untouched(ctx);
    const status = await ctx.type(`exec "$CONNECT" control product.status query '{}'`, { timeoutMs: 15_000 });
    if (status.code || JSON.parse(status.out).product.connections.toolSources.some(row => row.label === "Browser")) fail("Stale source.");
    state.removed = true;
    return ctx.save("registration.json", JSON.stringify({ preserved: true, staleRemovalRefused: true, removed: true }));
  },
};

export const desktop = {
  user: "Tighten Permissions in the signed app. Cancel the system prompt for a tab request, then decline that same request.",
  see: "Native cancellation leaves the request available, declining ends it, and the original protections remain on restart.",
  run: async (ctx, state) => {
    isolated();
    const marker = join(ctx.data, "touch-id-on");
    const log = join(ctx.data, "press-gate.log");
    const initial = await permissions(ctx);
    if (initial.press || !initial.notice || existsSync(marker) || existsSync(log)) fail("Expected a clean desktop.");
    const app = ctx.spawn(state.executable, []);
    const protectedNow = async () => {
      isolated();
      if (app.failed || app.exitCode !== null || app.signalCode !== null) fail("Desktop exited.");
      const settings = await permissions(ctx);
      return settings.press && !settings.notice && existsSync(marker);
    };
    console.log("In scratch Connect, skip setup, open Permissions, turn on Touch ID and own click or key, and turn off Approve from the notification.");
    await waitFor(protectedNow, "Permissions did not tighten.", 120_000);
    const browser = await openBrowser(ctx, { noLoginImport: true });
    await browser.go(await scratchLink(ctx));
    await signedIn(browser, true);
    await browser.click("Connections");
    await browser.see(/Google Chrome\s+Not set up/);
    await browser.click("Set up");
    await browser.see("Ask the app");
    await untouched(ctx);
    await tabNotice(ctx, false);
    await browser.click("Ask the app");
    await browser.see("Asked. Approve it in the Connect app.");
    await tabNotice(ctx, true);
    const waiting = await browser.shot("awaiting-desktop");
    console.log("On the Google Chrome setup request, invoke Approve and CANCEL the macOS prompt. Never authenticate or enter a password.");
    const refused = () => {
      ctx.guard();
      if (app.failed || app.exitCode !== null || app.signalCode !== null) fail("Desktop exited.");
      if (!existsSync(log)) return false;
      const lines = readFileSync(log, "utf8").split("\n");
      return lines.some((line, index) => lines[index - 1]?.endsWith("macOS: user cancelled authentication") &&
        line.includes("browser_access.change ") && line.includes("press=click by_hand=true") &&
        line.includes("gate=true touch_id=true why=click on the control") && line.includes("owner did not confirm"));
    };
    await waitFor(refused, "No native cancellation recorded.", 120_000);
    await untouched(ctx);
    await tabNotice(ctx, true);
    await browser.see("Asked. Approve it in the Connect app.");
    console.log("When that request returns in the app, choose Decline.");
    await browser.see("The Connect app declined this request.", { timeoutMs: 90_000 });
    await untouched(ctx);
    await tabNotice(ctx, false);
    const declined = await browser.shot("declined");
    await browser.go("about:blank");
    await ctx.stopConnect();
    isolated();
    await ctx.start();
    if (!await protectedNow()) fail("Permissions changed on restart.");
    await untouched(ctx);
    await tabNotice(ctx, false);
    return [waiting, declined, ctx.save("native.json", JSON.stringify({ initial, final: await permissions(ctx), touchId: true, cancelled: true, declined: true, setup: false, noticeProjection: ["absent", "open", "open", "absent", "absent"] }))];
  },
};
