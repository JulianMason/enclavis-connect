// Runner bytes: a web app paired with Connect uploads a file to the runner's attachment route and
// reads an asset from its asset route, over the real relay, through link.request in
// @enclavis/sealed-link-web. The runner is a loopback stand in this journey starts: it serves both
// routes, with Range and If-None-Match, and keeps what each request carried. Connect learns of it only
// from the setting ENCLAVIS_CONNECT_RUNNER, which a Connect on its default data
// folder ignores. Tokens are made fresh here and written to no evidence file. At the end the runner
// command issues a session, and the web app opens the runner's live browser stream and uses its
// download and upload routes, while enclavis-connect control activity counts the open socket without calling it work.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { build } from "esbuild";
import { openBrowser } from "../lib/browser.mjs";
import { csp, pause, phoneSteps, relay } from "../lib/phone.mjs";
import { fail, freePort, repo } from "../lib/scratch.mjs";

export const title = "Runner bytes";
export const needs = [];

const page = `https://${relay}/runner-bytes-check`;
const setting = "ENCLAVIS_CONNECT_RUNNER";
const cap = 25 * 1024 * 1024;
const token = () => `${randomBytes(48).toString("base64url")}.${randomBytes(32).toString("base64url")}`;
/** The same bytes the page makes: byte at is (at * 31 + seed) & 255. */
const pattern = (size, seed) => { const bytes = Buffer.alloc(size); for (let at = 0; at < size; at += 1) bytes[at] = (at * 31 + seed) & 0xff; return bytes; };
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

/**
 * The stand in runner. It answers its description as a runner does, takes an upload whose token it
 * signed for a size, and serves assets by token and name. Each request it sees is kept, its token
 * as a label only.
 */
const stubRunner = (state) => {
  const seen = [];
  const label = (value) => Object.entries(state.tokens).find(([, each]) => each === value)?.[0] ?? (value === undefined ? "none" : "unknown");
  // Whose wsTicket a browser stream request carries: one the runner minted for Connect's session, the web app's own, or none.
  const ticketOf = (url) => { const all = url.searchParams.getAll("wsTicket"); return { ticket: all.length === 0 ? "none" : state.tickets.has(all[0]) ? "connect" : all[0] === "device-ticket" ? "device" : "unknown", tickets: all.length, threadId: url.searchParams.get("threadId"), tabId: url.searchParams.get("tabId") }; };
  const json = (response, status, body) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://runner");
    const parts = url.pathname.split("/");
    const entry = { method: request.method, route: "other", token: "none", headers: Object.keys(request.headers).sort(), authorization: request.headers.authorization !== undefined, cookie: request.headers.cookie !== undefined, bodyBytes: 0 };
    if (url.pathname !== "/.well-known/t3/environment") seen.push(entry);
    const body = [];
    request.on("data", (chunk) => { entry.bodyBytes += chunk.length; if (entry.route.endsWith("upload")) body.push(chunk); });
    if (url.pathname === "/.well-known/t3/environment") { json(response, 200, { environmentId: "stub-runner", serverVersion: "0.0.0-stub", capabilities: {} }); return; }
    if (parts[1] === "api" && parts[2] === "attachments" && parts[3] === "upload" && parts.length === 5) {
      entry.route = "upload"; entry.token = label(parts[4]); entry.contentType = request.headers["content-type"]; entry.contentLength = request.headers["content-length"];
      const size = state.signed[entry.token];
      if (size === undefined) { request.resume(); json(response, 404, { error: { code: "upload_not_found" } }); return; }
      request.on("end", () => {
        const bytes = Buffer.concat(body);
        entry.stored = { size: bytes.length, sha256: sha(bytes) };
        if (Number(entry.contentLength) !== size || bytes.length !== size) { json(response, 400, { error: { code: "size_mismatch" } }); return; }
        state.stored.push({ token: entry.token, ...entry.stored });
        json(response, 200, { stored: true, size: bytes.length, sha256: entry.stored.sha256 });
      });
      return;
    }
    if (parts[1] === "api" && parts[2] === "assets" && parts.length === 5) {
      entry.route = "asset"; entry.token = label(parts[3]); entry.name = decodeURIComponent(parts[4]);
      for (const name of ["range", "if-range", "if-none-match", "if-modified-since"]) if (request.headers[name] !== undefined) entry[name] = request.headers[name];
      const asset = state.assets[entry.token];
      request.resume();
      if (asset === undefined || (request.method !== "GET" && request.method !== "HEAD")) { json(response, 404, { error: { code: "asset_not_found" } }); return; }
      const common = { etag: asset.etag, "cache-control": "private, max-age=60", "last-modified": "Tue, 15 Dec 2026 09:00:00 GMT", "accept-ranges": "bytes", "set-cookie": "runner=stub", "x-runner-extra": "kept back", "access-control-allow-origin": "*" };
      if (request.headers["if-none-match"] === asset.etag) { response.writeHead(304, common); response.end(); return; }
      const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? "");
      if (range) {
        const [from, to] = [Number(range[1]), Math.min(Number(range[2]), asset.bytes.length - 1)];
        response.writeHead(206, { ...common, "content-type": asset.type, "content-length": String(to - from + 1), "content-range": `bytes ${from}-${to}/${asset.bytes.length}` });
        response.end(request.method === "HEAD" ? undefined : asset.bytes.subarray(from, to + 1));
        return;
      }
      if (asset.chunked) { chunked(response, entry, asset, common); return; }
      response.writeHead(200, { ...common, "content-type": asset.type, "content-length": String(asset.bytes.length) });
      response.end(request.method === "HEAD" ? undefined : asset.bytes);
      return;
    }
    if (url.pathname === "/api/auth/websocket-ticket" && request.method === "POST") {
      entry.route = "ticket"; request.resume();
      if (state.session === undefined || request.headers.authorization !== `Bearer ${state.session}`) { json(response, 401, { error: { code: "unauthorized" } }); return; }
      const ticket = randomBytes(24).toString("base64url");
      state.tickets.add(ticket);
      json(response, 200, { ticket });
      return;
    }
    if (parts[1] === "api" && parts[2] === "preview-stream") {
      Object.assign(entry, { route: `preview ${parts[3]}`, ...ticketOf(url), contentType: request.headers["content-type"] });
      if (entry.ticket !== "connect") { request.resume(); json(response, 401, { error: { code: "unauthorized" } }); return; }
      if (entry.route === "preview download" && request.method === "GET") { request.resume(); response.writeHead(200, { "content-type": "application/pdf", "content-length": String(state.download.length), "content-disposition": state.fileName }); response.end(state.download); return; }
      if (entry.route === "preview upload" && request.method === "POST") { request.on("end", () => { const bytes = Buffer.concat(body); entry.stored = { size: bytes.length, sha256: sha(bytes) }; response.writeHead(204); response.end(); }); return; }
    }
    request.resume();
    json(response, 404, { error: { code: "not_found" } });
  });
  // The live browser stream: a WebSocket that takes only a ticket the runner minted, with a thread and a tab.
  const { WebSocketServer } = createRequire(join(repo, "packages/connect/package.json"))("ws");
  const streams = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url, "http://runner");
    const entry = { method: "UPGRADE", route: url.pathname === "/api/preview-stream/ws" ? "preview ws" : "other", ...ticketOf(url), memberId: request.headers["x-enclavis-member-id"] !== undefined };
    seen.push(entry);
    if (entry.route !== "preview ws" || entry.ticket !== "connect" || !entry.threadId || !entry.tabId) { socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n"); return; }
    streams.handleUpgrade(request, socket, head, (stream) => { entry.opened = true; stream.send(`frame for ${entry.tabId}`); stream.on("close", () => { entry.closed = true; }); });
  });
  return { seen, server };
};

