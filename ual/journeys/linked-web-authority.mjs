// Linked web authority: the Enclavis web that a Link Enclavis press paired is the owner's seat. Its
// model change, trust change, session reading, session import and cloud computer pairing run at once,
// with no ask in the Connect window, and Activity says each came over the link. An ordinary phone
// that offers the same name still asks the owner, or is refused, as before. A yes to a harness's own
// ask over the link needs no passkey, while the owner's Touch ID rule still asks for one. "A yes needs
// your own click or key" asks the same way, but a Connect with no window refuses to turn it on.
// The web here is Node 24 with sealed-link-web over the real relay. Claude Code is never run:
// ual/lib/claude-hook.mjs feeds its hook. The model is a loopback stand in; no model runs.
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { bash, behavior, hook, saved } from "../lib/claude-hook.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { pause, relay } from "../lib/phone.mjs";
import { fail, repo } from "../lib/scratch.mjs";
import { claudeCodeSession } from "../lib/sessions.mjs";
import { asWindow, takeSeat } from "../lib/window-seat.mjs";
import { pairPhone, phone, shaped } from "./cloud-computer-pair.mjs";

export const title = "The linked Enclavis web is the seat";
export const needs = [];

const WEB = "Enclavis web";
const PAST = "22222222-2222-4222-8222-222222222222";
const WEB_ASK = "Ask before a harness uses the web";
const web = await import(join(repo, "packages/sealed-link-web/dist/index.js"));

