// Phone approve: while the phone remote is on, a program's ask the Connect window shows, here a model
// delegation from `enclavis-connect delegate`, also goes to the paired phone. The phone answers it
// only with a fresh passkey bound to that ask and its plan, and the first answer wins, from the window
// or the phone. Activity names who answered, Approve or Decline. With the window closed the phone alone
// answers; with the remote off too, nothing asks. A stuck OpenCode never holds the phone's ask list,
// and an ask past its five minutes takes no answer. The credential goes only into the file the command names; it is never printed or saved as evidence.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startFixtures } from "../lib/fixtures.mjs";
import { both, home, pause, phoneSteps, rows, signs } from "../lib/phone.mjs";
import { fail } from "../lib/scratch.mjs";
import { connectModelAndNotes } from "../lib/setup.mjs";
import { asWindow, programAskShown, takeSeat } from "../lib/window-seat.mjs";

export const title = "Phone approve: a paired phone answers a program's ask with its passkey";
export const needs = [];

const secrets = [];
const hide = (text) => secrets.reduce((shown, secret) => shown.split(secret).join("[delegation]"), String(text));
const CREDENTIAL = /^ecd_[A-Za-z0-9_-]{43}\n$/;
const waitingWords = "Waiting for Approve in the Connect window or on your phone.";
const declineWords = "You declined, so Connect gave nothing.";

/** Starts `enclavis-connect delegate` for a label; it waits for an answer. */
const delegate = (ctx, state, name, label, code = 0, timeoutMs = undefined) => {
  const file = join(ctx.work, `${name}.key`);
  const line = `enclavis-connect delegate "${label}" --models ${state.model} --to-file ${file}`;
  const running = ctx.type(line, { timeoutMs }).then((result) => {
    const path = ctx.save(`${name}-delegate.txt`, hide(`$ ${line}\nexit ${result.code}\n--- stdout\n${result.out}\n--- stderr\n${result.err}`));
    if (result.code !== code) fail(`"${line}" ended with exit ${result.code}, not ${code}.`, path);
    if (/ecd_[A-Za-z0-9_-]{20}/.test(result.out + result.err)) fail(`"${line}" printed a credential.`, path);
    return { ...result, path };
  });
  return { file, running, words: `Let “${label}” use only ${state.model} of your models for 1 hour` };
};
/** The credential file: mode 0600, owned here, one credential. */
const credentialIn = (ctx, name, file) => {
  const found = lstatSync(file);
  const text = readFileSync(file, "utf8");
  const ok = found.isFile() && (found.mode & 0o777) === 0o600 && found.uid === process.getuid() && CREDENTIAL.test(text);
  if (CREDENTIAL.test(text)) secrets.push(text.trim());
  const path = ctx.save(`${name}-file.txt`, `mode ${(found.mode & 0o777).toString(8)}\nowner is this user: ${found.uid === process.getuid()}\nholds one delegation credential: ${CREDENTIAL.test(text)}\n`);
  if (!ok) fail(`The credential file for ${name} is not a 0600 file holding one credential.`, path);
  return { token: text.trim(), path };
};
/** The model ids a delegation's credential lists, kept with the credential hidden. Without the given model, the journey stops. */
const models = async (ctx, state, name, token, model = state.model) => {
  const answer = await fetch(`${state.door}/v1/models`, { headers: { authorization: `Bearer ${token}` } });
  const text = await answer.text();
  const path = ctx.save(`${name}-models.txt`, hide(`GET /v1/models\n--- answered ${answer.status}\n${text}`));
  const ids = answer.status === 200 ? (JSON.parse(text).data ?? []).map((each) => each.id) : [];
  if (ids.length === 0 || (model !== undefined && !ids.includes(model))) fail(`The model list with the ${name} delegation did not list the model.`, path);
  return { ids, path };
};
/** One request as the phone app sends it, over its link to the Mac, with any headers given. */
const phoneCall = (browser, path, init = {}) => browser.evaluate(`fetch(${JSON.stringify(path)}, ${JSON.stringify(init)}).then(async (answer) => ({ status: answer.status, body: await answer.text() }), (error) => ({ status: 0, body: String(error) }))`)
  .catch((error) => ({ status: 0, body: String(error.message ?? error) }));