/** An answer with no Content-Length, so it goes chunked, 1 MiB at a time. The entry notes what was written and whether it all went. */
const chunked = (response, entry, asset, common) => {
  response.writeHead(200, { ...common, "content-type": asset.type });
  entry.wrote = 0;
  response.on("close", () => { entry.finished = response.writableFinished; });
  const next = () => {
    while (entry.wrote < asset.bytes.length && !response.destroyed) {
      const part = asset.bytes.subarray(entry.wrote, entry.wrote + 1024 * 1024);
      entry.wrote += part.length;
      if (!response.write(part)) { response.once("drain", next); return; }
    }
    if (!response.destroyed) response.end();
  };
  next();
};

// The page the web app runs: it pairs with the invite after #, links, and asks on that link.
const pageScript = `
import { createLink, createSealedWebSocket, Frame, newKeyPair, pairDevice, readInvite, relayOf, RUNNER_BYTES_CAP } from "@enclavis/sealed-link-web";

const invite = readInvite(location.hash);
const own = newKeyPair();
const relay = relayOf(location.host);
let link;
let desk;
let deskOwn;
window.cap = RUNNER_BYTES_CAP;
window.paired = pairDevice(relay, invite, own, "Enclavis web", (code) => { window.code = code; }).then(({ deviceId }) => { window.deviceId = deviceId; return "paired"; }, (error) => "not paired: " + error.message);
window.connect = () => { link = createLink({ relay, route: invite.route, macKey: invite.macKey, own }); return link.connect().then(() => "linked"); };
/** A second device on the same page, paired with a code from enclavis-connect devices pair, so Connect keeps it as kind device. */
window.pairDesk = (code) => {
  deskOwn = newKeyPair();
  return pairDevice(relay, readInvite("#p=" + code + location.hash.slice(location.hash.indexOf("."))), deskOwn, "Desk device", () => undefined)
    .then(({ deviceId }) => { window.deskId = deviceId; desk = createLink({ relay, route: invite.route, macKey: invite.macKey, own: deskOwn }); return desk.connect(); })
    .then(() => "linked", (error) => "not linked: " + error.message);
};
/** A WebSocket on the link, closed as soon as it opens. A refusal says its status and body in the error. */
window.socket = (from, path) => new Promise((resolve) => {
  const socket = createSealedWebSocket(from === "desk" ? desk : link, path);
  const seen = { opened: false, errors: [] };
  const timer = setTimeout(() => resolve({ ...seen, timedOut: true }), 30000);
  socket.onopen = () => { seen.opened = true; socket.close(1000); };
  socket.addEventListener("error", (event) => seen.errors.push(event.message ?? "error"));
  socket.addEventListener("close", (event) => { clearTimeout(timer); resolve({ ...seen, close: event.code }); });
});
window.linkDesk = () => { desk = createLink({ relay, route: invite.route, macKey: invite.macKey, own: deskOwn }); return desk.connect().then(() => "linked", (error) => "not linked: " + error.message); };
/** A WebSocket on the phone's link that stays open until release, with the first message it got. */
window.hold = (path) => new Promise((resolve) => {
  const socket = window.held = createSealedWebSocket(link, path);
  const seen = { opened: false, errors: [] };
  const timer = setTimeout(() => resolve({ ...seen, timedOut: true }), 30000);
  socket.addEventListener("message", (event) => { clearTimeout(timer); seen.opened = true; seen.first = String(event.data); resolve(seen); });
  socket.addEventListener("error", (event) => seen.errors.push(event.message ?? "error"));
  socket.addEventListener("close", (event) => { clearTimeout(timer); resolve({ ...seen, close: event.code }); });
});
window.release = () => new Promise((resolve) => { window.held.addEventListener("close", (event) => resolve(event.code)); window.held.close(1000); });
const pattern = (size, seed) => { const bytes = new Uint8Array(size); for (let at = 0; at < size; at += 1) bytes[at] = (at * 31 + seed) & 0xff; return bytes; };
const hex = (buffer) => Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
/** The answer as its frames come, so a stream the Mac stops still says how many bytes came before the stop and why. */
const streamed = (over, method, path) => new Promise((resolve) => {
  const parts = [];
  let status = 0;
  const started = performance.now();
  const done = async (outcome) => { const body = new Uint8Array(await new Blob(parts).arrayBuffer()); resolve({ status, size: body.length, sha256: hex(await crypto.subtle.digest("SHA-256", body)), ms: Math.round(performance.now() - started), ...outcome }); };
  over.open(Frame.RequestHead, new TextEncoder().encode(JSON.stringify({ method, path, headers: {} })), {
    head: (code) => { status = code; },
    body: (chunk) => parts.push(chunk.slice()),
    end: () => void done({ ended: true }),
    fail: (error) => void done({ failed: error.message, code: error.code }),
  }).then((stream) => stream.send(Frame.RequestEnd), (error) => resolve({ status: -1, error: error.message }));
});
/** One request on the link, or on the desk device's with from "desk". body is { size, seed } for bytes, or JSON. The answer comes back as status, headers, size, hash and short text. */
window.ask = async (method, path, { body, contentType, headers, raw, from } = {}) => {
  const over = from === "desk" ? desk : link;
  if (raw) return streamed(over, method, path);
  const sent = body && typeof body.size === "number" ? pattern(body.size, body.seed) : body;
  const started = performance.now();
  try {
    const answer = await over.request(method, path, sent, { contentType, headers });
    return { status: answer.status, headers: answer.headers, size: answer.body.length, sha256: hex(await crypto.subtle.digest("SHA-256", answer.body)), text: answer.body.length <= 2000 ? new TextDecoder().decode(answer.body) : "", ms: Math.round(performance.now() - started) };
  } catch (error) { return { status: -1, error: error.message, code: error.code }; }
};
`;