// A passkey as a phone offers it: a COSE P-256 public key, with an id.
const passkey = () => {
  const { x, y } = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "jwk" });
  const cose = Buffer.concat([Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]), Buffer.from(x, "base64url"), Buffer.from([0x22, 0x58, 0x20]), Buffer.from(y, "base64url")]);
  return { id: Buffer.from("ual-linked-passkey").toString("base64url"), publicKey: cose.toString("base64url") };
};
const window = async (ctx, state, name, actionId, operation, input) => {
  const answer = await asWindow(ctx, state.seat, actionId, operation, input);
  return { ...answer, path: ctx.save(`${name}.txt`, `window: ${actionId} ${operation} ${JSON.stringify(input)}\n${answer.status}\n${answer.text}`) };
};
/** The window presses Link Enclavis: a pairing marked as the Enclavis link. The web pairs and the owner types its six digits in the window. */
export const linkEnclavis = async (ctx, state) => {
  const own = web.newKeyPair();
  const asked = await window(ctx, state, "link-pair", "devices.phone", "commit", { op: "pair", enclavis: true });
  const invite = web.readInvite(new URL(JSON.parse(asked.text).link).hash);
  let code;
  const paired = web.pairDevice(web.relayOf(relay), invite, own, WEB, (shown) => { code = shown; }, passkey()).then((done) => done, (error) => ({ error: error.message }));
  for (let tries = 0; tries < 100 && code === undefined; tries += 1) await pause(300);
  if (!/^\d{6}$/.test(code ?? "")) fail("The web did not show six digits.", asked.path);
  // The web shows its digits as it sends its last handshake message, so the Mac may not hold it yet: as a person, type again.
  let confirmed;
  for (let tries = 0; tries < 20; tries += 1) {
    confirmed = await window(ctx, state, "link-confirm", "devices.phone", "commit", { op: "confirm", code });
    if (!confirmed.text.includes("No phone is waiting")) break;
    await pause(300);
  }
  const done = await Promise.race([paired, pause(30_000).then(() => ({ error: "still waiting for Connect" }))]);
  const path = ctx.save("link-web.json", JSON.stringify(done, null, 2));
  if (confirmed.status !== 200 || done.deviceId === undefined) fail("The Enclavis web did not pair.", asked.path, confirmed.path, path);
  const link = web.createLink({ relay: web.relayOf(relay), route: invite.route, macKey: invite.macKey, own });
  ctx.onStop(() => link.close());
  return { link, deviceId: done.deviceId, paths: [asked.path, confirmed.path, path] };
};
/** What Connect keeps, read only: Activity's change rows, the phone actions and the waiting asks. */
export const kept = (ctx, name) => {
  const db = new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly: true });
  try {
    const found = {
      activity: db.prepare("SELECT value_json AS label, note FROM trust_changes WHERE scope = 'program' ORDER BY seq").all().map((row) => ({ label: JSON.parse(row.label), note: row.note })),
      marks: db.prepare("SELECT value_json AS device FROM trust_changes WHERE key = 'enclavis_link' ORDER BY seq").all().map((row) => JSON.parse(row.device)),
      actions: db.prepare("SELECT device_id AS device, stage, operation, status FROM phone_actions WHERE operation LIKE 'control:%' ORDER BY rowid").all(),
    };
    return { ...found, path: ctx.save(`${name}.json`, JSON.stringify(found, null, 2)) };
  } finally { db.close(); }
};
const programAsks = async (ctx, state, name) => {
  const read = await asWindow(ctx, state.seat, "browser_access.read", "query", {});
  const asks = (JSON.parse(read.text).asks ?? []).filter((item) => item.asker === "program");
  return { asks, path: ctx.save(`${name}.json`, JSON.stringify(asks, null, 2)) };
};
/** One change over the link: it answers approved at once, no ask waits, and Activity has its row, named for the link. */
const linked = async (ctx, state, name, actionId, operation, input, label, words) => {
  const sent = await phone(ctx, state.web.link, name, actionId, operation, input);
  if (sent.status !== 200 || sent.body?.state !== "approved") fail(`${actionId} over the link did not answer approved at once.`, sent.path);
  const waiting = await programAsks(ctx, state, `${name}-window-asks`);
  if (waiting.asks.length !== 0) fail(`${actionId} over the link made an ask in the window.`, waiting.path);
  const { activity, path } = kept(ctx, `${name}-activity`);
  const row = activity.at(-1);
  if (row?.label !== label || row.note !== `${words}. Asked by ${WEB}, approved by you over the Enclavis link ${state.web.deviceId}`) fail(`Activity does not say the link asked for "${words}".`, path);
  return { body: sent.body, paths: [sent.path, waiting.path, path] };
};
/** The same change from the ordinary phone: it waits for the owner, who declines, or is refused. */
const ordinary = async (ctx, state, name, actionId, operation, input) => {
  const sent = await phone(ctx, state.phone.link, name, actionId, operation, input);
  if (sent.status === 200 && sent.body?.state === "waiting") {
    const pressed = await window(ctx, state, `${name}-decline`, "browser_access.change", "commit", { op: "decline", askId: sent.body.askId });
    if (pressed.status !== 200) fail("The window's Decline was refused.", sent.path, pressed.path);
    return { said: "waiting, then declined in the window", paths: [sent.path, pressed.path] };
  }
  return { said: `${sent.status} ${sent.body?.error ?? JSON.stringify(sent.body)}`, paths: [sent.path] };
};
/** Claude Code asks to run a command; Connect holds it for the phone, and the link reads it from the phone's list. */
const heldAsk = async (ctx, state, command) => {
  const ask = { hook_event_name: "PermissionRequest", ...bash(command) };
  const asking = hook(ctx, ask);
  for (let tries = 0; tries < 40; tries += 1) {
    const answer = await state.web.link.request("GET", "/api/permission/request");
    const listed = JSON.parse(Buffer.from(answer.body).toString("utf8"));
    const item = (listed.data ?? listed).find?.((each) => (each.resources ?? []).includes(command));
    if (item) return { ask, asking, item, path: ctx.save(`held-${command.replace(/\W+/g, "-")}.json`, JSON.stringify(item, null, 2)) };
    await pause(500);
  }
  fail(`Connect did not hold Claude Code's ask to run ${command} for the phone.`, saved(ctx, "hook-not-held.txt", ask, await asking));
};
const reply = async (ctx, state, name, item, decision) => {
  const answer = await state.web.link.request("POST", `/api/session/${item.sessionID}/permission/${item.id}/reply`, { decision });
  const text = Buffer.from(answer.body).toString("utf8");
  return { status: answer.status, text, path: ctx.save(`${name}.txt`, `POST /api/session/${item.sessionID}/permission/${item.id}/reply {"decision":"${decision}"}\n${answer.status}\n${text}`) };
};
// OpenCode 1.18 as a stand in: one session in the work folder, with two asks of its own that no setting answers.
// It writes each answer it gets to a log in the run folder, and drops that ask.
const standInOpenCode = (ctx) => {
  const log = join(ctx.dir, "opencode-replies.log");
  const source = `#!${process.execPath}
const http = require("node:http"); const fs = require("node:fs");
const [log, work] = ${JSON.stringify([log, ctx.work])};
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("1.18.30"); process.exit(0); }
if (args[0] !== "serve") process.exit(0);
const asks = ["touch opencode-yes.txt", "touch opencode-press.txt"].map((command, index) => ({ id: "per_standin_" + index, sessionID: "ses_standin", permission: "bash", patterns: [command], always: [], metadata: {} }));
const server = http.createServer((req, res) => {
  const path = req.url.split("?")[0];
  const send = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
  const answered = path.match(/^\\/permission\\/([^/]+)\\/reply$/);
  if (answered && req.method === "POST") {
    let body = ""; req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => { fs.appendFileSync(log, answered[1] + " " + body + "\\n"); const at = asks.findIndex((each) => each.id === answered[1]); if (at >= 0) asks.splice(at, 1); send(200, true); });
    return;
  }
  if (path === "/global/health") return send(200, { healthy: true, version: "1.18.30" });
  if (path === "/project") return send(200, [{ id: "stand-in", worktree: work, time: { created: 1, updated: 1 } }]);
  if (path === "/experimental/session") return send(200, [{ id: "ses_standin", projectID: "stand-in", directory: work, title: "Stand in", time: { created: 1, updated: 1 } }]);
  if (path === "/permission") return send(200, asks);
  if (path === "/question" || path === "/session" || path === "/agent") return send(200, []);
  if (path === "/session/status" || path === "/config") return send(200, {});
  if (path === "/config/providers") return send(200, { providers: [], default: {} });
  if (path === "/global/event") { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": open\\n\\n"); return; }
  send(404, {});
});
server.listen(0, "127.0.0.1", () => { console.log("opencode server listening on http://127.0.0.1:" + server.address().port); });
process.on("SIGTERM", () => process.exit(0));
setInterval(() => { if (process.ppid === 1) process.exit(0); }, 1000);
`;
  const path = join(ctx.bin, "opencode");
  if (lstatSync(path, { throwIfNoEntry: false })) unlinkSync(path);
  writeFileSync(path, source, { mode: 0o755 });
  return log;
};
/** One of OpenCode's own asks, as the link reads it from the phone's list. */
const openCodeAsk = async (ctx, state, command) => {
  let listed;
  for (let tries = 0; tries < 40; tries += 1) {
    const answer = await state.web.link.request("GET", "/api/permission/request");
    listed = JSON.parse(Buffer.from(answer.body).toString("utf8"));
    const item = (listed.data ?? listed).find?.((each) => each.sessionID === "ses.opencode.ses_standin" && (each.resources ?? []).includes(command));
    if (item) return { item, path: ctx.save(`opencode-${command.replace(/\W+/g, "-")}.json`, JSON.stringify(item, null, 2)) };
    await pause(500);
  }
  fail(`The link's list does not show OpenCode's ask to run ${command}.`, ctx.save("opencode-not-listed.json", JSON.stringify(listed, null, 2)));
};
const openCodeReplies = (ctx, state, name) => {
  const text = existsSync(state.opencode) ? readFileSync(state.opencode, "utf8") : "";
  return { text, path: ctx.save(`${name}.log`, text) };
};