// The journey asks the phone for the ask's own session, which only Connect answers. The request names the ask and the plan's digest, which anyone who reads the plan can work out.
const askOnPhone = (state, askId, label) => {
  const digest = createHash("sha256").update(JSON.stringify([label, null, [state.model]])).digest("hex");
  return { sessionID: `ses_prog${askId}`, id: `per_prog${askId}.${digest}` };
};
const phoneSession = async (browser, ask) => {
  const answer = await phoneCall(browser, `/api/session/${ask.sessionID}`);
  const time = answer.status === 200 ? JSON.parse(answer.body).data?.time : undefined;
  return { ...answer, waits: time !== undefined && time.archived === undefined };
};
/** Waits until the phone holds the ask the window shows. */
const phoneAskFor = async (ctx, state, name, label) => {
  const { ask: shown, path: window } = await programAskShown(ctx, state, name);
  const ask = askOnPhone(state, shown.askId, label);
  let now;
  for (const deadline = Date.now() + 20_000; Date.now() < deadline; await pause(300)) {
    now = await phoneSession(state.browser, ask);
    if (now.waits) return { ask, shown, window, path: ctx.save(`${name}-phone-ask.json`, now.body) };
  }
  fail("The ask did not reach the phone.", ctx.save(`${name}-phone-ask.txt`, `${now?.status} ${now?.body}`));
};
/** Waits for the ask's Home row on the phone: Connect's own logo, never a harness's or the home folder's avatar. */
const homeRow = async (ctx, browser, name, ask) => {
  if (!(await browser.text()).includes("All projects")) await home(browser);
  let row;
  for (const deadline = Date.now() + 20_000; !row && Date.now() < deadline; await pause(300)) row = (await rows(browser)).find((each) => each.session === ask.sessionID);
  const path = ctx.save(`${name}-home-row.json`, JSON.stringify(row ?? await rows(browser), null, 2));
  if (!row) fail("Home on the phone has no row for the ask.", path, await browser.shot(`${name}-no-row`));
  if (row.harness !== "connect" || row.logo !== "svg" || !row.text.includes("Delegate your models")) fail("The ask's row does not show the Connect logo.", path, await browser.shot(`${name}-row-logo`));
  return { row, path };
};
/** Opens the ask on the phone, as a thumb does: Home, then the row with Connect's logo. */
const openAsk = async (ctx, browser, name, ask) => {
  const { row } = await homeRow(ctx, browser, name, ask);
  for (const [type, touchPoints] of [["touchStart", [row]], ["touchEnd", []]]) await browser.send("Input.dispatchTouchEvent", { type, touchPoints });
  await browser.see("A program on your Mac asks", { name: `${name}-no-dock` });
};
/** The open program session as the phone shows it: its view tabs, and Connect's logo in the header and the place line. */
const sessionChrome = (browser) => browser.evaluate(`(() => {
  const shown = (node) => !!node && node.getBoundingClientRect().height > 0;
  const tabs = document.querySelector("[data-slot=session-mobile-view-tabs]");
  const place = document.querySelector("[data-slot=enclavis-connect-location]");
  return { tabs: shown(tabs) ? tabs.innerText.trim().split("\\n").map((each) => each.trim()).filter(Boolean) : null, place: shown(place) ? place.innerText.trim() : null, logos: [...document.querySelectorAll("[data-slot=enclavis-harness-logo][data-harness=connect]")].filter(shown).length, homeAvatar: [...document.querySelectorAll("[data-slot=session-location-bar], header")].some((each) => shown(each) && /\\bH\\b/.test(each.innerText)) };
})()`);
/** The phone's ask list, as the phone app asks for it, timed in the page. */
const askList = (browser) => browser.evaluate(`(async () => { const start = performance.now(); try { const answer = await fetch("/api/permission/request"); const body = await answer.text(); return { status: answer.status, ms: Math.round(performance.now() - start), body }; } catch (error) { return { status: 0, ms: Math.round(performance.now() - start), body: String(error) }; } })()`);
/** The program ask the phone lists, read from its ask list alone, so no window is needed. */
const listedAsk = async (ctx, browser, name) => {
  let now;
  for (const deadline = Date.now() + 20_000; Date.now() < deadline; await pause(300)) {
    now = await askList(browser);
    const item = now.status === 200 ? JSON.parse(now.body).data?.find((each) => String(each.id).startsWith("per_prog")) : undefined;
    if (item) return { ask: { sessionID: item.sessionID, id: item.id }, listed: now, path: ctx.save(`${name}-phone-list.json`, JSON.stringify({ status: now.status, ms: now.ms, data: JSON.parse(now.body).data }, null, 2)) };
  }
  fail("The phone's ask list never showed the ask.", ctx.save(`${name}-phone-list.txt`, `${now?.status} ${now?.ms} ms ${now?.body}`));
};
/** The open ask as the phone shows it: its words, and its two buttons' widths. */
const dockNow = (browser) => browser.evaluate(`(() => {
  const dock = document.querySelector("[data-component=dock-prompt]") ?? document.body;
  const width = (words) => [...dock.querySelectorAll("button")].find((each) => each.innerText.trim() === words)?.getBoundingClientRect().width;
  return { text: dock.innerText, lines: [...dock.querySelectorAll("[data-enclavis=program-line]")].map((each) => each.innerText.trim()), mono: [...dock.querySelectorAll("code")].length, decline: width("Decline"), approve: width("Approve"), buttons: [...dock.querySelectorAll("button")].map((each) => each.innerText.trim()) };
})()`);
// OpenCode as a stand in: it answers like OpenCode 1.18, but while the stuck file is there it never answers
// its permission or question lists. It writes each request it gets, and its port, to a log in the run folder.
const standInOpenCode = (ctx) => {
  const log = join(ctx.dir, "opencode-stand-in.log");
  const stuck = join(ctx.dir, "opencode-stuck");
  const source = `#!${process.execPath}
const http = require("node:http"); const fs = require("node:fs");
const [log, stuck, work] = ${JSON.stringify([log, stuck, ctx.work])};
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("1.18.30"); process.exit(0); }
if (args[0] !== "serve") process.exit(0);
const note = (line) => fs.appendFileSync(log, new Date().toISOString() + " " + line + "\\n");
const lists = new Set(["/permission", "/question", "/session", "/agent"]);
const server = http.createServer((req, res) => {
  const path = req.url.split("?")[0];
  const held = fs.existsSync(stuck) && (path === "/permission" || path === "/question");
  note(req.method + " " + path + (held ? " held" : ""));
  if (held) return;
  const send = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
  if (path === "/global/health") return send(200, { healthy: true, version: "1.18.30" });
  if (path === "/project") return send(200, [{ id: "stand-in", worktree: work, time: { created: 1, updated: 1 } }]);
  if (path === "/experimental/session" || lists.has(path)) return send(200, []);
  if (path === "/session/status" || path === "/config") return send(200, {});
  if (path === "/config/providers") return send(200, { providers: [], default: {} });
  if (path === "/global/event") { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": open\\n\\n"); return; }
  send(404, {});
});
server.listen(0, "127.0.0.1", () => { note("port " + server.address().port); console.log("opencode server listening on http://127.0.0.1:" + server.address().port); });
process.on("SIGTERM", () => process.exit(0));
setInterval(() => { if (process.ppid === 1) process.exit(0); }, 1000);
`;
  const path = join(ctx.bin, "opencode");
  if (lstatSync(path, { throwIfNoEntry: false })) unlinkSync(path);
  writeFileSync(path, source, { mode: 0o755 });
  return { log, stuck };
};
const lastActivity = (ctx, name, wants) => ctx.check(name, `sqlite3 "${join(ctx.data, "connect.sqlite")}" "SELECT value_json, note FROM trust_changes WHERE key = 'browser_change' ORDER BY rowid DESC LIMIT 1"`, wants);
const delegations = async (ctx, name) => (await ctx.check(name, "enclavis-connect delegate list --json")).out;
/** A thumb on the dock's button with these words. */
const tapButton = async (ctx, browser, name, words) => {
  const box = await browser.evaluate(`(() => {
    const node = [...document.querySelectorAll("[data-component=dock-prompt] button")].find((each) => each.innerText.trim() === ${JSON.stringify(words)});
    if (!node) return null; const box = node.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  })()`);
  if (!box) fail(`The phone shows no ${words} button.`, await browser.shot(`${name}-no-${words.toLowerCase()}`));
  for (const [type, touchPoints] of [["touchStart", [box]], ["touchEnd", []]]) await browser.send("Input.dispatchTouchEvent", { type, touchPoints });
};
/** Waits until the window lists no program's ask. */
const windowClear = async (ctx, state, name) => {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; await pause(300)) {
    const read = await asWindow(ctx, state.seat, "browser_access.read", "query", {});
    if (read.status === 200 && !JSON.parse(read.text).asks?.some((item) => item.asker === "program")) return ctx.save(`${name}-window-clear.txt`, "The window lists no program ask.\n");
  }
  fail("The window still shows the ask.", ctx.save(`${name}-window-still.txt`, "A program ask still shows.\n"));
};
/** Waits until the ask's session on the phone has moved to the archive. */
const phoneClear = async (ctx, browser, name, ask) => {
  let now;
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; await pause(300)) {
    now = await phoneSession(browser, ask);
    if (now.status === 200 && JSON.parse(now.body).data?.time?.archived !== undefined) return ctx.save(`${name}-phone-clear.json`, now.body);
  }
  fail("The ask stays on the phone.", ctx.save(`${name}-phone-still.txt`, `${now?.status} ${now?.body}`));
};