export const steps = [
  {
    setup: "A loopback stand in runner with its home in the run folder: an upload token signed for 3,000,001 bytes, one signed for exactly 25 MB, and two assets (3 MB and exactly 25 MB) plus one a byte over 25 MB. Connect restarts with only the runner setting. The runner command it names only notes that it ran.",
    run: async (ctx, state) => {
      state.tokens = { "upload token": token(), "cap upload token": token(), "unsigned upload token": token(), "asset token": token(), "cap asset token": token(), "over cap asset token": token(), "unknown asset token": token() };
      state.signed = { "upload token": 3_000_001, "cap upload token": cap };
      state.assets = {
        "asset token": { bytes: pattern(3 * 1024 * 1024 + 7, 11), type: "image/png", etag: "\"stub-v1\"" },
        "cap asset token": { bytes: pattern(cap, 13), type: "application/octet-stream", etag: "\"stub-cap\"" },
        "over cap asset token": { bytes: pattern(cap + 1, 17), type: "application/octet-stream", etag: "\"stub-over\"" },
      };
      state.stored = [];
      state.tickets = new Set();
      state.runner = stubRunner(state);
      const port = state.port = await freePort();
      await new Promise((resolve) => state.runner.server.listen(port, "127.0.0.1", resolve));
      ctx.onStop(() => { state.runner.server.closeAllConnections(); return new Promise((resolve) => state.runner.server.close(resolve)); });
      const folder = join(ctx.dir, "rby"); const base = join(folder, "base");
      mkdirSync(join(base, "userdata"), { recursive: true, mode: 0o700 });
      writeFileSync(join(base, "userdata", "server-runtime.json"), JSON.stringify({ pid: process.pid, port }));
      state.calls = join(folder, "command-calls.txt");
      writeFileSync(state.calls, "");
      const command = state.command = join(folder, "enclavis");
      writeFileSync(command, `#!/bin/sh\necho "$1 $2 $3" >> "${state.calls}"\nexit 1\n`, { mode: 0o755 });
      ctx.env[setting] = JSON.stringify({ command, baseDir: base });
      await ctx.stopConnect();
      const started = await ctx.start();
      const bundled = await build({ stdin: { contents: pageScript, resolveDir: join(repo, "apps/phone"), loader: "js" }, bundle: true, format: "esm", write: false, target: "es2022" });
      state.script = bundled.outputFiles[0].text;
      return [started, ctx.save("scratch-setting.txt", `${setting} names the stand in runner at 127.0.0.1:${port}\nsigned sizes: ${JSON.stringify(state.signed)}\n`)];
    },
  },
  phoneSteps[1],
  {
    user: "Opens the pairing link in the web app, then types the six digits it shows on the Mac: enclavis-connect devices phone confirm <code>.",
    see: "The web app shows six digits, Connect says it is paired, and the web app links to the Mac over the relay. The web app reads the cap sealed-link-web gives: 26,214,400 bytes.",
    run: async (ctx, state) => {
      const browser = state.browser = await openBrowser(ctx);
      browser.root.on("Fetch.requestPaused", ({ requestId, request }) => {
        const script = new URL(request.url).pathname.endsWith(".js");
        const body = script ? state.script : "<!doctype html><title>Runner bytes check</title><script type=module src=/runner-bytes-check.js></script>";
        browser.root.send("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: script ? "text/javascript" : "text/html" }, { name: "content-security-policy", value: csp }], body: Buffer.from(body).toString("base64") }).catch(() => {});
      });
      await browser.root.send("Fetch.enable", { patterns: [{ urlPattern: `${page}*`, requestStage: "Request" }] });
      await browser.go(`${page}${new URL(state.link).hash}`);
      let code;
      for (let tries = 0; tries < 100 && !code; tries += 1) { await pause(300); code = await browser.evaluate("window.code"); }
      if (!/^\d{6}$/.test(code ?? "")) fail("The web app did not show six digits.", ctx.save("pair-page.txt", String(await browser.evaluate("String(window.code)"))));
      const confirmed = await ctx.check("phone-confirm", `enclavis-connect devices phone confirm ${code} --confirm`, "The phone is paired");
      const paired = await browser.evaluate("window.paired");
      const linked = await browser.evaluate("window.connect()");
      const pageCap = await browser.evaluate("window.cap");
      const saved = ctx.save("pair.txt", `web app: ${paired}, ${linked}\nRUNNER_BYTES_CAP: ${pageCap}\n`);
      if (paired !== "paired" || linked !== "linked") fail("The web app did not pair and link.", confirmed.path, saved);
      if (pageCap !== cap) fail("sealed-link-web does not give the 25 MB cap.", saved);
      return [confirmed.path, saved];
    },
  },
  ...uploadSteps(),
  ...assetSteps(),
  ...kindSteps(),
  ...gateSteps(),
  ...streamSteps(),
];

// An evaluate waits 30 seconds at most, and a 25 MB upload takes longer, so the page keeps each answer until it is read.
let asked = 0;
const ask = async (state, method, label, rest, options = {}) => {
  const id = asked += 1;
  await state.browser.evaluate(`(window.answers ??= {}, ask(${JSON.stringify(method)}, ${JSON.stringify(rest(label === undefined ? undefined : state.tokens[label]))}, ${JSON.stringify(options)}).then((answer) => { window.answers[${id}] = answer; }), true)`);
  for (let tries = 0; tries < 600; tries += 1) {
    const answer = await state.browser.evaluate(`window.answers[${id}]`);
    if (answer !== undefined) return answer;
    await pause(250);
  }
  fail(`The web app had no answer to a ${method} in 150 seconds.`);
};
const upload = (suffix = "") => (value) => `/api/attachments/upload/${value}${suffix}`;
const asset = (name = "harbour%20plan.png") => (value) => `/api/assets/${value}/${name}`;
const errorOf = (answer) => { try { return JSON.parse(answer.text).error ?? {}; } catch { return {}; } };
const since = (state, from) => state.runner.seen.slice(from);

function uploadSteps() {
  return [
    {
      user: "The web app uploads a 3,000,001 byte file as image/png to its upload token, with an Authorization and a Cookie header of its own. It then uploads to a token the runner never signed.",
      see: "The runner stores the file: the same size and the same SHA-256 as the web app sent, with Content-Type image/png and Content-Length 3000001, and answers small JSON. Authorization and Cookie never reach it. The unsigned token gets the runner's own 404, which shows the answer is the runner's.",
      run: async (ctx, state) => {
        const from = state.runner.seen.length;
        const sent = sha(pattern(3_000_001, 5));
        const good = await ask(state, "POST", "upload token", upload(), { body: { size: 3_000_001, seed: 5 }, contentType: "image/png", headers: { authorization: "Bearer page-pass", cookie: "session=page" } });
        const unsigned = await ask(state, "POST", "unsigned upload token", upload(), { body: { size: 1000, seed: 5 }, contentType: "image/png" });
        const seen = since(state, from);
        const evidence = ctx.save("upload.json", JSON.stringify({ sentSha256: sent, good, unsigned, runnerSaw: seen, stored: state.stored }, null, 2));
        const at = seen.find((each) => each.token === "upload token");
        if (good.status !== 200 || JSON.parse(good.text).size !== 3_000_001 || JSON.parse(good.text).sha256 !== sent) fail("The upload was not stored whole.", evidence);
        if (at?.stored?.size !== 3_000_001 || at.stored.sha256 !== sent || at.contentType !== "image/png" || at.contentLength !== "3000001") fail("The runner did not get the file with its type and size.", evidence);
        if (at.authorization || at.cookie) fail("Authorization or Cookie reached the runner.", evidence);
        if (unsigned.status !== 404 || errorOf(unsigned).code !== "upload_not_found") fail("An unsigned token did not get the runner's 404.", evidence);
        return evidence;
      },
    },
    {
      user: "Control for the header check: the journey itself sends the stand in runner a request with Authorization and Cookie, not through Connect.",
      see: "The runner notes both headers, so its record would show them had Connect passed them on.",
      run: async (ctx, state) => {
        const from = state.runner.seen.length;
        await fetch(`http://127.0.0.1:${state.port}/api/assets/${state.tokens["asset token"]}/x`, { headers: { authorization: "Bearer page-pass", cookie: "session=page" } }).then((answer) => answer.arrayBuffer());
        const seen = since(state, from);
        const evidence = ctx.save("header-control.json", JSON.stringify(seen, null, 2));
        if (!seen[0]?.authorization || !seen[0]?.cookie) fail("The runner record does not show headers it was sent.", evidence);
        return evidence;
      },
    },
    {
      user: "The web app uploads exactly 25 MB (26,214,400 bytes) to the token signed for that size, then 26,214,401 bytes to the same token.",
      see: "The 25 MB file is stored whole. The larger one gets 413 too_large with the limit 26214400 before any byte goes on: the runner sees no request for it.",
      run: async (ctx, state) => {
        const from = state.runner.seen.length;
        const atCap = await ask(state, "POST", "cap upload token", upload(), { body: { size: cap, seed: 9 } });
        const middle = state.runner.seen.length;
        const over = await ask(state, "POST", "cap upload token", upload(), { body: { size: cap + 1, seed: 9 } });
        await pause(2_000);
        const evidence = ctx.save("upload-cap.json", JSON.stringify({ atCap: { ...atCap, text: undefined, answer: atCap.text }, over, runnerSaw: since(state, from), runnerSawForOver: since(state, middle) }, null, 2));
        if (atCap.status !== 200 || JSON.parse(atCap.text).size !== cap || JSON.parse(atCap.text).sha256 !== sha(pattern(cap, 9))) fail("A file of exactly 25 MB was not stored whole.", evidence);
        if (over.status !== 413 || errorOf(over).code !== "too_large" || errorOf(over).limit !== cap) fail("A file over 25 MB did not get 413 too_large with the limit.", evidence);
        if (since(state, middle).length !== 0) fail("The runner saw a request for a file over 25 MB.", evidence);
        return evidence;
      },
    },
  ];
}

const keptBack = ["set-cookie", "x-runner-extra", "access-control-allow-origin"];
function assetSteps() {
  return [
    {
      user: "The web app reads a 3 MB asset by its token and name with GET, then with HEAD.",
      see: "GET gives 200 and the same bytes the runner holds, with Content-Type, Content-Length, ETag, Cache-Control, Last-Modified and Accept-Ranges, and none of the runner's other headers. HEAD gives the same headers and no body.",
      run: async (ctx, state) => {
        const held = state.assets["asset token"];
        const full = await ask(state, "GET", "asset token", asset());
        const head = await ask(state, "HEAD", "asset token", asset());
        const evidence = ctx.save("asset.json", JSON.stringify({ heldSha256: sha(held.bytes), heldSize: held.bytes.length, full, head, runnerSaw: state.runner.seen.slice(-2) }, null, 2));
        if (full.status !== 200 || full.size !== held.bytes.length || full.sha256 !== sha(held.bytes)) fail("GET did not give the asset whole.", evidence);
        const wanted = { "content-type": "image/png", "content-length": String(held.bytes.length), etag: held.etag, "cache-control": "private, max-age=60", "last-modified": "Tue, 15 Dec 2026 09:00:00 GMT", "accept-ranges": "bytes" };
        for (const answer of [full, head]) {
          if (Object.entries(wanted).some(([name, value]) => answer.headers[name] !== value)) fail("An answer lacks a header the asset route passes on.", evidence);
          if (keptBack.some((name) => name in answer.headers)) fail("An answer carries a runner header that is not on the list.", evidence);
        }
        if (head.status !== 200 || head.size !== 0) fail("HEAD did not answer 200 with no body.", evidence);
        if (state.runner.seen.at(-1)?.name !== "harbour plan.png") fail("The runner did not get the asset's name.", evidence);
        return evidence;
      },
    },
    {
      user: "The web app reads bytes 1000 to 70999 with Range, then the asset with If-None-Match set to its ETag, then with an ETag the runner does not have.",
      see: "Range gives 206 with Content-Range bytes 1000-70999/3145735 and exactly those bytes. The matching ETag gives 304 and no body. The other ETag gives 200 and the whole asset, so 304 is the runner's answer to a match and nothing else.",
      run: async (ctx, state) => {
        const held = state.assets["asset token"];
        const from = state.runner.seen.length;
        const ranged = await ask(state, "GET", "asset token", asset(), { headers: { range: "bytes=1000-70999" } });
        const matched = await ask(state, "GET", "asset token", asset(), { headers: { "if-none-match": held.etag } });
        const other = await ask(state, "GET", "asset token", asset(), { headers: { "if-none-match": "\"stub-old\"" } });
        const evidence = ctx.save("asset-range.json", JSON.stringify({ wantedRangeSha256: sha(held.bytes.subarray(1000, 71000)), ranged, matched, other, runnerSaw: since(state, from) }, null, 2));
        if (ranged.status !== 206 || ranged.headers["content-range"] !== `bytes 1000-70999/${held.bytes.length}` || ranged.size !== 70000 || ranged.sha256 !== sha(held.bytes.subarray(1000, 71000))) fail("Range did not give 206 with exactly the bytes asked.", evidence);
        if (matched.status !== 304 || matched.size !== 0 || matched.headers.etag !== held.etag) fail("A matching If-None-Match did not give 304.", evidence);
        if (other.status !== 200 || other.sha256 !== sha(held.bytes)) fail("An ETag the runner does not have did not give the whole asset.", evidence);
        if (since(state, from)[0]?.range !== "bytes=1000-70999" || since(state, from)[1]?.["if-none-match"] !== held.etag) fail("The runner did not get Range or If-None-Match.", evidence);
        return evidence;
      },
    },
    {
      user: "The web app reads an asset of exactly 25 MB, then one of 26,214,401 bytes.",
      see: "The 25 MB asset comes back whole. The larger one gets 502 too_large with the limit, and no byte of it.",
      run: async (ctx, state) => {
        const atCap = await ask(state, "GET", "cap asset token", asset("big.bin"));
        const over = await ask(state, "GET", "over cap asset token", asset("big.bin"));
        const evidence = ctx.save("asset-cap.json", JSON.stringify({ atCap, over }, null, 2));
        if (atCap.status !== 200 || atCap.size !== cap || atCap.sha256 !== sha(state.assets["cap asset token"].bytes)) fail("An asset of exactly 25 MB did not come back whole.", evidence);
        if (over.status !== 502 || errorOf(over).code !== "too_large" || errorOf(over).limit !== cap) fail("An asset over 25 MB was not refused with too_large.", evidence);
        return evidence;
      },
    },
    {
      user: "The web app reads two assets the runner sends chunked, with no Content-Length: one of 6 MiB and 5 bytes, then one 3 MiB over 25 MB. It reads the larger one twice: frame by frame, and with link.request.",
      see: "The 6 MiB asset comes back whole and byte exact. The larger one stops at 25 MB at most: the stream ends within a minute with too_large, and link.request fails with too_large too.",
      run: async (ctx, state) => {
        state.tokens["chunked asset token"] = token();
        state.tokens["chunked over cap token"] = token();
        state.assets["chunked asset token"] = { bytes: pattern(6 * 1024 * 1024 + 5, 19), type: "application/octet-stream", etag: "\"stub-chunked\"", chunked: true };
        state.assets["chunked over cap token"] = { bytes: pattern(cap + 3 * 1024 * 1024, 23), type: "application/octet-stream", etag: "\"stub-chunked-over\"", chunked: true };
        const from = state.runner.seen.length;
        const under = await ask(state, "GET", "chunked asset token", asset("chunks.bin"), { raw: true });
        const over = await ask(state, "GET", "chunked over cap token", asset("chunks.bin"), { raw: true });
        const overRequest = await ask(state, "GET", "chunked over cap token", asset("chunks.bin"));
        await pause(1_000);
        const runnerSaw = since(state, from).map(({ route, token: label, wrote, finished }) => ({ route, token: label, wrote, finished }));
        const evidence = ctx.save("asset-chunked.json", JSON.stringify({ cap, heldUnderSha256: sha(state.assets["chunked asset token"].bytes), under, over, overRequest, runnerSaw }, null, 2));
        const held = state.assets["chunked asset token"].bytes;
        if (under.status !== 200 || !under.ended || under.size !== held.length || under.sha256 !== sha(held)) fail("A chunked asset under 25 MB did not come back whole and byte exact.", evidence);
        if (over.size > cap) fail("More than 25 MB of a chunked answer reached the web app.", evidence);
        if (over.ended || over.code !== "too_large" || over.ms > 60_000) fail("A chunked answer over 25 MB did not end with too_large.", evidence);
        if (overRequest.status !== -1 || overRequest.code !== "too_large") fail("link.request did not fail with too_large for a chunked answer over 25 MB.", evidence);
        return evidence;
      },
    },
  ];
}

const refusal = (answer) => { const said = /\((\d{3})\): (.*)$/s.exec(answer.errors?.[0] ?? ""); let code; try { code = JSON.parse(said?.[2] ?? "").error?.code; } catch { code = undefined; } return { opened: answer.opened, status: said ? Number(said[1]) : undefined, code }; };
function kindSteps() {
  return [
    {
      user: "Pairs a second device that is not a phone: enclavis-connect devices pair --name 'Desk device' --confirm, and the web app pairs a second key with that code. On its link it reads the asset, uploads 1,000 bytes, asks for the runner's description and opens /ws. The phone does the same four on its own link.",
      see: "Connect lists the desk device as kind device. Each of its four requests is refused, with status and code noted, and the runner sees none. The phone's asset read and upload get 200, its description is the runner's, and its /ws reaches the runner bridge (502 runner_unavailable, as the stand in runner issues no session).",
      run: async (ctx, state) => {
        state.tokens["small upload token"] = token();
        state.signed["small upload token"] = 1000;
        const offered = await ctx.check("desk-pair", "enclavis-connect devices pair --name 'Desk device' --confirm", "Type this code on the other device");
        const code = offered.out.match(/other device: ([0-9A-Z ]+)/)?.[1].replace(/ /g, "");
        const linked = await state.browser.evaluate(`pairDesk(${JSON.stringify(code)})`);
        const listed = await ctx.check("desk-list", "enclavis-connect devices list");
        const deskId = await state.browser.evaluate("window.deskId");
        const kind = JSON.parse(listed.out).devices.find((each) => each.deviceId === deskId)?.kind;
        if (linked !== "linked" || kind !== "device") fail("The desk device did not pair as kind device and link.", offered.path, listed.path);
        const four = async (from) => {
          const read = await ask(state, "GET", "asset token", asset(), { from });
          const sent = await ask(state, "POST", "small upload token", upload(), { body: { size: 1000, seed: 3 }, from });
          const described = await ask(state, "GET", undefined, () => "/.well-known/t3/environment", { from });
          const socket = refusal(await state.browser.evaluate(`socket(${JSON.stringify(from)}, "/ws")`));
          return { read: { status: read.status, code: errorOf(read).code }, upload: { status: sent.status, code: errorOf(sent).code }, description: { status: described.status, code: errorOf(described).code, environmentId: described.status === 200 ? JSON.parse(described.text).environmentId : undefined }, ws: socket };
        };
        const from = state.runner.seen.length;
        const desk = await four("desk");
        const seenDesk = since(state, from);
        const phone = await four("phone");
        const evidence = ctx.save("device-kind.json", JSON.stringify({ deskKind: kind, desk, runnerSawForDesk: seenDesk, phone }, null, 2));
        if (Object.values(desk).some((each) => each.opened || each.status < 400 || each.status === undefined || typeof each.code !== "string")) fail("A device that is not a phone was not refused with a status and a code.", evidence);
        if (seenDesk.length !== 0) fail("The runner saw a request from a device that is not a phone.", evidence);
        if (phone.read.status !== 200 || phone.upload.status !== 200 || phone.description.environmentId !== "stub-runner" || phone.ws.status !== 502 || phone.ws.code !== "runner_unavailable") fail("The phone did not reach the runner on the same routes, so the refusals prove nothing.", evidence);
        return [offered.path, listed.path, evidence];
      },
    },
  ];
}

const offList = [
  ["GET", "asset token", (value) => `/api/assets/${value}`, "an asset with no name"],
  ["GET", "asset token", (value) => `/api/assets/${value}/harbour/extra`, "an asset with three segments"],
  ["POST", "asset token", asset(), "POST to an asset"],
  ["PUT", "upload token", upload(), "PUT to an upload"],
  ["GET", "upload token", upload(), "GET of an upload"],
  ["POST", "upload token", upload("/extra"), "an upload with a second segment"],
  ["POST", "upload token", (value) => `/api/attachments/upload/${value.replace(".", "")}`, "an upload token with no signature"],
  ["GET", undefined, () => "/api/attachments", "the bare attachments prefix"],
  ["GET", undefined, () => "/api/assets/", "the bare assets prefix"],
];

function gateSteps() {
  return [
    {
      user: "The web app asks for nine paths near the two routes but not on the list, then the listed asset path.",
      see: "Each of the nine gets 403 and the runner sees none of them. The listed path right after gets 200.",
      run: async (ctx, state) => {
        const from = state.runner.seen.length;
        const answers = [];
        for (const [method, label, rest, what] of offList) answers.push({ what, method, ...(await ask(state, method, label, rest, method === "GET" ? {} : { body: { size: 10, seed: 1 } })) });
        const seenOff = since(state, from);
        const listed = await ask(state, "GET", "asset token", asset());
        const evidence = ctx.save("off-list.json", JSON.stringify({ answers: answers.map(({ what, method, status, text }) => ({ what, method, status, text })), runnerSawOffList: seenOff, listed: { status: listed.status, size: listed.size } }, null, 2));
        if (answers.some((each) => each.status !== 403)) fail("A path off the list was not refused with 403.", evidence);
        if (seenOff.length !== 0) fail("The runner saw a path off the list.", evidence);
        if (listed.status !== 200) fail("The listed path did not get 200, so the 403s prove nothing.", evidence);
        return evidence;
      },
    },
    {
      user: "Turns the phone remote off: enclavis-connect devices phone off --confirm. The web app links again, reads the asset and uploads a small file. Then the phone remote goes back on and it reads the asset again.",
      see: "With the remote off, both get 409 phone_remote_off and the runner sees neither. With it on again, the asset read gets 200.",
      run: async (ctx, state) => {
        const off = await ctx.check("phone-off", "enclavis-connect devices phone off --confirm", "\"phone\": false");
        const relink = async () => { let linked; for (let tries = 0; tries < 10 && linked !== "linked"; tries += 1) { linked = await state.browser.evaluate("window.connect().catch((error) => error.message)"); if (linked !== "linked") await pause(1_000); } return linked; };
        const linkedOff = await relink();
        const from = state.runner.seen.length;
        const read = await ask(state, "GET", "asset token", asset());
        const sent = await ask(state, "POST", "upload token", upload(), { body: { size: 1000, seed: 3 } });
        const seenOff = since(state, from);
        const on = await ctx.check("phone-on-again", "enclavis-connect devices phone on --confirm", "\"phone\": true");
        const linkedOn = await relink();
        const again = await ask(state, "GET", "asset token", asset());
        const evidence = ctx.save("remote-off.json", JSON.stringify({ linkedOff, read, sent, runnerSawWhileOff: seenOff, linkedOn, again: { status: again.status, size: again.size } }, null, 2));
        if (read.status !== 409 || errorOf(read).code !== "phone_remote_off" || sent.status !== 409 || errorOf(sent).code !== "phone_remote_off") fail("With the phone remote off a byte route did not get 409 phone_remote_off.", evidence, off.path);
        if (seenOff.length !== 0) fail("The runner saw a request while the phone remote was off.", evidence);
        if (again.status !== 200) fail("With the phone remote on again the asset read did not get 200.", evidence, on.path);
        return [off.path, on.path, evidence];
      },
    },
    {
      user: "Reads the daemon log, Connect's data folder (its database and Activity included) and every other file in the run folder except the browser's own profile, looking for each token.",
      see: "No token is anywhere. The control: the same search finds a token placed in memory, and the daemon log holds one runner_bytes line for each request that reached the byte routes, with route and status only. The runner command was never asked for a session.",
      run: async (ctx, state) => {
        const files = [];
        const walk = (dir) => { for (const name of readdirSync(dir)) { const path = join(dir, name); if (path === join(ctx.dir, "browser-profile")) continue; const info = statSync(path, { throwIfNoEntry: false }); if (info?.isDirectory()) walk(path); else if (info?.isFile()) files.push(path); } };
        walk(ctx.dir);
        const tokens = Object.entries(state.tokens);
        const found = (bytes) => tokens.filter(([, value]) => bytes.includes(Buffer.from(value)) || bytes.includes(Buffer.from(value.split(".")[0]))).map(([label]) => label);
        const hits = files.flatMap((path) => found(readFileSync(path)).map((label) => ({ file: path.slice(ctx.dir.length + 1), label })));
        const control = found(Buffer.from(`noise ${state.tokens["asset token"]} noise`));
        const log = readFileSync(join(ctx.dir, "daemon.log"), "utf8");
        const lines = log.split("\n").filter((line) => line.includes("\"runner_bytes\""));
        const calls = readFileSync(state.calls, "utf8");
        const evidence = ctx.save("token-search.json", JSON.stringify({ filesSearched: files.length, hits, control, runnerBytesLines: lines, commandCalls: calls.split("\n").filter(Boolean) }, null, 2));
        if (!files.includes(join(ctx.dir, "daemon.log")) || !files.some((path) => path.endsWith("connect.sqlite"))) fail("The search missed the daemon log or Connect's database.", evidence);
        if (hits.length) fail("A token is written in the run folder.", evidence);
        if (control.join() !== "asset token") fail("The search does not find a token it was given, so finding none proves nothing.", evidence);
        if (lines.length < 12 || lines.some((line) => !/"route":"(upload|asset)"/.test(line) || !/"status":"\d{3}"/.test(line) || line.includes("/api/"))) fail("The daemon log lacks the runner_bytes lines, or one names a path.", evidence);
        if (/auth session issue/.test(calls)) fail("Connect asked the runner for a session for a byte route.", evidence);
        return evidence;
      },
    },
  ];
}

const activity = async (ctx, name) => {
  const read = await ctx.check(name, "enclavis-connect control activity");
  const said = JSON.parse(read.out);
  if (Object.keys(said).sort().join() !== "busy,lastActivityAt,nextDueAt,open" || typeof said.busy !== "boolean" || typeof said.open !== "number") fail("control activity did not print busy, open, lastActivityAt and nextDueAt alone.", read.path);
  return { ...said, path: read.path };
};
const stream = "/api/preview-stream/ws?threadId=thread-7&tabId=tab-3&wsTicket=device-ticket";
const download = () => "/api/preview-stream/download?threadId=thread-7&tabId=tab-3&id=download-1&wsTicket=device-ticket";
const previewUpload = () => "/api/preview-stream/upload?threadId=thread-7&tabId=tab-3&chooser=chooser-1&wsTicket=device-ticket";
function streamSteps() {
  return [
    {
      setup: "The runner command now issues a session as the runner does: auth session list prints none, issue prints a token for 24 hours. The stand in runner mints a WebSocket ticket for that token alone, and serves its live browser stream only with such a ticket and a thread and tab.",
      user: "Reads enclavis-connect control activity. The web app opens the browser stream on the phone's link, sending a wsTicket of its own, and keeps it open. Activity is read again. The desk device opens the same path on its link.",
      see: "Before: busy false and open 0. The phone's stream opens and its first message is the runner's. The runner saw one wsTicket, Connect's, never the web app's, with thread-7 and tab-3. While it is open Activity says open 1, still busy false, and the same lastActivityAt. The desk device is refused with 403 and the runner sees no request from it.",
      run: async (ctx, state) => {
        state.session = `session-${randomBytes(24).toString("base64url")}`;
        writeFileSync(state.command, `#!/bin/sh\necho "$1 $2 $3" >> "${state.calls}"\ncase "$1 $2 $3" in\n"auth session list") echo '[]' ;;\n"auth session issue") echo '{"token":"${state.session}","expiresAt":"${new Date(Date.now() + 24 * 3_600_000).toISOString()}"}' ;;\n"auth session revoke") ;;\n*) exit 1 ;;\nesac\n`, { mode: 0o755 });
        const before = await activity(ctx, "activity-before");
        const from = state.runner.seen.length;
        const held = await state.browser.evaluate(`hold(${JSON.stringify(stream)})`);
        const seenPhone = since(state, from).filter((each) => each.method === "UPGRADE");
        const open = await activity(ctx, "activity-open");
        const relinked = await state.browser.evaluate("linkDesk()");
        const middle = state.runner.seen.length;
        const desk = refusal(await state.browser.evaluate(`socket("desk", ${JSON.stringify(stream)})`));
        const seenDesk = since(state, middle);
        state.heldFrom = from;
        state.activityBefore = before;
        const evidence = ctx.save("stream-open.json", JSON.stringify({ before, held, runnerSawPhone: seenPhone, open, relinked, desk, runnerSawDesk: seenDesk }, null, 2));
        if (before.busy !== false || before.open !== 0) fail("Activity said busy or an open socket before anything was open.", evidence, before.path);
        if (!held.opened || held.first !== "frame for tab-3") fail("The phone did not open the runner's browser stream.", evidence);
        if (seenPhone.length !== 1 || seenPhone[0].ticket !== "connect" || seenPhone[0].tickets !== 1 || seenPhone[0].threadId !== "thread-7" || seenPhone[0].tabId !== "tab-3") fail("The runner did not get Connect's own ticket alone with the thread and tab.", evidence);
        if (open.open !== 1 || open.busy !== false || open.lastActivityAt !== before.lastActivityAt) fail("Activity did not count the open stream in open alone, or called it work.", evidence, open.path);
        if (relinked !== "linked" || desk.opened || desk.status !== 403 || typeof desk.code !== "string") fail("The desk device was not refused the browser stream with 403.", evidence);
        if (seenDesk.length !== 0) fail("The runner saw a request from the desk device.", evidence);
        return [before.path, open.path, evidence];
      },
    },
    {
      user: "The web app downloads a browser stream file and uploads 1,000 bytes as multipart to the chooser with a Content-Disposition of its own, both with a wsTicket of its own, then uploads 26,214,401 bytes. The desk device asks for the same download and upload.",
      see: "The phone's download gets 200 with the runner's bytes and its file name in Content-Disposition, and the upload gets 204. The runner saw Connect's ticket alone on each and the upload whole. The larger upload gets 413 too_large and the runner sees none of it. Each desk request is refused with 403 and the runner sees none.",
      run: async (ctx, state) => {
        state.download = pattern(2 * 1024 * 1024 + 3, 29);
        state.fileName = "attachment; filename=\"harbour report.pdf\"; filename*=UTF-8''harbour%20report.pdf";
        const from = state.runner.seen.length;
        const got = await ask(state, "GET", undefined, download);
        const sent = await ask(state, "POST", undefined, previewUpload, { body: { size: 1000, seed: 31 }, contentType: "multipart/form-data; boundary=stub", headers: { "content-disposition": "attachment; filename=\"asked.bin\"" } });
        const seenPhone = since(state, from).filter((each) => each.route.startsWith("preview"));
        const middle = state.runner.seen.length;
        const over = await ask(state, "POST", undefined, previewUpload, { body: { size: cap + 1, seed: 31 }, contentType: "multipart/form-data; boundary=stub" });
        const deskGot = await ask(state, "GET", undefined, download, { from: "desk" });
        const deskSent = await ask(state, "POST", undefined, previewUpload, { body: { size: 1000, seed: 31 }, from: "desk" });
        await pause(1_000);
        const seenAfter = since(state, middle);
        const evidence = ctx.save("stream-bytes.json", JSON.stringify({ wantedSha256: sha(state.download), got: { ...got, text: undefined }, sent, runnerSawPhone: seenPhone, over, desk: { download: { status: deskGot.status, code: errorOf(deskGot).code }, upload: { status: deskSent.status, code: errorOf(deskSent).code } }, runnerSawAfter: seenAfter }, null, 2));
        if (got.status !== 200 || got.sha256 !== sha(state.download) || got.headers["content-type"] !== "application/pdf") fail("The phone's browser stream download did not come back whole.", evidence);
        if (got.headers["content-disposition"] !== state.fileName) fail("The phone did not get the runner's file name in Content-Disposition.", evidence);
        if (sent.status !== 204) fail("The phone's browser stream upload did not get 204.", evidence);
        if (seenPhone[1]?.headers.includes("content-disposition")) fail("Content-Disposition on a request reached the runner.", evidence);
        if (seenPhone.length !== 2 || seenPhone.some((each) => each.ticket !== "connect" || each.tickets !== 1) || seenPhone[1].stored?.sha256 !== sha(pattern(1000, 31)) || seenPhone[1].contentType !== "multipart/form-data; boundary=stub") fail("The runner did not get Connect's ticket alone and the whole upload.", evidence);
        if (over.status !== 413 || errorOf(over).code !== "too_large") fail("A browser stream upload over 25 MB did not get 413 too_large.", evidence);
        if (deskGot.status !== 403 || deskSent.status !== 403) fail("The desk device was not refused the browser stream bytes with 403.", evidence);
        if (seenAfter.length !== 0) fail("The runner saw the upload over 25 MB or a desk request.", evidence);
        return evidence;
      },
    },
    {
      user: "The web app closes the browser stream. Activity is read again. Then the daemon log is searched for the runner session token and each ticket.",
      see: "The runner sees the stream close. Activity says busy false, open 0, and the lastActivityAt it said before the stream opened. The log has runner_session_issued and the preview_download and preview_upload runner_bytes lines, and no session token or ticket.",
      run: async (ctx, state) => {
        const code = await state.browser.evaluate("release()");
        let closed = false;
        for (let tries = 0; tries < 40 && !closed; tries += 1) { closed = since(state, state.heldFrom).some((each) => each.route === "preview ws" && each.closed); if (!closed) await pause(250); }
        const after = await activity(ctx, "activity-after");
        const log = readFileSync(join(ctx.dir, "daemon.log"), "utf8");
        const secrets = [state.session, ...state.tickets];
        const leaked = secrets.filter((value) => log.includes(value)).length;
        const control = [`noise ${state.session} noise`].filter((text) => text.includes(state.session)).length;
        const lines = log.split("\n").filter((line) => /"runner_bytes".*"route":"preview_(download|upload)"/.test(line));
        const evidence = ctx.save("stream-closed.json", JSON.stringify({ code, closed, after, secretsSearched: secrets.length, leaked, control, previewLines: lines, sessionIssued: log.includes("runner_session_issued") }, null, 2));
        if (!closed) fail("The runner did not see the browser stream close.", evidence);
        if (after.busy !== false || after.open !== 0) fail("Activity still said busy or an open socket after the stream closed.", evidence, after.path);
        if (after.lastActivityAt !== state.activityBefore.lastActivityAt) fail("Opening or closing the stream moved lastActivityAt.", evidence, after.path);
        if (!log.includes("runner_session_issued") || lines.length < 3) fail("The daemon log lacks the session or the browser stream runner_bytes lines.", evidence);
        if (control !== 1 || leaked !== 0) fail("A runner session token or ticket is in the daemon log.", evidence);
        return [after.path, evidence];
      },
    },
  ];
}