export const steps = [
  {
    setup: "A loopback model service with echo and echo-b. Connect restarts with its window beside it, the window takes its seat, the owner adds the service as Work models, and Connect points at the relay with the phone remote on. A Claude Code session exists in ~/work/linked-app, and OpenCode holds two asks in its own session there.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      state.fixtures.model.ids = ["echo-b"];
      ctx.onStop(() => state.fixtures.stop());
      const standIn = join(ctx.dir, "window-stand-in");
      writeFileSync(standIn, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      ctx.env.ENCLAVIS_CONNECT_WINDOW_PATH = standIn;
      state.opencode = standInOpenCode(ctx);
      await ctx.stopConnect();
      const started = await ctx.start();
      state.seat = await takeSeat(ctx);
      ctx.onStop(() => state.seat.release?.());
      if (state.seat.status !== 200) fail("The window did not get its seat.", ctx.save("seat.txt", `${state.seat.status}\n${state.seat.text ?? ""}`));
      const added = await ctx.change("add-model", "connections.add", { kind: "add_model", provider: "openai-compatible", endpoint: `${state.fixtures.origin}/v1`, label: "Work models", credential: { kind: "none" } });
      if (added.result.status !== "applied") fail("Adding Work models was not applied.", ...added.paths);
      let models;
      for (let tries = 0; tries < 60 && !models?.out.includes("echo-b"); tries += 1) {
        models = await ctx.check("catalogue", `enclavis-connect control catalogue.search query '{"resourceKind":"model"}'`);
        if (!models.out.includes("echo-b")) await pause(1_000);
      }
      if (!models.out.includes("echo-b")) fail("Connect does not list echo-b.", models.path);
      const relayed = await ctx.check("relay", `enclavis-connect devices relay wss://${relay}/relay`);
      for (let tries = 0; tries < 60 && JSON.parse((await ctx.type("enclavis-connect devices list")).out || "{}").listening !== true; tries += 1) await pause(500);
      const on = await ctx.check("phone-on", "enclavis-connect devices phone on --confirm");
      const folder = join(ctx.work, "linked-app");
      mkdirSync(folder, { recursive: true });
      state.folder = realpathSync(folder);
      // The scratch work folder is a git repository, so Brain keys the folder by its .git.
      state.project = `sessions:2:${createHash("sha256").update(join(realpathSync(ctx.work), ".git")).digest("hex")}:${state.folder}`;
      claudeCodeSession(ctx.home, state.folder, PAST, "Why does the export skip the last row?", "The loop stops one short. Use <= on the count.");
      return [started, ...added.paths, models.path, relayed.path, on.path];
    },
  },
  {
    user: `In the window: presses Link Enclavis. The web pairs as ${WEB} with its passkey, and the owner types the six digits it shows. Then an ordinary phone pairs, also offering the name ${WEB}, with enclavis-connect devices phone pair --confirm.`,
    see: "Both are paired. Connect marks only the web from the press as the Enclavis link.",
    run: async (ctx, state) => {
      state.web = await linkEnclavis(ctx, state);
      state.phone = await pairPhone(ctx, "ordinary", WEB);
      const { marks, path } = kept(ctx, "marks");
      if (marks.length !== 1 || marks[0] !== state.web.deviceId) fail("Connect did not mark only the web from the press as the Enclavis link.", path);
      const ids = ctx.save("devices.json", JSON.stringify({ link: state.web.deviceId, ordinary: state.phone.deviceId }, null, 2));
      return [...state.web.paths, ...state.phone.paths, path, ids];
    },
  },
  {
    user: "Over the link: connections.select_model prepare {Work models, echo-b}.",
    see: "Connect answers approved at once with the committed model. No ask shows in the window. Work models uses echo-b. Activity says: Use echo-b for Work models. Asked by Enclavis web, approved by you over the Enclavis link <device id>.",
    run: async (ctx, state) => {
      const snapshot = await phone(ctx, state.web.link, "link-snapshot", "connections.snapshot", "query", {});
      state.connectionId = snapshot.body?.models?.find((each) => each.label === "Work models")?.connectionId;
      if (!state.connectionId) fail("The link could not read Work models.", snapshot.path);
      const done = await linked(ctx, state, "link-select-model", "connections.select_model", "prepare", { kind: "select_model", connectionId: state.connectionId, modelKey: "echo-b" }, "Choose a model", "Use echo-b for Work models");
      const after = await phone(ctx, state.web.link, "link-snapshot-after", "connections.snapshot", "query", {});
      if (after.body?.models?.find((each) => each.connectionId === state.connectionId)?.modelKey !== "echo-b") fail("Work models does not use echo-b.", after.path);
      return [snapshot.path, ...done.paths, after.path];
    },
  },
  {
    user: `Over the link: trust.change commit {home, ask_network, off}.`,
    see: `Connect answers approved at once. No ask shows. trust.read says "${WEB_ASK}" is off, and Activity names the link.`,
    run: async (ctx, state) => {
      const done = await linked(ctx, state, "link-trust", "trust.change", "commit", { scope: "home", key: "ask_network", value: false }, "Change a trust setting", `Turn off “${WEB_ASK}”`);
      const read = await phone(ctx, state.web.link, "link-trust-read", "trust.read", "query", {});
      if (read.body?.home?.ask_network !== false) fail(`"${WEB_ASK}" is not off.`, read.path);
      return [...done.paths, read.path];
    },
  },
  {
    user: "Over the link: memory.change commit {sessions, ~/work/linked-app, on}, then {import, from claude-code, the past session, to claude-code, the same project}.",
    see: "Both answer approved at once with no ask. The import names the new session and its file exists. Activity has a row for each, named for the link.",
    run: async (ctx, state) => {
      const on = await linked(ctx, state, "link-sessions-on", "memory.change", "commit", { op: "sessions", project: state.project, enabled: true }, "Change what Brain reads", "Let Brain read the sessions in linked-app");
      const imported = await linked(ctx, state, "link-import", "memory.change", "commit", { op: "import", from: "claude-code", session: PAST, to: "claude-code", project: state.project }, "Import a session", `Import the claude-code session ${PAST} into claude-code in linked-app`);
      const file = imported.body.result?.imported?.path;
      const seen = ctx.save("link-import-file.txt", `${file}\nexists: ${file !== undefined && existsSync(file)}\n`);
      if (file === undefined || !existsSync(file)) fail("The import wrote no session file.", ...imported.paths, seen);
      return [...on.paths, ...imported.paths, seen];
    },
  },
  {
    user: "Over the link: devices.pair_computer commit {a new X25519 key, Linked cloud computer}.",
    see: "Connect answers approved at once with a ComputerPairingV1. No ask shows. Connect lists the key as a device, and Activity names the link.",
    run: async (ctx, state) => {
      const publicKey = Buffer.from(web.newKeyPair().publicKey).toString("base64url");
      const done = await linked(ctx, state, "link-pair-computer", "devices.pair_computer", "commit", { publicKey, name: "Linked cloud computer" }, "Pair your cloud computer", "Pair your cloud computer “Linked cloud computer”. It gets full reach and replaces the cloud computer paired before");
      if (!shaped(done.body.result)) fail("The answer is not a ComputerPairingV1.", ...done.paths);
      const listed = await ctx.check("devices-after-link-pair", "enclavis-connect devices list");
      if (!JSON.parse(listed.out).devices.some((each) => each.publicKey === publicKey && !each.removedAt)) fail("Connect does not list the cloud computer.", listed.path);
      return [...done.paths, listed.path];
    },
  },
  {
    user: `The ordinary phone, also named ${WEB}, sends the same five changes.`,
    see: "The model change, the trust change and the cloud computer each wait for the owner, who declines in the window. Session reading and the import get 403 connect_local_only. Nothing changed, and Activity names no link.",
    run: async (ctx, state) => {
      const before = kept(ctx, "ordinary-before").activity.length;
      const publicKey = Buffer.from(web.newKeyPair().publicKey).toString("base64url");
      const sent = {
        select_model: await ordinary(ctx, state, "ordinary-select-model", "connections.select_model", "prepare", { kind: "select_model", connectionId: state.connectionId, modelKey: "echo" }),
        trust: await ordinary(ctx, state, "ordinary-trust", "trust.change", "commit", { scope: "home", key: "ask_network", value: true }),
        sessions: await ordinary(ctx, state, "ordinary-sessions", "memory.change", "commit", { op: "sessions", project: state.project, enabled: true }),
        import: await ordinary(ctx, state, "ordinary-import", "memory.change", "commit", { op: "import", from: "claude-code", session: PAST, to: "claude-code", project: state.project }),
        pair_computer: await ordinary(ctx, state, "ordinary-pair-computer", "devices.pair_computer", "commit", { publicKey, name: "Ordinary cloud computer" }),
      };
      const table = ctx.save("ordinary-table.json", JSON.stringify(Object.fromEntries(Object.entries(sent).map(([key, value]) => [key, value.said])), null, 2));
      const asked = "waiting, then declined in the window";
      if (sent.select_model.said !== asked || sent.trust.said !== asked || sent.pair_computer.said !== asked) fail("A change from the ordinary phone did not wait for the owner.", table);
      if (sent.sessions.said !== "403 connect_local_only" || sent.import.said !== "403 connect_local_only") fail("The ordinary phone was not refused session reading or the import.", table);
      const { activity, path } = kept(ctx, "ordinary-activity");
      const rows = activity.slice(before);
      if (rows.length !== 3 || rows.some((row) => !row.note.includes(`Asked by ${WEB}, declined by you`) || row.note.includes("Enclavis link"))) fail("Activity does not hold three declined asks from the ordinary phone.", path);
      const model = await phone(ctx, state.web.link, "ordinary-model-after", "connections.snapshot", "query", {});
      if (model.body?.models?.find((each) => each.connectionId === state.connectionId)?.modelKey !== "echo-b") fail("A declined model change changed the model.", model.path);
      return [...Object.values(sent).flatMap((each) => each.paths), table, path, model.path];
    },
  },
  {
    user: "Claude Code asks to run touch linked-yes.txt; Connect holds it for the phone. Over the link: Allow once, with no Face ID.",
    see: "Connect takes the yes with no passkey (204), and Claude Code reads allow.",
    run: async (ctx, state) => {
      const held = await heldAsk(ctx, state, "touch linked-yes.txt");
      const answered = await reply(ctx, state, "harness-yes", held.item, "once");
      const result = await held.asking;
      const hookPath = saved(ctx, "harness-yes-hook.txt", held.ask, result);
      if (answered.status !== 204) fail("A yes to a harness's own ask over the link was not taken without a passkey.", held.path, answered.path);
      if (behavior(result) !== "allow") fail("Claude Code did not read allow.", answered.path, hookPath);
      return [held.path, answered.path, hookPath];
    },
  },
  {
    user: "OpenCode asks, in its own session, to run touch opencode-yes.txt. Over the link: Allow once, with no Face ID.",
    see: "Connect takes the yes with no passkey (204), and OpenCode gets the reply once.",
    run: async (ctx, state) => {
      const { item, path } = await openCodeAsk(ctx, state, "touch opencode-yes.txt");
      const answered = await reply(ctx, state, "opencode-yes", item, "once");
      const got = openCodeReplies(ctx, state, "opencode-yes-replies");
      if (answered.status !== 204) fail("A yes to OpenCode's own ask over the link was not taken without a passkey.", path, answered.path);
      if (!got.text.includes(`${item.id} {"reply":"once"}`)) fail("OpenCode did not get the reply once.", answered.path, got.path);
      return [path, answered.path, got.path];
    },
  },
  {
    user: "In the window: turns on \"A yes needs your own click or key\". A Connect with no window refuses that, so the owner turns on Touch ID for approvals in the window instead. Claude Code asks to run touch linked-press.txt, and OpenCode asks in its own session to run touch opencode-press.txt. Over the link: Allow once with no Face ID to each, then Deny.",
    see: "Each yes gets 428 phone_presence_required with a challenge. The denies need none: Claude Code reads deny, and OpenCode gets only the deny.",
    run: async (ctx, state) => {
      const pressOn = await window(ctx, state, "press-on", "trust.change", "commit", { scope: "home", key: "press_for_yes", value: true });
      // The scratch Connect has no window, so it refuses the press rule. The window's Touch ID switch writes this marker, which asks the same passkey.
      if (pressOn.status !== 200) {
        if (pressOn.status !== 409 || !pressOn.text.includes("trust_refused")) fail("The window's press rule was refused for another reason.", pressOn.path);
        writeFileSync(join(ctx.data, "touch-id-on"), "");
      }
      const held = await heldAsk(ctx, state, "touch linked-press.txt");
      const yes = await reply(ctx, state, "press-yes", held.item, "once");
      const asked = JSON.parse(yes.text || "{}");
      if (yes.status !== 428 || asked.error?.code !== "phone_presence_required" || typeof asked.presence?.challenge !== "string") fail("A yes under Touch ID was taken without a passkey.", held.path, yes.path);
      const no = await reply(ctx, state, "press-deny", held.item, "reject");
      const result = await held.asking;
      const hookPath = saved(ctx, "press-deny-hook.txt", held.ask, result);
      if (no.status !== 204 || behavior(result) !== "deny") fail("The deny was not taken, or Claude Code did not read deny.", no.path, hookPath);
      const asked2 = await openCodeAsk(ctx, state, "touch opencode-press.txt");
      const openYes = await reply(ctx, state, "opencode-press-yes", asked2.item, "once");
      const openAsked = JSON.parse(openYes.text || "{}");
      if (openYes.status !== 428 || openAsked.error?.code !== "phone_presence_required" || typeof openAsked.presence?.challenge !== "string") fail("A yes to OpenCode's own ask under Touch ID was taken without a passkey.", asked2.path, openYes.path);
      const openNo = await reply(ctx, state, "opencode-press-deny", asked2.item, "reject");
      const got = openCodeReplies(ctx, state, "opencode-press-replies");
      if (openNo.status !== 204 || !got.text.includes(`${asked2.item.id} {"reply":"reject"}`) || got.text.includes(`${asked2.item.id} {"reply":"once"}`)) fail("OpenCode did not get only the deny.", openYes.path, openNo.path, got.path);
      const { actions, path } = kept(ctx, "phone-actions");
      if (!actions.some((row) => row.device === state.web.deviceId && row.operation === "control:connections.select_model") || !actions.some((row) => row.device === state.phone.deviceId && row.operation === "control:connections.select_model")) fail("The phone actions do not keep each device's id.", path);
      return [pressOn.path, held.path, yes.path, no.path, hookPath, asked2.path, openYes.path, openNo.path, got.path, path];
    },
  },
];