export const steps = [
  {
    setup: "Connect has a stand in model. Its window is a stand in that passes Connect's peer check and holds the window seat on the socket. OpenCode on the Mac is a stand in that can hang.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      state.door = `http://127.0.0.1:${ctx.env.ENCLAVIS_CONNECT_HARNESS_PORT}`;
      const setup = await connectModelAndNotes(ctx, state.fixtures);
      // The model's id, as a program would learn it: a headless delegation's model list, then revoked.
      const probe = join(ctx.work, "probe.key");
      await ctx.check("probe-delegate", `enclavis-connect delegate "Probe" --to-file ${probe} --confirm`, "Saved the delegation");
      state.model = (await models(ctx, state, "probe", credentialIn(ctx, "probe", probe).token)).ids[0];
      await ctx.check("probe-revoke", 'enclavis-connect delegate revoke "Probe"');
      const standIn = join(ctx.dir, "window-stand-in");
      writeFileSync(standIn, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      ctx.env.ENCLAVIS_CONNECT_WINDOW_PATH = standIn;
      state.opencode = standInOpenCode(ctx);
      await ctx.stopConnect(); await ctx.start();
      state.seat = await takeSeat(ctx);
      ctx.onStop(() => state.seat.release?.());
      const held = ctx.save("seat.txt", `window seat: ${state.seat.status}\n`);
      if (state.seat.status !== 200) fail("The window stand in did not get the seat.", held);
      return [...setup, held];
    },
  },
  ...phoneSteps,
  {
    user: "Types the six digits on the Mac: enclavis-connect devices phone confirm <code>.",
    see: "Connect says the phone is paired, and the phone opens its list.",
    run: async (ctx, state) => {
      const confirmed = await ctx.check("phone-confirm", `enclavis-connect devices phone confirm ${state.code} --confirm`, "The phone is paired");
      await state.browser.see("All projects", { timeoutMs: 60_000, name: "no-list" });
      state.device = (await ctx.check("device-name", `sqlite3 "${join(ctx.data, "connect.sqlite")}" "SELECT name FROM paired_devices WHERE kind = 'phone' AND removed_at IS NULL"`)).out.trim();
      return [confirmed.path];
    },
  },
  {
    user: "A program on the Mac runs enclavis-connect delegate \"Laptop\" --models <model> --to-file laptop.key. The owner opens its row on the phone.",
    see: "The command waits for Approve in the window or on the phone. The phone shows the ask in Connect's words, with Decline and Approve the same width.",
    run: async (ctx, state) => {
      const { browser } = state;
      state.laptop = delegate(ctx, state, "laptop", "Laptop");
      const phone = await phoneAskFor(ctx, state, "laptop", "Laptop");
      state.laptop.ask = phone.ask;
      const { path: row } = await homeRow(ctx, browser, "laptop", phone.ask);
      const rowShots = await both(browser, "phone-home-row");
      await openAsk(ctx, browser, "laptop", phone.ask);
      const chrome = await sessionChrome(browser);
      const looks = ctx.save("laptop-session.json", JSON.stringify(chrome, null, 2));
      if (!chrome.tabs || chrome.tabs.includes("Changes")) fail("A program's session shows a Changes tab, or no view tabs.", looks, await browser.shot("laptop-changes"));
      if (chrome.place !== "Connect" || chrome.logos < 2 || chrome.homeAvatar) fail("The program's session does not show Connect's logo where the home avatar was.", looks, await browser.shot("laptop-logo"));
      const dock = await dockNow(browser);
      const path = ctx.save("laptop-dock.json", JSON.stringify(dock, null, 2));
      if (!dock.lines.includes(state.laptop.words)) fail("The phone does not show the line Connect named.", path, await browser.shot("laptop-no-line"));
      if (!dock.decline || dock.decline !== dock.approve) fail("Decline and Approve are not one width.", path, await browser.shot("laptop-widths"));
      if (dock.buttons.some((words) => /Deny|Allow/.test(words))) fail("The phone offers Allow or Deny on a program's ask.", path);
      return [phone.window, phone.path, row, ...rowShots, looks, path, ...await both(browser, "phone-ask")];
    },
  },
  {
    user: "Taps Approve and confirms with Face ID.",
    see: "The command saves the delegation to a 0600 file, its credential lists the model, the window's ask clears, and Activity says the phone approved it.",
    run: async (ctx, state) => {
      const { browser } = state;
      // The presence answer the phone sends, kept in the page only, to replay later.
      await browser.evaluate(`(() => { const set = Headers.prototype.set; window.sentPresence = []; Headers.prototype.set = function (name, value) { if (String(name).toLowerCase() === "x-enclavis-presence") window.sentPresence.push(value); return set.call(this, name, value); }; })()`);
      const before = await signs(browser, state);
      await tapButton(ctx, browser, "laptop", "Approve");
      const made = await state.laptop.running;
      if (!made.err.includes(waitingWords)) fail("The command did not say it waits for the window or the phone.", made.path);
      if (!made.out.includes(`Saved the delegation "Laptop" to ${state.laptop.file}`)) fail("The command did not say what it saved.", made.path);
      const after = await signs(browser, state);
      const signed = ctx.save("laptop-passkey.txt", `passkey signatures before ${before}, after ${after}\n`);
      if (after <= before) fail("The phone answered without its passkey.", signed);
      const kept = credentialIn(ctx, "laptop", state.laptop.file);
      const listed = await models(ctx, state, "laptop", kept.token);
      const activity = await lastActivity(ctx, "laptop-activity", `approved by you on your phone “${state.device}”`);
      const left = await windowClear(ctx, state, "laptop");
      const phoneLeft = await phoneClear(ctx, browser, "laptop", state.laptop.ask);
      const ledger = await ctx.check("laptop-phone-ledger", `sqlite3 "${join(ctx.data, "connect.sqlite")}" "SELECT stage, operation, status FROM phone_actions WHERE operation LIKE 'permission.reply%' ORDER BY rowid"`, "answered|permission.reply with passkey|204");
      return [made.path, signed, kept.path, listed.path, activity.path, left, phoneLeft, ledger.path];
    },
  },
  {
    user: "Another program asks for \"Declined box\". Something sends a wrong plan digest, then replays the Face ID answer the phone sent before. The owner taps Decline and confirms with Face ID.",
    see: "The wrong digest and the replay are refused and the ask still waits. Decline writes no file, makes no delegation, and Activity says the phone declined it.",
    run: async (ctx, state) => {
      const { browser } = state;
      const declined = delegate(ctx, state, "declined", "Declined box", 1);
      const { ask, path: shown } = await phoneAskFor(ctx, state, "declined", "Declined box");
      const reply = `/api/session/${ask.sessionID}/permission/`;
      const wrong = await phoneCall(browser, `${reply}${ask.id.replace(/\.[^.]+$/, ".0000")}/reply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision: "once" }) });
      const sent = await browser.evaluate("window.sentPresence ?? []");
      if (sent.length === 0) fail("The phone sent no Face ID answer to replay.", shown);
      const replayed = await phoneCall(browser, `${reply}${ask.id}/reply`, { method: "POST", headers: { "content-type": "application/json", "x-enclavis-presence": sent.at(-1) }, body: JSON.stringify({ decision: "once" }) });
      const still = (await phoneSession(browser, ask)).waits;
      const refused = ctx.save("declined-refused.txt", `wrong digest: ${wrong.status} ${wrong.body}\nreplayed Face ID answer: ${replayed.status} ${replayed.body}\nthe ask still waits: ${still}\n`);
      if (wrong.status !== 409 || replayed.status !== 403 || !replayed.body.includes("phone_presence_refused") || !still) fail("A wrong digest or a replayed answer was not refused.", refused);
      await openAsk(ctx, browser, "declined", ask);
      const before = await signs(browser, state);
      await tapButton(ctx, browser, "declined", "Decline");
      const ended = await declined.running;
      if (!ended.err.includes(declineWords)) fail("The command did not say it gave nothing.", ended.path);
      const after = await signs(browser, state);
      const signed = ctx.save("declined-passkey.txt", `passkey signatures before ${before}, after ${after}\nfile written: ${existsSync(declined.file)}\n`);
      if (after <= before || existsSync(declined.file)) fail("Decline went without the passkey, or wrote a file.", signed);
      const list = await delegations(ctx, "declined-list");
      if (list.includes("Declined box")) fail("Decline made a delegation.", ctx.save("declined-list.json", list));
      const activity = await lastActivity(ctx, "declined-activity", `declined by you on your phone “${state.device}”`);
      return [shown, refused, ended.path, signed, activity.path, await phoneClear(ctx, browser, "declined", ask)];
    },
  },
  {
    user: "A third program asks for \"Window box\". The owner approves it in the Connect window first, then the phone sends its own answer.",
    see: "The window's Approve saves the file. The phone's answer is refused because the ask no longer waits, and the ask leaves the phone. Activity says it was approved in the app.",
    run: async (ctx, state) => {
      const { browser } = state;
      const asked = delegate(ctx, state, "window", "Window box");
      const { ask, shown, window, path: onPhone } = await phoneAskFor(ctx, state, "window", "Window box");
      const approved = await asWindow(ctx, state.seat, "browser_access.change", "commit", { op: "approve", askId: shown.askId });
      const made = await asked.running;
      const kept = credentialIn(ctx, "window", asked.file);
      const listed = await models(ctx, state, "window", kept.token);
      const late = await phoneCall(browser, `/api/session/${ask.sessionID}/permission/${ask.id}/reply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision: "once" }) });
      const path = ctx.save("window-first.txt", `window approve: ${approved.status}\nphone answer after: ${late.status} ${late.body}\n`);
      if (approved.status !== 200 || late.status !== 409) fail("The first answer did not win.", path);
      const activity = await lastActivity(ctx, "window-activity", "approved by you in the app");
      return [window, onPhone, made.path, kept.path, listed.path, path, activity.path, await phoneClear(ctx, browser, "window", ask)];
    },
  },
  {
    user: "OpenCode on the Mac hangs and never answers its asks. A program asks for \"Stuck box\". The phone opens its ask list. The owner then declines in the Connect window.",
    see: "The phone's ask list comes back in under 2 seconds and holds Connect's ask. The window's Decline ends it, and Activity says it was declined in the app.",
    run: async (ctx, state) => {
      const { browser } = state;
      writeFileSync(state.opencode.stuck, "");
      const asked = delegate(ctx, state, "stuck", "Stuck box", 1);
      const { ask: shown } = await programAskShown(ctx, state, "stuck");
      const ask = askOnPhone(state, shown.askId, "Stuck box");
      const listed = await askList(browser);
      const log = readFileSync(state.opencode.log, "utf8");
      const port = [...log.matchAll(/port (\d+)/g)].at(-1)?.[1];
      // The control: OpenCode itself, asked directly, does not answer its permission list.
      const direct = await fetch(`http://127.0.0.1:${port}/permission`, { signal: AbortSignal.timeout(3_000) }).then((answer) => `answered ${answer.status}`, (error) => `no answer: ${error.name}`);
      const ids = listed.status === 200 ? JSON.parse(listed.body).data.map((each) => each.id) : [];
      const path = ctx.save("stuck-list.txt", `phone ask list: ${listed.status} in ${listed.ms} ms\nids: ${ids.join(", ")}\nholds Connect's ask: ${ids.includes(ask.id)}\nOpenCode asked directly for its list: ${direct}\nOpenCode held its list for the phone: ${/GET \/permission held/.test(log)}\n`);
      if (!direct.startsWith("no answer") || !/GET \/permission held/.test(log)) fail("OpenCode was not stuck, so the check proves nothing.", path);
      if (listed.status !== 200 || listed.ms >= 2_000 || !ids.includes(ask.id)) fail("A stuck OpenCode held the phone's ask list, or the list lost Connect's ask.", path);
      unlinkSync(state.opencode.stuck);
      const declined = await asWindow(ctx, state.seat, "browser_access.change", "commit", { op: "decline", askId: shown.askId });
      const ended = await asked.running;
      if (declined.status !== 200 || !ended.err.includes(declineWords) || existsSync(asked.file)) fail("The window's Decline did not end it.", ended.path);
      const activity = await lastActivity(ctx, "stuck-activity", "declined by you in the app");
      return [path, ctx.save("opencode-stand-in.log", log), ended.path, activity.path, await phoneClear(ctx, browser, "stuck", ask)];
    },
  },
  {
    user: "The owner is away and the Connect window is closed. A program asks for \"Away box\". The owner opens its row on the phone, taps Approve and confirms with Face ID.",
    see: "The command waits for Approve on the phone alone. The phone's Approve saves the delegation to a 0600 file, its credential lists the model, and Activity says the phone approved it.",
    run: async (ctx, state) => {
      const { browser } = state;
      state.seat.release();
      await pause(500);
      const asked = delegate(ctx, state, "away", "Away box");
      const { ask, path: listed } = await listedAsk(ctx, browser, "away");
      await openAsk(ctx, browser, "away", ask);
      const before = await signs(browser, state);
      await tapButton(ctx, browser, "away", "Approve");
      const made = await asked.running;
      if (!made.err.includes("Waiting for Approve on your phone.")) fail("The command did not say it waits for the phone alone.", made.path);
      const after = await signs(browser, state);
      const signed = ctx.save("away-passkey.txt", `passkey signatures before ${before}, after ${after}\n`);
      if (after <= before) fail("The phone answered without its passkey.", signed);
      const kept = credentialIn(ctx, "away", asked.file);
      const listedModels = await models(ctx, state, "away", kept.token);
      const activity = await lastActivity(ctx, "away-activity", `approved by you on your phone “${state.device}”`);
      const phoneLeft = await phoneClear(ctx, browser, "away", ask);
      state.seat = await takeSeat(ctx);
      return [listed, made.path, signed, kept.path, listedModels.path, activity.path, phoneLeft, ctx.save("away-seat.txt", `window seat taken again: ${state.seat.status}\n`)];
    },
  },
  {
    user: "A program asks for \"Late box\". Nobody answers for five minutes. Then the phone sends Approve.",
    see: "Before the five minutes end the ask waits on the phone. After, the command says nobody answered, the phone's answer is refused before any Face ID, no file is written, and no delegation is made.",
    run: async (ctx, state) => {
      const { browser } = state;
      const asked = delegate(ctx, state, "late", "Late box", 1, 420_000);
      const { ask } = await phoneAskFor(ctx, state, "late", "Late box");
      // The phone app's own fetch, which asks Face ID for itself whenever the Mac wants it.
      const early = (await phoneSession(browser, ask)).waits;
      const ended = await asked.running;
      const before = await signs(browser, state);
      const late = await phoneCall(browser, `/api/session/${ask.sessionID}/permission/${ask.id}/reply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision: "once" }) });
      const after = await signs(browser, state);
      const list = await delegations(ctx, "late-list");
      const path = ctx.save("late.txt", `the ask waits on the phone before five minutes: ${early}\nApprove after five minutes: ${late.status} ${late.body.slice(0, 200)}\npasskey signatures before ${before}, after ${after}\nfile written: ${existsSync(asked.file)}\ndelegation made: ${list.includes("Late box")}\n`);
      if (!early) fail("The ask did not wait on the phone while it was live.", path);
      if (!ended.err.includes("Nobody answered in time, so Connect gave nothing.")) fail("The command did not say nobody answered.", ended.path);
      if (late.status !== 409 || !late.body.includes("phone_not_waiting") || after !== before || existsSync(asked.file) || list.includes("Late box")) fail("The phone's late answer was taken, or something was written.", path);
      return [ended.path, path, await phoneClear(ctx, browser, "late", ask)];
    },
  },
  {
    user: "Turns the phone remote off. A program asks for \"Off box\", and the owner declines it in the window. Then the window closes and a program asks for \"Closed box\".",
    see: "The command waits for the window only, the ask never reaches the phone, and the window's Decline ends it, said in Activity. With the window closed and the remote off, nothing is asked and nothing is written.",
    run: async (ctx, state) => {
      const { browser } = state;
      const off = await ctx.check("phone-off", "enclavis-connect devices phone off --confirm");
      const asked = delegate(ctx, state, "remote-off", "Off box", 1);
      const shown = await programAskShown(ctx, state, "remote-off");
      const phone = await phoneSession(browser, askOnPhone(state, shown.ask.askId, "Off box"));
      const declined = await asWindow(ctx, state.seat, "browser_access.change", "commit", { op: "decline", askId: shown.ask.askId });
      const ended = await asked.running;
      const path = ctx.save("remote-off.txt", `phone asks: ${phone.status} ${phone.body.slice(0, 300)}\nwindow decline: ${declined.status}\n`);
      if (phone.status !== 409 || !phone.body.includes("phone_remote_off")) fail("The ask reached the phone with the remote off.", path);
      if (!ended.err.includes("Waiting for Approve in the Connect window.") || ended.err.includes("on your phone")) fail("The command did not wait for the window only.", ended.path);
      if (!ended.err.includes(declineWords) || existsSync(asked.file)) fail("The window's Decline did not end it.", ended.path);
      const activity = await lastActivity(ctx, "remote-off-activity", "declined by you in the app");
      state.seat.release();
      await pause(500);
      const closed = delegate(ctx, state, "closed", "Closed box", 1);
      const refused = await closed.running;
      const closedPath = ctx.save("closed.txt", `file written: ${existsSync(closed.file)}\nwaited for an answer: ${refused.err.includes("Waiting for Approve")}\n`);
      if (existsSync(closed.file) || refused.err.includes("Waiting for Approve")) fail("With the remote off and no window, the command still waited or wrote a file.", refused.path, closedPath);
      const console = ctx.save("phone-console.txt", state.console.join("\n") || "none\n");
      return [off.path, shown.path, path, ended.path, activity.path, refused.path, closedPath, console];
    },
  },
];
