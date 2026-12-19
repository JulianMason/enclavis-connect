// Member keys: a team cloud signs the list of its members' browser keys, and Connect lets a listed key
// link once the owner trusts that cloud. The cloud is a loopback stand in this journey starts: it
// serves GET /cloud/v1/teams/<teamId>/member-list with a bearer list token and ETag "<revision>",
// signed by a scratch Ed25519 key, as the member keys contract says. The browser is a web page over the
// real relay that holds one member's Ed25519 seeds and links with their X25519 form. The runner is a
// loopback stand in that keeps who each request came from. The window's Trust press is sent with the
// window seat, as the Connect window sends it; the tray is the presence-stub desktop build in companion
// mode, which logs its menu and takes presses from a file. Build it first: cargo build --features
// presence-stub in apps/desktop/src-tauri. The list token is made fresh here and written to no evidence.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { build } from "esbuild";
import { openBrowser, openWindow } from "../lib/browser.mjs";
import { csp, pause, phoneSteps, relay } from "../lib/phone.mjs";
import { fail, freePort, repo } from "../lib/scratch.mjs";
import { asWindow, takeSeat } from "../lib/window-seat.mjs";

export const title = "Member keys signed by the team cloud";
export const needs = [];

const page = `https://${relay}/member-keys-check`;
const desktop = join(repo, "apps/desktop/src-tauri/target/debug/enclavis-connect-desktop");
const teamId = "ws-hartley-7f3a";
const teamOrigin = "https://hartley.enclavis.test";
const rpId = "hartley.enclavis.test";
const ada = { memberId: "user-ada", name: "Ada Hartley" };
// The tray says the list is old after this long with no good pull; an installed Connect waits an hour.
const staleMs = 150_000;

const sha = (bytes) => createHash("sha256").update(bytes).digest();
const b64 = (bytes) => Buffer.from(bytes).toString("base64url");
const keyIdOf = (publicKey) => b64(sha(Buffer.from(publicKey, "base64url")).subarray(0, 16));
const fingerprintOf = (publicKey) => sha(Buffer.from(publicKey, "base64url")).subarray(0, 8).toString("hex").match(/.{4}/g).join(" ");
// The contract's challenge, written out here a third time, so the page's shared copy is checked against it.
const challengeOf = (memberId, publicKey, addedAt) => sha(`enclavis-member-key-v1\n${teamId}\n${memberId}\n${publicKey}\n${addedAt}`);
const edKey = (addedAt) => {
  const seed = randomBytes(32);
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
  return { seed: b64(seed), privateKey, publicKey: createPublicKey(privateKey).export({ format: "jwk" }).x, addedAt };
};
const token = () => `${b64(randomBytes(24))}.${b64(randomBytes(16))}`;
const read = (path) => existsSync(path) ? readFileSync(path, "utf8") : "";
const until = async (test, ms = 20_000) => { for (const deadline = Date.now() + ms; Date.now() < deadline; await pause(500)) { const found = await test(); if (found) return found; } return undefined; };

/** The member's keys and how each is vouched for: A1 first, A2 by A1's key, A3 by the passkey, A4 by a signature A1 never made. U is on no list. */
const makeKeys = () => {
  const keys = { A1: edKey("2026-12-19T08:00:00Z"), A2: edKey("2026-12-19T08:05:00Z"), A3: edKey("2026-12-19T08:10:00Z"), A4: edKey("2026-12-19T08:15:00Z"), U: edKey("2026-12-19T08:20:00Z") };
  const passkey = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { x, y } = passkey.publicKey.export({ format: "jwk" });
  const cose = Buffer.concat([Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]), Buffer.from(x, "base64url"), Buffer.from([0x22, 0x58, 0x20]), Buffer.from(y, "base64url")]);
  const credentialId = b64(randomBytes(16));
  const challenge = (name) => challengeOf(ada.memberId, keys[name].publicKey, keys[name].addedAt);
  const authenticatorData = Buffer.concat([sha(rpId), Buffer.from([0x05, 0, 0, 0, 9])]);
  const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: b64(challenge("A3")), origin: teamOrigin, crossOrigin: false }));
  const vouches = {
    A1: null,
    A2: { kind: "key", keyId: keyIdOf(keys.A1.publicKey), signature: b64(sign(null, challenge("A2"), keys.A1.privateKey)) },
    A3: { kind: "passkey", credentialId, authenticatorData: b64(authenticatorData), clientDataJSON: b64(clientDataJSON), signature: b64(sign("sha256", Buffer.concat([authenticatorData, sha(clientDataJSON)]), { key: passkey.privateKey, dsaEncoding: "der" })) },
    A4: { kind: "key", keyId: keyIdOf(keys.A1.publicKey), signature: b64(sign(null, challenge("A4"), keys.A4.privateKey)) },
  };
  const labels = { A1: "Chrome on MacBook", A2: "Firefox on MacBook", A3: "Safari on iPad", A4: "Chrome on desk PC" };
  const entries = Object.fromEntries(Object.keys(vouches).map((name) => [name, { keyId: keyIdOf(keys[name].publicKey), publicKey: keys[name].publicKey, addedAt: keys[name].addedAt, label: labels[name], vouchedBy: vouches[name] }]));
  return { keys, entries, labels, challenge, passkey: { credentialId, coseKey: b64(cose), rpId } };
};

/** The cloud key signs the payload bytes as sent. signedOver lets a tampered list keep an older signature. */
const envelope = (state, list, signedOver) => {
  const payload = Buffer.from(JSON.stringify(list));
  return { schema: "EnclavisSignedMemberListV1", cloudKeyId: keyIdOf(state.cloud.publicKey), payload: b64(payload), signature: b64(sign(null, signedOver ?? payload, state.cloud.privateKey)) };
};
const listOf = (state, revision, names, extra = {}) => ({ schema: "EnclavisMemberListV1", teamId, teamName: "Hartley", origin: teamOrigin, revision, issuedAt: new Date().toISOString(), members: [{ ...ada, role: "owner", keys: names.map((name) => state.member.entries[name]) }], ...extra });
const serve = (state, revision, signed, why, force = false) => { state.served = { revision, signed, why, force }; };

/** The team cloud stand in: the contract's list route, a bearer list token, ETag and 304. Each request is kept, the token only as whether it matched. */
const cloudServer = (state) => createServer((request, response) => {
  const auth = request.headers.authorization;
  const entry = { at: new Date().toISOString(), method: request.method, path: request.url, bearer: auth === `Bearer ${state.listToken}` ? "the list token" : auth === undefined ? "none" : "another", ifNoneMatch: request.headers["if-none-match"] ?? null, served: state.served?.why };
  state.pulls.push(entry);
  request.resume();
  if (state.served?.why === "down") { entry.answer = "connection dropped"; request.socket.destroy(); return; }
  const json = (status, body, headers = {}) => { entry.answer = status; response.writeHead(status, { "content-type": "application/json", ...headers }); response.end(body === undefined ? undefined : JSON.stringify(body)); };
  if (request.method !== "GET" || request.url !== `/cloud/v1/teams/${teamId}/member-list`) { json(404, { error: { code: "not_found" } }); return; }
  if (entry.bearer !== "the list token") { json(401, { error: { code: "list_token_refused" } }); return; }
  const etag = `"${state.served.revision}"`;
  if (!state.served.force && request.headers["if-none-match"] === etag) { json(304, undefined, { etag }); return; }
  json(200, state.served.signed, { etag });
});

/** The runner stand in: it answers its description, and an asset by any token. An asset named hold is never answered. */
const runnerServer = (state) => createServer((request, response) => {
  if (request.url === "/.well-known/t3/environment") { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ environmentId: "member-keys-stub", serverVersion: "0.0.0-stub", capabilities: {} })); return; }
  const name = request.url.split("/").at(-1);
  const id = request.headers["x-enclavis-member-id"];
  const said = request.headers["x-enclavis-member-name"];
  state.runnerSeen.push({ path: request.url.replace(/\/api\/assets\/[^/]+\//, "/api/assets/<token>/"), memberId: id ?? null, memberName: said === undefined ? null : decodeURIComponent(said) });
  request.resume();
  if (name === "hold") return;
  response.writeHead(200, { "content-type": "text/plain", "content-length": "2" });
  response.end("ok");
});

// The browser page: it pairs one key with six digits, offers the team over that link, and links with any seed.
const pageScript = `
import { createLink, fromBase64url, memberKeyChallenge, memberLinkKey, pairDevice, presentTrust, readInvite, relayOf, teamFingerprint, toBase64url } from "@enclavis/sealed-link-web";
const invite = readInvite(location.hash);
const relay = relayOf(location.host);
const links = {};
const why = (error) => error?.code ?? error?.message ?? String(error);
const fresh = (seed) => createLink({ relay, route: invite.route, macKey: invite.macKey, own: memberLinkKey(fromBase64url(seed)) });
window.held = {};
window.pair = (seed) => { window.paired = pairDevice(relay, invite, memberLinkKey(fromBase64url(seed)), "Ada's MacBook", (code) => { window.code = code; }).then(() => "paired", (error) => "not paired: " + error.message); return "started"; };
/** A new link with this seed, and one GET on it: the status, or the code Connect closed the link with, or removed. */
window.outcome = async (seed, path, keep) => {
  const link = fresh(seed);
  try {
    await link.connect();
    const answer = await link.request("GET", path);
    if (keep) { links[keep]?.close(); links[keep] = link; } else link.close();
    return "status " + answer.status;
  } catch (error) { const state = link.state; link.close(); return state === "removed" ? "removed" : why(error); }
};
/** A GET the runner never answers, so the link it is on has a request open when Connect ends it. */
window.hold = (name, path) => { window.held[name] = "waiting"; links[name].request("GET", path).then((answer) => { window.held[name] = "status " + answer.status; }, (error) => { window.held[name] = why(error); }); return true; };
window.offer = (bundle) => presentTrust(links.A1, bundle).catch((error) => ({ status: -1, body: why(error) }));
window.fingerprint = teamFingerprint;
window.challenge = (memberId, publicKey, addedAt) => toBase64url(memberKeyChallenge(${JSON.stringify(teamId)}, memberId, publicKey, addedAt));
`;

const outcome = (state, name, keep) => state.browser.evaluate(`outcome(${JSON.stringify(state.member.keys[name].seed)}, ${JSON.stringify(`/api/assets/${token()}/${name}.png`)}, ${JSON.stringify(keep ?? null)})`);
const daemonLog = (ctx) => read(join(ctx.dir, "daemon.log"));
const events = (text, event) => text.split("\n").filter((line) => line.includes(`"event":"${event}"`)).length;
const status = async (ctx, name) => { const typed = await ctx.check(name, `enclavis-connect control devices.read query '{}'`); return { ...JSON.parse(typed.out), path: typed.path }; };
const companionLog = (ctx) => read(join(ctx.data, "companion.log"));
const press = (ctx, line) => writeFileSync(join(ctx.data, "companion-stub-press"), `${line}\n`, { flag: "a" });
const rowNamed = (listed, name) => listed.devices.find((each) => each.name === name);
const saveJson = (ctx, name, value) => ctx.save(name, JSON.stringify(value, null, 2));

export const beforeStart = async (ctx, state) => {
  state.cloud = edKey("");
  state.member = makeKeys();
  state.listToken = b64(randomBytes(32));
  state.pulls = [];
  state.runnerSeen = [];
  state.revision = 41;
  serve(state, 41, envelope(state, listOf(state, 41, ["A1", "A2", "A3", "A4"])), "the list");
  const cloud = cloudServer(state);
  const runner = runnerServer(state);
  const [cloudPort, runnerPort] = [await freePort(), await freePort()];
  await new Promise((resolve) => cloud.listen(cloudPort, "127.0.0.1", resolve));
  await new Promise((resolve) => runner.listen(runnerPort, "127.0.0.1", resolve));
  ctx.onStop(() => Promise.all([cloud, runner].map((server) => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); })));
  state.listUrl = `http://127.0.0.1:${cloudPort}/cloud/v1/teams/${teamId}/member-list`;
  const base = join(ctx.dir, "mkr", "base");
  mkdirSync(join(base, "userdata"), { recursive: true, mode: 0o700 });
  writeFileSync(join(base, "userdata", "server-runtime.json"), JSON.stringify({ pid: process.pid, port: runnerPort }));
  const command = join(ctx.dir, "mkr", "enclavis");
  writeFileSync(command, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  // The window stand in sits where the desktop build goes for the tray steps.
  state.window = join(ctx.bin, "enclavis-connect-desktop");
  writeFileSync(state.window, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  Object.assign(ctx.env, { ENCLAVIS_CONNECT_SCRATCH_RUNNER: JSON.stringify({ command, baseDir: base }), ENCLAVIS_CONNECT_WINDOW_PATH: state.window, ENCLAVIS_CONNECT_TEST_TEAM_LIST_STALE_MS: String(staleMs) });
};

export const steps = [
  {
    setup: "A team cloud stand in on 127.0.0.1 with a scratch Ed25519 cloud key, serving Hartley's member list at revision 41: Ada Hartley with keys A1 (first key), A2 (vouched by A1's key), A3 (vouched by Ada's passkey) and A4 (a key vouch A1 never signed). Key U is on no list. A runner stand in that keeps who each request came from. The browser page with @enclavis/sealed-link-web.",
    run: async (ctx, state) => {
      if (!existsSync(desktop)) fail("The presence-stub desktop build is missing. Run cargo build --features presence-stub in apps/desktop/src-tauri.");
      const bundled = await build({ stdin: { contents: pageScript, resolveDir: join(repo, "apps/phone"), loader: "js" }, bundle: true, format: "esm", write: false, target: "es2022" });
      state.script = bundled.outputFiles[0].text;
      const browser = state.browser = await openBrowser(ctx);
      browser.root.on("Fetch.requestPaused", ({ requestId, request }) => {
        const script = new URL(request.url).pathname.endsWith(".js");
        const body = script ? state.script : "<!doctype html><title>Member keys check</title><script type=module src=/member-keys-check.js></script>";
        browser.root.send("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: script ? "text/javascript" : "text/html" }, { name: "content-security-policy", value: csp }], body: Buffer.from(body).toString("base64") }).catch(() => {});
      });
      await browser.root.send("Fetch.enable", { patterns: [{ urlPattern: `${page}*`, requestStage: "Request" }] });
      const keys = Object.fromEntries(Object.entries(state.member.entries).map(([name, entry]) => [name, { keyId: entry.keyId, label: entry.label, vouchedBy: entry.vouchedBy?.kind ?? null }]));
      return saveJson(ctx, "team-cloud.json", { teamId, teamOrigin, listUrl: state.listUrl, cloudKeyId: keyIdOf(state.cloud.publicKey), fingerprint: fingerprintOf(state.cloud.publicKey), revision: 41, keys, unlisted: keyIdOf(state.member.keys.U.publicKey), listToken: "made fresh, kept out of evidence" });
    },
  },
  phoneSteps[1],
  {
    user: "With no team trusted, Ada opens the pairing link in the browser with key A1 and the owner types the six digits: enclavis-connect devices phone confirm <code>. A1 links and asks for an asset. Then key U, never paired, tries to link.",
    see: "Linking works exactly as before: A1 pairs, links and gets its asset, and the runner hears no member. U is told it is removed, as an unknown key always was.",
    run: async (ctx, state) => {
      await state.browser.go(`${page}${new URL(state.link).hash}`);
      await state.browser.evaluate(`pair(${JSON.stringify(state.member.keys.A1.seed)})`);
      const code = await until(async () => { const shown = await state.browser.evaluate("window.code"); return /^\d{6}$/.test(shown ?? "") ? shown : undefined; });
      if (code === undefined) fail("The browser did not show six digits.", ctx.save("pair-page.txt", String(await state.browser.evaluate("String(window.code)"))));
      const confirmed = await ctx.check("phone-confirm", `enclavis-connect devices phone confirm ${code} --confirm`, "The phone is paired");
      const paired = await state.browser.evaluate("window.paired");
      const a1 = await outcome(state, "A1", "A1");
      const heard = state.runnerSeen.at(-1);
      const u = await outcome(state, "U");
      const evidence = saveJson(ctx, "no-team.json", { paired, A1: a1, runnerHeard: heard, U: u });
      if (paired !== "paired" || a1 !== "status 200") fail("A1 did not pair and link with no team trusted.", evidence, confirmed.path);
      if (heard?.memberId !== null || heard.memberName !== null) fail("The runner heard a member with no team trusted.", evidence);
      if (u !== "removed") fail(`An unknown key was told ${u}, not removed as before.`, evidence);
      return [confirmed.path, evidence];
    },
  },
  {
    user: "Ada's browser offers the team over A1's link: the trust bundle with the cloud key, list address, list token, the signed list and her passkey. First it sends a list with one byte changed.",
    see: "The changed list is refused with 422 list_refused. The real one is answered waiting, with a fingerprint of 16 hex in 4 groups that equals the cloud key's and the page's teamFingerprint. The window's read shows the offer from Ada Hartley.",
    run: async (ctx, state) => {
      const signed = state.served.signed;
      const bundle = (signedList) => ({ trust: { teamId, teamName: "Hartley", origin: teamOrigin, cloudPublicKey: state.cloud.publicKey, listUrl: state.listUrl, listToken: state.listToken }, signedList, memberId: ada.memberId, keyId: state.member.entries.A1.keyId, passkey: state.member.passkey });
      const bent = { ...signed, payload: b64(Buffer.from(Buffer.from(signed.payload, "base64url").toString("utf8").replace("Hartley", "Hartlez"))) };
      const refused = await state.browser.evaluate(`offer(${JSON.stringify(bundle(bent))})`);
      const offered = await state.browser.evaluate(`offer(${JSON.stringify(bundle(signed))})`);
      const pageFingerprint = await state.browser.evaluate(`fingerprint(${JSON.stringify(state.cloud.publicKey)})`);
      const read = await status(ctx, "offer-read");
      state.fingerprint = fingerprintOf(state.cloud.publicKey);
      const evidence = saveJson(ctx, "offer.json", { sentWithoutToken: { ...bundle(signed), trust: { ...bundle(signed).trust, listToken: "(kept out of evidence)" } }, changedList: refused, offered, pageFingerprint, nodeFingerprint: state.fingerprint, team: read.team });
      if (refused.status !== 422 || refused.body?.error?.code !== "list_refused") fail("Connect took an offer whose list does not check.", evidence);
      if (offered.status !== 200 || offered.body?.state !== "waiting") fail("Connect did not hold the team offer for the owner.", evidence);
      if (!/^[0-9a-f]{4}( [0-9a-f]{4}){3}$/.test(state.fingerprint) || offered.body.fingerprint !== state.fingerprint || pageFingerprint !== state.fingerprint) fail("The fingerprints do not agree.", evidence);
      if (read.team?.state !== "offer" || read.team.teamName !== "Hartley" || read.team.memberName !== ada.name || read.team.fingerprint !== state.fingerprint) fail("The window's read does not show the offer.", evidence, read.path);
      return [evidence, read.path];
    },
  },
  {
    user: "Opens the Connect window, clicks Settings, and presses Trust on the Team row, which shows the sheet; reads the fingerprint and keeps it. Then presses Trust in the Connect window itself.",
    see: "Settings shows Team Hartley with Fingerprint and the 16 hex, and Ada's offer. The Trust sheet names Hartley and the same fingerprint. The window's Trust pins the team: the read says trusted, and the cloud list address is pulled with the list token.",
    run: async (ctx, state) => {
      const view = { browser: await openBrowser(ctx, { profile: join(ctx.dir, "mac-profile"), log: join(ctx.dir, "mac-browser.log") }) };
      const link = await openWindow(ctx, view);
      await view.browser.click("Settings");
      await view.browser.see(`Fingerprint ${state.fingerprint}`, { name: "no-team-row" });
      await view.browser.see(`${ada.name} offered this team from their browser.`, { name: "no-offer-line" });
      await view.browser.evaluate(`document.querySelector("[data-find=set-team]").scrollIntoView({ block: "center" })`);
      const row = await view.browser.shot("team-offer");
      await view.browser.click("Trust");
      const sheet = await view.browser.see("Trust Hartley?", { name: "no-trust-sheet" });
      if (!sheet.includes(state.fingerprint)) fail("The Trust sheet does not name the fingerprint.", await view.browser.shot("trust-sheet-no-fingerprint"));
      await pause(800);
      const shot = await view.browser.shot("trust-sheet");
      await view.browser.click("Keep it");
      const seat = await takeSeat(ctx);
      if (seat.status !== 200) fail("The window stand in did not get the seat.", ctx.save("seat.txt", `${seat.status}\n${seat.text ?? ""}`));
      const pullsBefore = state.pulls.length;
      const trusted = await asWindow(ctx, seat, "devices.team", "commit", { op: "trust" });
      seat.release();
      const read = await status(ctx, "trusted-read");
      const pulled = await until(async () => { await outcome(state, "A1"); return state.pulls.slice(pullsBefore).find((each) => each.answer === 304); }, 30_000);
      const evidence = saveJson(ctx, "trust.json", { trustAnswer: trusted.status, team: read.team, pulls: state.pulls.slice(pullsBefore) });
      if (trusted.status !== 200 || read.team?.state !== "trusted" || read.team.fingerprint !== state.fingerprint) fail("The window's Trust did not pin the team.", evidence, read.path);
      if (pulled?.bearer !== "the list token" || pulled.ifNoneMatch !== "\"41\"") fail("Connect did not pull the list with the pinned list token and revision.", evidence);
      view.browser.close();
      return [link, row, shot, evidence, read.path];
    },
  },
  {
    user: "Ada's A1 browser asks for another asset.",
    see: "The runner hears Ada: x-enclavis-member-id user-ada and x-enclavis-member-name Ada Hartley. Before Trust it heard nobody on the same key.",
    run: async (ctx, state) => {
      const a1 = await outcome(state, "A1");
      const heard = state.runnerSeen.at(-1);
      const evidence = saveJson(ctx, "known-key.json", { A1: a1, runnerHeard: heard });
      if (a1 !== "status 200" || heard?.memberId !== ada.memberId || heard.memberName !== ada.name) fail("The runner did not hear which member asked.", evidence);
      return evidence;
    },
  },
  {
    user: "Ada links a new browser whose key A2 her key A1 vouched for.",
    see: "A2 links and the runner hears Ada. The page's memberKeyChallenge, the one shared copy, gives the bytes A1 signed.",
    run: async (ctx, state) => {
      const entry = state.member.entries.A2;
      const pageChallenge = await state.browser.evaluate(`challenge(${JSON.stringify(ada.memberId)}, ${JSON.stringify(entry.publicKey)}, ${JSON.stringify(entry.addedAt)})`);
      const a2 = await outcome(state, "A2", "A2");
      const evidence = saveJson(ctx, "key-vouch.json", { A2: a2, runnerHeard: state.runnerSeen.at(-1), pageChallenge, contractChallenge: b64(state.member.challenge("A2")) });
      if (pageChallenge !== b64(state.member.challenge("A2"))) fail("The shared challenge does not give the contract's bytes.", evidence);
      if (a2 !== "status 200" || state.runnerSeen.at(-1)?.memberId !== ada.memberId) fail("A key vouched for by an accepted key did not link.", evidence);
      return evidence;
    },
  },
  {
    user: "Ada links her iPad, whose key A3 her passkey vouched for with user verification.",
    see: "A3 links, checked against the passkey pinned at Trust, not one from the list.",
    run: async (ctx, state) => {
      const a3 = await outcome(state, "A3", "A3");
      const evidence = saveJson(ctx, "passkey-vouch.json", { A3: a3, runnerHeard: state.runnerSeen.at(-1) });
      if (a3 !== "status 200" || state.runnerSeen.at(-1)?.memberId !== ada.memberId) fail("A key vouched for by the pinned passkey did not link.", evidence);
      return evidence;
    },
  },
  {
    user: "Key A4, whose vouch A1 never signed, tries to link. The window stand in leaves its seat, the desktop app starts in companion mode, and the owner presses the team row in the menu. A4 tries again.",
    see: "A4 is closed with key_unvouched. The menu shows Allow Ada Hartley on this computer. After the press A4 links, and Connect lists Ada Hartley, Chrome on desk PC.",
    run: async (ctx, state) => {
      const before = await outcome(state, "A4");
      if (before !== "key_unvouched") fail(`A4 was told ${before}, not key_unvouched.`, saveJson(ctx, "unvouched.json", { A4: before }));
      rmSync(state.window);
      copyFileSync(desktop, state.window);
      state.app = ctx.spawn(state.window, [`--c0-data-dir=${ctx.data}`, `--c0-socket=${join(ctx.data, "connectd.sock")}`, "--companion", "http://localhost:6133"], { log: join(ctx.dir, "desktop.log") });
      const row = `Allow ${ada.name} on this computer`;
      const shown = await until(() => companionLog(ctx).includes(`menu: ${row} |`), 30_000);
      const menu = ctx.save("unvouched-menu.log", companionLog(ctx).replace(/connect-link=\S+/g, "connect-link=..."));
      if (!shown) fail("The tray did not offer to allow the waiting key.", menu, join(ctx.dir, "desktop.log"));
      press(ctx, "companion-team");
      const allowed = await until(() => companionLog(ctx).includes("member key allowed"), 20_000);
      const after = await outcome(state, "A4", "A4");
      const listed = await status(ctx, "allowed-read");
      const evidence = saveJson(ctx, "unvouched.json", { before, trayRow: row, pressed: Boolean(allowed), after, row: rowNamed(listed, `${ada.name}, ${state.member.labels.A4}`) ?? null, waiting: listed.team?.waiting });
      if (!allowed || after !== "status 200" || rowNamed(listed, `${ada.name}, ${state.member.labels.A4}`) === undefined) fail("The tray press did not let A4 link.", evidence, menu);
      return [menu, evidence, listed.path];
    },
  },
  {
    user: "Key U, which the team never listed, tries to link.",
    see: "U is closed with key_unknown.",
    run: async (ctx, state) => {
      const u = await outcome(state, "U");
      const evidence = saveJson(ctx, "unknown.json", { U: u });
      if (u !== "key_unknown") fail(`An unlisted key was told ${u}, not key_unknown.`, evidence);
      return evidence;
    },
  },
  {
    user: "The cloud stand in serves four bad lists that each drop A2, one at a time: the payload changed under the old signature, a list for another team, revision 40, and revision 41 with other bytes. After each, A2 links again more than 10 seconds later.",
    see: "Connect pulls each list and refuses it: daemon.log says team_list_refused each time, and A2 still links each time.",
    run: async (ctx, state) => {
      const good = state.served;
      const bad = [
        ["changed payload", 42, envelope(state, listOf(state, 42, ["A1", "A3", "A4"]), Buffer.from(good.signed.payload, "base64url"))],
        ["another team", 42, envelope(state, listOf(state, 42, ["A1", "A3", "A4"], { teamId: "ws-other" }))],
        ["lower revision", 40, envelope(state, listOf(state, 40, ["A1", "A3", "A4"]))],
        ["same revision, other bytes", 41, envelope(state, listOf(state, 41, ["A1", "A3", "A4"])), true],
      ];
      const results = [];
      for (const [why, revision, signed, force] of bad) {
        const from = daemonLog(ctx).length;
        const pulls = state.pulls.length;
        serve(state, revision, signed, why, force);
        await pause(11_000);
        const a2 = await outcome(state, "A2");
        const pulled = state.pulls.slice(pulls).filter((each) => each.served === why && each.answer === 200).length;
        results.push({ list: why, pulledAndServed: pulled, refusedLines: events(daemonLog(ctx).slice(from), "team_list_refused"), A2: a2 });
      }
      serve(state, good.revision, good.signed, good.why);
      const evidence = saveJson(ctx, "refused-lists.json", results);
      for (const each of results) {
        if (each.pulledAndServed < 1) fail(`Connect never pulled the ${each.list} list, so its refusal proves nothing.`, evidence);
        if (each.refusedLines < 1 || each.A2 !== "status 200") fail(`Connect took the ${each.list} list.`, evidence, join(ctx.dir, "daemon.log"));
      }
      return evidence;
    },
  },
  {
    user: "A2's browser holds a request open. The cloud removes A2 and serves revision 42, signed. Nobody opens a new link.",
    see: "Within a minute Connect's own pull takes revision 42 and closes A2's open link with key_revoked. A new link with A2 is told it is removed, and Connect lists A2's device as removed.",
    run: async (ctx, state) => {
      await state.browser.evaluate(`hold("A2", ${JSON.stringify(`/api/assets/${token()}/hold`)})`);
      await pause(1_000);
      const from = daemonLog(ctx).length;
      const pulls = state.pulls.length;
      serve(state, 42, envelope(state, listOf(state, 42, ["A1", "A3", "A4"])), "revision 42");
      const switched = Date.now();
      const ended = await until(async () => { const held = await state.browser.evaluate(`window.held.A2`); return held === "waiting" ? undefined : held; }, 75_000);
      const seconds = Math.round((Date.now() - switched) / 1000);
      const again = await outcome(state, "A2");
      const listed = await ctx.check("revoked-list", "enclavis-connect devices list");
      const row = JSON.parse(listed.out).devices.find((each) => each.name === `${ada.name}, ${state.member.labels.A2}`);
      const evidence = saveJson(ctx, "revoked.json", { heldRequest: ended ?? "still open after 75 s", seconds, pulls: state.pulls.slice(pulls), revokedLines: events(daemonLog(ctx).slice(from), "team_member_keys_revoked"), newLink: again, row: row ?? null });
      if (ended !== "key_revoked" || seconds > 70) fail("A2's open link was not closed with key_revoked within a minute.", evidence);
      if (!state.pulls.slice(pulls).some((each) => each.served === "revision 42" && each.answer === 200 && each.ifNoneMatch === "\"41\"")) fail("Connect did not pull revision 42 with If-None-Match \"41\".", evidence);
      if (again !== "removed" || !row?.removedAt) fail("A2 still links after the cloud removed it.", evidence, listed.path);
      return [evidence, listed.path];
    },
  },
  {
    user: `The cloud stops answering. More than 10 seconds later the iPad (A3) links again. Then the owner waits; this scratch Connect calls the list old after ${staleMs / 1000} seconds, not an hour.`,
    see: "Before, the read says the list is fresh. With the cloud down, A3 still links on the last good list and daemon.log says team_list_unreachable. Then the tray menu says Team list not updated since <time> UTC.",
    run: async (ctx, state) => {
      const fresh = await status(ctx, "fresh-read");
      if (fresh.team?.stale !== false) fail("The list read as old while the cloud answered, so this would prove nothing.", fresh.path);
      const from = daemonLog(ctx).length;
      const menuFrom = companionLog(ctx).length;
      serve(state, 42, state.served.signed, "down");
      await pause(11_000);
      const a3 = await outcome(state, "A3");
      const unreachable = events(daemonLog(ctx).slice(from), "team_list_unreachable");
      const line = await until(() => companionLog(ctx).slice(menuFrom).match(/menu: (Team list not updated since \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC) \|/)?.[1], staleMs + 75_000);
      const stale = await status(ctx, "stale-read");
      const menu = ctx.save("stale-menu.log", companionLog(ctx).slice(menuFrom));
      const evidence = saveJson(ctx, "cloud-down.json", { freshBefore: fresh.team, A3: a3, unreachableLines: unreachable, trayLine: line ?? null, team: stale.team, droppedPulls: state.pulls.filter((each) => each.served === "down").length });
      if (a3 !== "status 200") fail("A3 could not link on the last good list while the cloud was down.", evidence);
      if (unreachable < 1) fail("Connect did not note the cloud was unreachable.", evidence, join(ctx.dir, "daemon.log"));
      if (line === undefined || stale.team?.stale !== true || stale.team.state !== "trusted") fail("The tray did not say the team list is old.", evidence, menu);
      return [evidence, menu, stale.path];
    },
  },
  {
    user: "The cloud answers again. A3's browser holds a request open. The owner untrusts the team: enclavis-connect control devices.team commit '{\"op\":\"untrust\"}'. A1 then asks for an asset, and U tries to link.",
    see: "A3's open link closes with key_revoked. The rows member keys made are removed; A1's six digit row stays and A1 still links, with no member heard. The read has no team, the team file is gone, and U is told it is removed, as with no team.",
    run: async (ctx, state) => {
      serve(state, 42, state.served.signed, "revision 42");
      await outcome(state, "A3", "A3");
      await state.browser.evaluate(`hold("A3", ${JSON.stringify(`/api/assets/${token()}/hold`)})`);
      await pause(1_000);
      const untrust = await ctx.check("untrust", `enclavis-connect control devices.team commit '{"op":"untrust"}'`);
      const ended = await until(async () => { const held = await state.browser.evaluate(`window.held.A3`); return held === "waiting" ? undefined : held; }, 20_000);
      const a1 = await outcome(state, "A1");
      const heard = state.runnerSeen.at(-1);
      const u = await outcome(state, "U");
      const listed = await status(ctx, "untrusted-read");
      const rows = Object.fromEntries(["A1", "A3", "A4"].map((name) => [name, name === "A1" ? listed.devices.find((each) => each.name === "Ada's MacBook") ?? null : rowNamed(listed, `${ada.name}, ${state.member.labels[name]}`) ?? null]));
      const evidence = saveJson(ctx, "untrust.json", { heldRequest: ended ?? "still open", A1: a1, runnerHeard: heard, U: u, team: listed.team ?? null, teamFile: existsSync(join(ctx.data, "team-member-keys.json")), rows });
      if (ended !== "key_revoked") fail("Untrust did not close the member key's open link with key_revoked.", evidence, untrust.path);
      if (!rows.A3?.removedAt || !rows.A4?.removedAt || !rows.A1 || rows.A1.removedAt) fail("Untrust did not end exactly the rows member keys made.", evidence, listed.path);
      if (a1 !== "status 200" || heard?.memberId !== null) fail("The six digit key stopped linking, or still carries a member.", evidence);
      if (listed.team !== undefined || existsSync(join(ctx.data, "team-member-keys.json")) || u !== "removed") fail("Connect still holds the team.", evidence, listed.path);
      return [untrust.path, evidence, listed.path];
    },
  },
  {
    user: "Reads every evidence file and log of this run for the list token.",
    see: "The token is in none of them. The same search finds it in a control file, and the cloud saw Connect send exactly that token.",
    run: async (ctx, state) => {
      const control = join(ctx.dir, "token-control.txt");
      writeFileSync(control, `control ${state.listToken}\n`);
      const files = [...readdirSync(ctx.evidence).map((name) => join(ctx.evidence, name)), ...["daemon.log", "desktop.log", "browser.log", "mac-browser.log"].map((name) => join(ctx.dir, name)), join(ctx.data, "companion.log"), join(ctx.data, "team-member-keys.json")];
      const holding = (path) => read(path).includes(state.listToken);
      const found = files.filter(holding);
      const evidence = saveJson(ctx, "token-search.json", { searched: files.length, holding: found.length, controlFound: holding(control), cloudSawToken: state.pulls.some((each) => each.bearer === "the list token"), cloudSawOther: state.pulls.filter((each) => each.bearer !== "the list token").length });
      rmSync(control);
      if (!JSON.parse(read(evidence)).controlFound) fail("The search does not find the token where it is, so it proves nothing.", evidence);
      if (found.length > 0) fail(`The list token is written in ${found.length} file(s).`, evidence);
      if (!JSON.parse(read(evidence)).cloudSawToken) fail("The cloud never saw the list token.", evidence);
      return evidence;
    },
  },
];
