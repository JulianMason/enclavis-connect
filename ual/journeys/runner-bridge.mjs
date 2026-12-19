// Runner bridge: a web app paired with Connect reaches the local Enclavis runner over the real relay.
// The runner is a scratch one built from a local clone of its source (UAL_RUNNER_SOURCE), with its
// own home in the run folder. Connect learns of it only from ENCLAVIS_CONNECT_SCRATCH_RUNNER, which a
// Connect on its default data folder ignores. A recorder sits between Connect and the runner, so the
// journey sees every request Connect makes; it keeps Connect's runner pass in memory only.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { build } from "esbuild";
import { openBrowser } from "../lib/browser.mjs";
import { csp, pause, phoneSteps, relay } from "../lib/phone.mjs";
import { fail, freePort, repo } from "../lib/scratch.mjs";

export const title = "Runner bridge";
export const needs = [];

const source = process.env.UAL_RUNNER_SOURCE ?? join(homedir(), ".cache/enclavis-work/rb-src");
const page = `https://${relay}/runner-check`;
const setting = "ENCLAVIS_CONNECT_SCRATCH_RUNNER";
const scopes = ["orchestration:read", "orchestration:operate", "filesystem:read", "filesystem:write", "terminal:read", "terminal:operate", "source-control:write", "providers:manage", "preview:operate"];
// Ports other work on this Mac holds, beyond the ones freePort already skips.
const held = new Set([3874, 49374, 56571]);
const port = async () => { for (;;) { const found = await freePort(); if (!held.has(found)) return found; } };

/** A loopback recorder in front of the runner: HTTP and WebSocket upgrades pass through, and each is kept. */
const recorder = (state) => {
  const seen = [];
  const passes = [];
  const server = createServer((request, response) => {
    const bearer = request.headers.authorization?.startsWith("Bearer ") ? request.headers.authorization.slice(7) : undefined;
    if (bearer !== undefined && !passes.includes(bearer)) passes.push(bearer);
    const entry = { kind: "http", method: request.method, path: request.url, authorization: request.headers.authorization !== undefined, cookie: request.headers.cookie !== undefined, pass: bearer === undefined ? null : passes.indexOf(bearer) + 1 };
    seen.push(entry);
    const out = httpRequest({ host: "127.0.0.1", port: state.runnerPort, method: request.method, path: request.url, headers: request.headers }, (answer) => { entry.status = answer.statusCode; response.writeHead(answer.statusCode, answer.headers); answer.pipe(response); });
    out.on("error", () => { entry.status = 502; response.writeHead(502); response.end(); });
    request.pipe(out);
  });
  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url, "http://runner");
    seen.push({ kind: "ws", path: url.pathname, params: [...url.searchParams.keys()], tickets: url.searchParams.getAll("wsTicket").length, injectedTicket: url.searchParams.getAll("wsTicket").includes(state.injected), note: url.searchParams.get("note"), authorization: request.headers.authorization !== undefined, cookie: request.headers.cookie !== undefined });
    const upstream = connect(state.runnerPort, "127.0.0.1", () => {
      const lines = [];
      for (let at = 0; at < request.rawHeaders.length; at += 2) lines.push(`${request.rawHeaders[at]}: ${request.rawHeaders[at + 1]}`);
      upstream.write(`${request.method} ${request.url} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
      upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  return { seen, passes, server };
};

// The page the web app runs: it pairs as a phone does, links, then talks to the runner over the link.
const pageScript = `
import { createLink, createSealedWebSocket, forgetDevice, Frame, newKeyPair, pairDevice, readInvite, relayOf } from "@enclavis/sealed-link-web";

const invite = readInvite(location.hash);
const own = newKeyPair();
const relay = relayOf(location.host);
const text = new TextDecoder();
const bytes = new TextEncoder();
let link;
window.paired = pairDevice(relay, invite, own, "Runner bridge check", (code) => { window.code = code; }).then(() => "paired", (error) => "not paired: " + error.message);
window.connect = () => { link = createLink({ relay, route: invite.route, macKey: invite.macKey, own }); return link.connect().then(() => "linked"); };
window.forget = () => forgetDevice(link).then(() => "forgotten", (error) => "refused: " + error.message);
window.linkState = () => link.state;

// The same link, but each Upgrade frame also carries a pass and a cookie of the web app's own.
const pushy = () => ({ ...link, open: (type, payload, answer) => link.open(type, type === Frame.Upgrade ? bytes.encode(JSON.stringify({ ...JSON.parse(text.decode(payload)), headers: { authorization: "Bearer link-side-pass", cookie: "session=link-side" } })) : payload, answer) });

/** Opens a WebSocket on the runner, asks server.probe, and keeps it open or closes it with 1000. */
window.probe = (path, { keep = false, inject = false } = {}) => new Promise((resolve) => {
  const socket = createSealedWebSocket(inject ? pushy() : link, path);
  const seen = { path, opened: false, errors: [], reply: null };
  const done = () => { clearTimeout(timer); resolve(seen); };
  const timer = setTimeout(() => { seen.timedOut = true; done(); }, 60000);
  socket.onopen = () => { seen.opened = true; socket.send(JSON.stringify({ _tag: "Request", id: "1", tag: "server.probe", payload: {}, headers: [] })); };
  socket.onmessage = (event) => { seen.reply = JSON.parse(event.data); if (keep) { window.kept = socket; window.keptClose = new Promise((closed) => socket.addEventListener("close", (closing) => closed({ code: closing.code, wasClean: closing.wasClean }))); done(); } else socket.close(1000); };
  socket.addEventListener("error", (event) => seen.errors.push(event.message ?? "error"));
  socket.addEventListener("close", (event) => { seen.close = { code: event.code, wasClean: event.wasClean }; done(); });
});
/** Waits for the kept WebSocket to close, or says it is still open. */
window.keptClosed = (ms) => Promise.race([window.keptClose, new Promise((open) => setTimeout(() => open("still open"), ms))]);
/** One plain request on the link with any headers the web app likes. */
window.raw = (method, path, headers = {}) => new Promise((resolve) => {
  const parts = [];
  let status = 0;
  link.open(Frame.RequestHead, bytes.encode(JSON.stringify({ method, path, headers })), { head: (code) => { status = code; }, body: (chunk) => parts.push(text.decode(chunk)), end: () => resolve({ status, body: parts.join("") }), fail: (error) => resolve({ status: -1, body: error.message }) })
    .then((stream) => stream.send(Frame.RequestEnd));
});
`;

const succeeded = (result) => result.opened && result.reply?._tag === "Exit" && result.reply.requestId === "1" && result.reply.exit?._tag === "Success" && typeof result.reply.exit.value?.serverTime === "string";
const refusedWith = (result, status, code) => !result.opened && result.close?.code === 1006 && result.errors.some((error) => error.includes(`(${status})`) && error.includes(code));

/** The runner's own command line, run as the owner would, never through Connect. Its output is not kept. */
const runner = (state, args) => execFileSync(state.wrapper, [...args, "--base-dir", state.base], { env: state.env, encoding: "utf8", timeout: 120_000 });
const sessions = (state) => JSON.parse(runner(state, ["auth", "session", "list", "--json"]));
const connectSessions = (state) => sessions(state).filter((each) => each.subject === "connect");
const ticketStatus = async (state, pass) => (await fetch(`http://127.0.0.1:${state.runnerPort}/api/auth/websocket-ticket`, { method: "POST", headers: { authorization: `Bearer ${pass}` } })).status;

const probe = async (ctx, state, name, path, options = {}) => {
  const result = await state.browser.evaluate(`probe(${JSON.stringify(path)}, ${JSON.stringify(options)})`);
  return { result, path: ctx.save(`${name}.json`, JSON.stringify(result, null, 2)) };
};
const recorded = (ctx, state, name, from = 0) => ctx.save(`${name}-recorder.json`, JSON.stringify(state.record.seen.slice(from), null, 2));

/** Starts the scratch runner, waits until it records its port, and points that record at the recorder. */
const startRunner = async (ctx, state) => {
  state.runnerPort = await port();
  const runtime = join(state.base, "userdata", "server-runtime.json");
  state.runnerProcess = ctx.spawn(state.wrapper, ["serve", "--port", String(state.runnerPort), "--host", "127.0.0.1", "--base-dir", state.base], { log: join(state.folder, "runner.log") });
  for (let tries = 0; tries < 240; tries += 1) {
    const recordedPort = existsSync(runtime) ? (() => { try { return JSON.parse(readFileSync(runtime, "utf8")).port; } catch { return undefined; } })() : undefined;
    if (recordedPort === state.runnerPort) {
      const answer = await fetch(`http://127.0.0.1:${state.runnerPort}/.well-known/t3/environment`).catch(() => undefined);
      if (answer?.status === 200) {
        writeFileSync(runtime, JSON.stringify({ ...JSON.parse(readFileSync(runtime, "utf8")), port: state.recorderPort }));
        return runtime;
      }
    }
    if (state.runnerProcess.exitCode !== null) fail("The scratch runner stopped while starting.", join(state.folder, "runner.log"));
    await pause(500);
  }
  fail("The scratch runner did not start in two minutes.", join(state.folder, "runner.log"));
};
const stopRunner = async (state) => {
  const child = state.runnerProcess;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const ended = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM"); await ended;
};

export const steps = [
  {
    setup: "A scratch Enclavis runner from the local runner source, with its own home in the run folder and a recorder in front of it. Connect restarts with only the scratch runner setting.",
    run: async (ctx, state) => {
      if (!existsSync(join(source, "apps/server/src/bin.ts"))) fail(`No runner source at ${source}. Name a clone with UAL_RUNNER_SOURCE.`);
      state.folder = join(ctx.dir, "rb"); state.base = join(state.folder, "base");
      mkdirSync(state.base, { recursive: true, mode: 0o700 });
      state.wrapper = join(state.folder, "enclavis");
      writeFileSync(state.wrapper, `#!/bin/sh\ncd "${join(source, "apps/server")}" && exec "${process.execPath}" src/bin.ts "$@"\n`, { mode: 0o755 });
      state.env = ctx.env;
      state.recorderPort = await port();
      state.record = recorder(state);
      await new Promise((resolve) => state.record.server.listen(state.recorderPort, "127.0.0.1", resolve));
      ctx.onStop(async () => { await stopRunner(state); state.record.server.closeAllConnections(); await new Promise((resolve) => state.record.server.close(resolve)); });
      const runtime = await startRunner(ctx, state);
      ctx.env[setting] = JSON.stringify({ command: state.wrapper, baseDir: state.base });
      await ctx.stopConnect();
      const started = await ctx.start();
      const bundled = await build({ stdin: { contents: pageScript, resolveDir: join(repo, "apps/phone"), loader: "js" }, bundle: true, format: "esm", write: false, target: "es2022" });
      state.script = bundled.outputFiles[0].text;
      return [started, ctx.save("scratch-setting.txt", `${setting}=${ctx.env[setting]}\nrunner port ${state.runnerPort}, recorder port ${state.recorderPort}\nrunner record: ${readFileSync(runtime, "utf8")}\n`)];
    },
  },
  phoneSteps[1],
  {
    user: "Opens the pairing link in the web app, then types the six digits it shows on the Mac: enclavis-connect devices phone confirm <code>.",
    see: "The web app shows six digits, Connect says it is paired, and the web app links to the Mac over the relay.",
    run: async (ctx, state) => {
      const browser = state.browser = await openBrowser(ctx);
      browser.root.on("Fetch.requestPaused", ({ requestId, request }) => {
        const script = new URL(request.url).pathname.endsWith(".js");
        const body = script ? state.script : "<!doctype html><title>Runner bridge check</title><script type=module src=/runner-check.js></script>";
        browser.root.send("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: script ? "text/javascript" : "text/html" }, { name: "content-security-policy", value: csp }], body: Buffer.from(body).toString("base64") }).catch(() => {});
      });
      await browser.root.send("Fetch.enable", { patterns: [{ urlPattern: `${page}*`, requestStage: "Request" }] });
      await browser.go(`${page}${new URL(state.link).hash}`);
      let code;
      for (let tries = 0; tries < 100 && !code; tries += 1) { await pause(300); code = await browser.evaluate("window.code"); }
      if (!/^\d{6}$/.test(code ?? "")) fail("The web app did not show six digits.");
      const confirmed = await ctx.check("phone-confirm", `enclavis-connect devices phone confirm ${code} --confirm`, "The phone is paired");
      state.deviceId = confirmed.out.match(/device-[0-9a-f-]+/)?.[0];
      if (await browser.evaluate("window.paired") !== "paired" || await browser.evaluate("window.connect()") !== "linked") fail("The web app did not pair and link.", confirmed.path);
      if (connectSessions(state).length !== 0) fail("Connect made a runner session before any device asked for the runner.", confirmed.path);
      return confirmed.path;
    },
  },
  {
    user: "The web app opens /ws on the runner over the link and asks server.probe.",
    see: "The WebSocket opens and the runner answers with its server time. The runner session Connect made holds exactly the nine scopes.",
    run: async (ctx, state) => {
      const { result, path } = await probe(ctx, state, "rpc", "/ws?orchestrationProtocol=2");
      if (!succeeded(result)) fail("The runner did not answer server.probe over the link.", path);
      const listed = connectSessions(state);
      const list = ctx.save("rpc-sessions.json", JSON.stringify(listed.map(({ sessionId, scopes: held, subject, client }) => ({ sessionId, scopes: held, subject, client })), null, 2));
      const exact = (held) => held.length === scopes.length && scopes.every((scope) => held.includes(scope));
      if (listed.length !== 1 || !exact(listed[0].scopes)) fail("The runner does not hold exactly one Connect session with the nine scopes.", list);
      // The scope check can fail: a session with eight of the nine scopes does not pass it.
      if (exact(scopes.slice(1))) fail("The scope check passes a session that lacks a scope.", list);
      state.sessionId = listed[0].sessionId;
      return [path, list, recorded(ctx, state, "rpc")];
    },
  },
  {
    user: "The web app opens /ws again and tries to slip in its own pass, cookie and a real ticket from another runner session, plus a note the runner may see.",
    see: "The runner answers. Its /ws request has one ticket, Connect's own, no pass and no cookie, and the note. The same pass and cookie sent straight to the recorder do show, so the recorder would see them.",
    run: async (ctx, state) => {
      // A real ticket from a session the journey makes itself, so the runner would take it if it got through.
      const own = JSON.parse(runner(state, ["auth", "session", "issue", "--json", "--label", "Journey", "--subject", "journey", "--ttl", "1h", "--scope", "orchestration:read"]));
      state.journeyPass = own.token;
      state.injected = (await (await fetch(`http://127.0.0.1:${state.runnerPort}/api/auth/websocket-ticket`, { method: "POST", headers: { authorization: `Bearer ${own.token}` } })).json()).ticket;
      if (typeof state.injected !== "string") fail("The journey could not get a ticket of its own.");
      const from = state.record.seen.length;
      const { result, path } = await probe(ctx, state, "inject", `/ws?orchestrationProtocol=2&note=visible&wsTicket=${encodeURIComponent(state.injected)}`, { inject: true });
      if (!succeeded(result)) fail("The runner did not answer over the link.", path);
      const upgrade = state.record.seen.slice(from).find((each) => each.kind === "ws");
      // The control: the journey's own request with a pass and a cookie, straight to the recorder.
      await fetch(`http://127.0.0.1:${state.recorderPort}/.well-known/t3/environment`, { headers: { authorization: "Bearer control-pass", cookie: "session=control" } });
      const control = state.record.seen.at(-1);
      const evidence = recorded(ctx, state, "inject", from);
      if (!control.authorization || !control.cookie) fail("The recorder does not see a pass or a cookie.", evidence);
      if (upgrade === undefined || upgrade.tickets !== 1 || upgrade.injectedTicket || upgrade.authorization || upgrade.cookie) fail("The runner saw something the web app slipped in.", evidence, path);
      if (upgrade.note !== "visible") fail("The runner did not see the note, so the query was not passed on.", evidence, path);
      runner(state, ["auth", "session", "revoke", own.sessionId]);
      return [path, evidence];
    },
  },
  {
    user: "The web app asks for the runner's description with a pass and a cookie of its own, then asks for /secret, /ws as plain HTTP, a POST to the description, and opens WebSockets to /secret and /ws/../secret.",
    see: "The description comes back with no pass or cookie on the way to the runner. Every other ask gets 403 and the runner sees nothing from it.",
    run: async (ctx, state) => {
      const from = state.record.seen.length;
      const described = await state.browser.evaluate(`raw("GET", "/.well-known/t3/environment", { authorization: "Bearer link-side-pass", cookie: "session=link-side" })`);
      const said = JSON.parse(described.body || "{}");
      const describedPath = ctx.save("describe.json", JSON.stringify(described, null, 2));
      if (described.status !== 200 || typeof said.environmentId !== "string") fail("The description did not come back.", describedPath);
      if (state.record.seen.slice(from).some((each) => each.authorization || each.cookie)) fail("The web app's pass or cookie reached the runner.", recorded(ctx, state, "describe", from));
      const before = state.record.seen.length;
      const asks = [["GET", "/secret"], ["GET", "/ws"], ["POST", "/.well-known/t3/environment"]];
      const answers = [];
      for (const [method, asked] of asks) answers.push({ method, asked, ...await state.browser.evaluate(`raw(${JSON.stringify(method)}, ${JSON.stringify(asked)})`) });
      const sockets = [];
      for (const asked of ["/secret", "/ws/../secret", "/ws/"]) sockets.push((await probe(ctx, state, `refused-${sockets.length + 1}`, asked)).result);
      await pause(1_000);
      const evidence = ctx.save("refused.json", JSON.stringify({ answers, sockets, runnerSawAfter: state.record.seen.slice(before) }, null, 2));
      if (answers.some((each) => each.status !== 403)) fail("An ask outside the runner's two paths was not refused with 403.", evidence);
      if (sockets.some((each) => !refusedWith(each, 403, "connect_window_required"))) fail("A WebSocket outside /ws was not refused with 403.", evidence);
      if (state.record.seen.length !== before) fail("The runner saw a request Connect should have refused.", evidence);
      return [describedPath, evidence];
    },
  },
  {
    user: "Revokes Connect's runner session from the runner's own command line, then the web app opens /ws.",
    see: "The runner refuses the old pass once, Connect makes a new session and the WebSocket opens and answers.",
    run: async (ctx, state) => {
      runner(state, ["auth", "session", "revoke", state.sessionId]);
      if (connectSessions(state).length !== 0) fail("The session was not revoked out of band.");
      const from = state.record.seen.length;
      const { result, path } = await probe(ctx, state, "recover", "/ws?orchestrationProtocol=2");
      const tickets = state.record.seen.slice(from).filter((each) => each.path === "/api/auth/websocket-ticket");
      const evidence = recorded(ctx, state, "recover", from);
      if (!succeeded(result)) fail("The WebSocket did not open after the session was revoked.", path, evidence);
      if (tickets.length !== 2 || tickets[0].status !== 401 || tickets[1].status !== 200 || tickets[0].pass === tickets[1].pass) fail("Connect did not take a 401 and make a new session.", evidence);
      const listed = connectSessions(state);
      if (listed.length !== 1 || listed[0].sessionId === state.sessionId) fail("The runner does not hold one new Connect session.", evidence);
      state.sessionId = listed[0].sessionId;
      return [path, evidence];
    },
  },
  {
    user: "With a runner WebSocket open, pauses Connect, asks for /ws while paused, then turns Connect back on and asks again.",
    see: "The open WebSocket ends at once, the runner no longer lists the session and refuses its old pass. While paused Connect makes no session. Once on again, /ws answers.",
    run: async (ctx, state) => {
      const kept = await probe(ctx, state, "pause-kept", "/ws?orchestrationProtocol=2", { keep: true });
      if (!succeeded(kept.result)) fail("The WebSocket to keep open did not open.", kept.path);
      const pass = state.record.passes.at(-1);
      if (await ticketStatus(state, pass) !== 200) fail("The pass the recorder kept does not work, so the 401 below would prove nothing.");
      const paused = await ctx.check("pause", `enclavis-connect control product.pause commit '{"paused":true}' --confirm`, "\"paused\": true");
      const closed = await state.browser.evaluate("keptClosed(10000)");
      for (let tries = 0; tries < 30 && connectSessions(state).length > 0; tries += 1) await pause(500);
      const left = connectSessions(state).length;
      const oldPass = await ticketStatus(state, pass);
      const whilePaused = await state.browser.evaluate(`window.connect().then(() => probe("/ws?orchestrationProtocol=2"), (error) => ({ linkError: error.message }))`);
      const leftAfter = connectSessions(state).length;
      const on = await ctx.check("unpause", `enclavis-connect control product.pause commit '{"paused":false}' --confirm`, "\"paused\": false");
      let again;
      for (let tries = 0; tries < 10 && !again?.opened; tries += 1) { await state.browser.evaluate("window.connect().catch(() => undefined)"); again = (await probe(ctx, state, "unpaused", "/ws?orchestrationProtocol=2")).result; if (!again.opened) await pause(1_000); }
      const evidence = ctx.save("pause.json", JSON.stringify({ closed, sessionsLeft: left, oldPassTicket: oldPass, whilePaused, sessionsWhilePaused: leftAfter, again }, null, 2));
      if (closed === "still open") fail("The open runner WebSocket did not end on pause.", evidence);
      if (left !== 0 || oldPass !== 401) fail("Pause did not revoke the runner session.", evidence);
      if (whilePaused.opened || leftAfter !== 0) fail("Connect reached the runner or made a session while paused.", evidence);
      if (!succeeded(again ?? {})) fail("/ws did not answer once Connect was on again.", evidence);
      return [paused.path, on.path, evidence];
    },
  },
  {
    user: "Stops the runner, then the web app opens /ws and asks for the description.",
    see: "Connect answers that Enclavis is not running, mints no session, sends nothing to the recorder, and keeps running. Once the runner starts again, /ws answers.",
    run: async (ctx, state) => {
      const before = connectSessions(state).map((each) => each.sessionId);
      await stopRunner(state);
      const from = state.record.seen.length;
      const { result, path } = await probe(ctx, state, "absent", "/ws?orchestrationProtocol=2");
      const described = await state.browser.evaluate(`raw("GET", "/.well-known/t3/environment")`);
      const status = await ctx.check("absent-status", "enclavis-connect status", [], { code: "any" });
      const after = connectSessions(state).map((each) => each.sessionId);
      const evidence = ctx.save("absent.json", JSON.stringify({ described, sessionsBefore: before, sessionsAfter: after, recorderSaw: state.record.seen.slice(from) }, null, 2));
      if (!refusedWith(result, 502, "runner_unavailable") || described.status !== 502) fail("Connect did not say the runner is not running.", path, evidence);
      if (after.join() !== before.join() || state.record.seen.length !== from) fail("Connect made a session or reached for the runner while it was stopped.", evidence);
      if (status.code !== 0) fail("Connect did not keep running.", status.path);
      await startRunner(ctx, state);
      const back = await probe(ctx, state, "runner-back", "/ws?orchestrationProtocol=2");
      if (!succeeded(back.result)) fail("/ws did not answer once the runner started again.", back.path);
      return [path, evidence, status.path, back.path];
    },
  },
  {
    user: "Asks for the description with the phone remote on, then turns the phone remote off: enclavis-connect devices phone off --confirm. The link comes back, and the web app asks for the description and opens /ws. Then turns the remote on again.",
    see: "With the remote on the description answers 200. With it off both get 409 phone_remote_off, as the phone door answers, not 502 runner_unavailable, and the runner sees nothing. On again, the description answers 200 and /ws answers.",
    run: async (ctx, state) => {
      const described = () => state.browser.evaluate(`Promise.race([raw("GET", "/.well-known/t3/environment"), new Promise((late) => setTimeout(() => late({ status: -2, body: "no answer in 3 seconds" }), 3000))])`);
      const before = await described();
      const from = state.record.seen.length;
      const off = await ctx.check("remote-off", "enclavis-connect devices phone off --confirm");
      let whileOff;
      for (let tries = 0; tries < 40 && whileOff?.status !== 409; tries += 1) { await pause(250); whileOff = await described(); }
      const socket = await probe(ctx, state, "remote-off-ws", "/ws?orchestrationProtocol=2");
      const sawWhileOff = state.record.seen.slice(from);
      const on = await ctx.check("remote-on", "enclavis-connect devices phone on --confirm");
      let after;
      for (let tries = 0; tries < 40 && after?.status !== 200; tries += 1) { await pause(250); after = await described(); }
      const back = await probe(ctx, state, "remote-on-ws", "/ws?orchestrationProtocol=2");
      const evidence = ctx.save("remote-off.json", JSON.stringify({ before: { status: before.status }, whileOff, socketWhileOff: socket.result, recorderSawWhileOff: sawWhileOff, after: { status: after?.status } }, null, 2));
      if (before.status !== 200) fail("With the remote on the description did not answer 200, so the 409 below would prove nothing.", evidence);
      let body;
      try { body = JSON.parse(whileOff?.body ?? ""); } catch { body = undefined; }
      if (whileOff?.status !== 409 || body?.error?.code !== "phone_remote_off" || body.message !== "The phone remote is off on this Mac.") fail("With the remote off the description did not get 409 phone_remote_off.", evidence, off.path);
      if (!refusedWith(socket.result, 409, "phone_remote_off")) fail("With the remote off /ws did not get 409 phone_remote_off.", socket.path, evidence);
      if (sawWhileOff.length !== 0) fail("Connect reached for the runner while the remote was off.", evidence);
      if (after?.status !== 200 || !succeeded(back.result)) fail("With the remote on again the description or /ws did not answer.", evidence, back.path, on.path);
      return [off.path, socket.path, on.path, back.path, evidence];
    },
  },
  {
    user: "With a runner WebSocket open on the web app, pairs a second device by its code, then changes that device's key: enclavis-connect rotate-key device <device> --confirm.",
    see: "Pairing the device leaves the WebSocket open. The key change ends it at once, the runner no longer lists the session and its old pass gets 401. The web app, which nobody touched, still links, and its next /ws answers on a new session.",
    run: async (ctx, state) => {
      const kept = await probe(ctx, state, "rotate-kept", "/ws?orchestrationProtocol=2", { keep: true });
      if (!succeeded(kept.result)) fail("The WebSocket to keep open did not open.", kept.path);
      const pass = state.record.passes.at(-1);
      if (await ticketStatus(state, pass) !== 200) fail("The pass the recorder kept does not work, so the 401 below would prove nothing.");
      const before = connectSessions(state).map((each) => each.sessionId);
      const offered = await ctx.check("device-pair", "enclavis-connect devices pair --name 'Rotate check' --confirm", "Type this code on the other device");
      const code = offered.out.match(/other device: ([0-9A-Z ]+)/)?.[1].trim();
      const other = join(ctx.dir, "dv");
      mkdirSync(other, { recursive: true, mode: 0o700 });
      const paired = await ctx.check("device-remote-pair", `enclavis-connect remote pair --relay wss://${relay}/relay --code '${code}' --name 'Rotate check'`, "This device is paired", { env: { ENCLAVIS_CONNECT_DATA_DIR: other } });
      const listed = JSON.parse((await ctx.check("device-list", "enclavis-connect devices list")).out).devices;
      const device = listed.find((each) => each.name === "Rotate check" && each.kind === "device");
      if (device === undefined) fail("The second device is not paired.", paired.path);
      // The control: pairing a device leaves the runner WebSocket and session as they were.
      const openAfterPair = await state.browser.evaluate("keptClosed(1000)");
      const rotated = await ctx.check("rotate", `enclavis-connect rotate-key device ${device.deviceId} --confirm`, "old key and pass stopped working");
      const closed = await state.browser.evaluate("keptClosed(10000)");
      for (let tries = 0; tries < 30 && connectSessions(state).length > 0; tries += 1) await pause(500);
      const left = connectSessions(state).length;
      const oldPass = await ticketStatus(state, pass);
      const after = JSON.parse((await ctx.check("device-list-after", "enclavis-connect devices list")).out).devices;
      const described = await state.browser.evaluate(`raw("GET", "/.well-known/t3/environment")`);
      const again = await probe(ctx, state, "rotate-untouched", "/ws?orchestrationProtocol=2");
      const now = connectSessions(state).map((each) => each.sessionId);
      const keyOf = (devices, id) => devices.find((each) => each.deviceId === id)?.publicKey;
      const evidence = ctx.save("rotate.json", JSON.stringify({ sessionsBefore: before, openAfterPair, closed, sessionsLeft: left, oldPassTicket: oldPass, rotatedKeyChanged: keyOf(listed, device.deviceId) !== keyOf(after, device.deviceId), webAppKeyKept: keyOf(listed, state.deviceId) === keyOf(after, state.deviceId), describedStatus: described.status, again, sessionsNow: now }, null, 2));
      if (before.length !== 1 || openAfterPair !== "still open") fail("Pairing the second device touched the runner WebSocket or session.", evidence);
      if (keyOf(listed, device.deviceId) === keyOf(after, device.deviceId) || keyOf(listed, state.deviceId) !== keyOf(after, state.deviceId)) fail("The key change did not land on the second device alone.", evidence, rotated.path);
      if (closed === "still open" || left !== 0 || oldPass !== 401) fail("The key change did not end the runner WebSocket and session.", evidence);
      if (described.status !== 200 || !succeeded(again.result) || now.length !== 1 || now[0] === before[0]) fail("The untouched web app did not reach the runner on a new session.", evidence, again.path);
      return [offered.path, paired.path, rotated.path, evidence, again.path];
    },
  },
  {
    user: "With a runner WebSocket open, stops Connect as an update or a quit does (SIGTERM). Then, as a control, starts it, opens /ws and kills it with kill -9, and starts it again.",
    see: "The stop is clean and quick, the WebSocket ends and the runner lists no Connect session and refuses its old pass. After kill -9 the session is still listed and its pass works. The first /ws after the next start revokes it and leaves one new session.",
    run: async (ctx, state) => {
      const relink = async (name) => {
        let result;
        for (let tries = 0; tries < 10 && !result?.opened; tries += 1) { await state.browser.evaluate("window.connect().catch(() => undefined)"); result = (await probe(ctx, state, name, "/ws?orchestrationProtocol=2", { keep: true })).result; if (!result.opened) await pause(1_000); }
        return result;
      };
      const kept = await probe(ctx, state, "stop-kept", "/ws?orchestrationProtocol=2", { keep: true });
      if (!succeeded(kept.result)) fail("The WebSocket to keep open did not open.", kept.path);
      const pass = state.record.passes.at(-1);
      if (await ticketStatus(state, pass) !== 200 || connectSessions(state).length !== 1) fail("No working Connect session before the stop, so the stop would prove nothing.");
      const began = Date.now();
      await ctx.stopConnect({ graceful: true });
      const stopMs = Date.now() - began;
      const closed = await state.browser.evaluate("keptClosed(10000)");
      const left = connectSessions(state).map((each) => each.sessionId);
      const oldPass = await ticketStatus(state, pass);
      const log = readFileSync(join(ctx.dir, "daemon.log"), "utf8");
      await ctx.start();
      const crashKept = await relink("crash-kept");
      const crashPass = state.record.passes.at(-1);
      const crashSessions = connectSessions(state).map((each) => each.sessionId);
      await ctx.stopConnect({ crash: true });
      const leftByCrash = connectSessions(state).map((each) => each.sessionId);
      const crashPassTicket = await ticketStatus(state, crashPass);
      await ctx.start();
      const atStart = connectSessions(state).map((each) => each.sessionId);
      const back = await relink("crash-back");
      const afterBack = connectSessions(state).map((each) => each.sessionId);
      const evidence = ctx.save("stop.json", JSON.stringify({ stopMs, closed, sessionsAfterStop: left, oldPassTicket: oldPass, revokeTrouble: /runner_revoke_(failed|late)/.test(log), crashOpened: succeeded(crashKept ?? {}), crashSessions, sessionsAfterCrash: leftByCrash, crashPassTicket, sessionsAtNextStart: atStart, nextOpened: succeeded(back ?? {}), sessionsAfterFirstWs: afterBack }, null, 2));
      if (closed === "still open" || left.length !== 0 || oldPass !== 401) fail("Stopping Connect did not end the runner WebSocket and revoke its session.", evidence);
      if (stopMs > 12_000) fail("Connect took too long to stop.", evidence);
      if (!succeeded(crashKept ?? {}) || crashSessions.length !== 1 || leftByCrash.join() !== crashSessions.join() || crashPassTicket !== 200) fail("The kill -9 control did not leave the session in place, so the stop check above would prove nothing.", evidence);
      if (!succeeded(back ?? {}) || afterBack.length !== 1 || afterBack[0] === crashSessions[0]) fail("The next start did not clear the session the crash left.", evidence);
      return evidence;
    },
  },
  {
    user: "Installs the runner as its install script does with a home of its own (T3CODE_HOME): the enclavis command in ~/.local/bin runs <home>/runtime/versions/<version>/t3. Connect restarts with no runner named and finds one as an installed Connect does.",
    see: "The control first: with no enclavis command to find, /ws and the description get 502 runner_unavailable and the runner sees nothing. With the command in place both answer, from the custom home, though ~/.enclavis does not exist.",
    run: async (ctx, state) => {
      ctx.env[setting] = "discover";
      await ctx.stopConnect();
      await ctx.start();
      const command = join(ctx.home, ".local", "bin", "enclavis");
      if (existsSync(command)) fail("The scratch home already has an enclavis command, so the control would prove nothing.");
      for (let tries = 0; tries < 10 && await state.browser.evaluate("window.connect().then(() => true, () => false)") !== true; tries += 1) await pause(1_000);
      const from = state.record.seen.length;
      const nowhere = await probe(ctx, state, "discover-nowhere", "/ws?orchestrationProtocol=2");
      const nowhereDescribed = await state.browser.evaluate(`raw("GET", "/.well-known/t3/environment")`);
      const sawNothing = state.record.seen.length === from;
      const versions = join(state.base, "runtime", "versions", "0.0.0-scratch");
      mkdirSync(versions, { recursive: true, mode: 0o700 });
      writeFileSync(join(versions, "t3"), readFileSync(state.wrapper, "utf8"), { mode: 0o755 });
      mkdirSync(dirname(command), { recursive: true, mode: 0o700 });
      writeFileSync(command, `#!/bin/sh\nexec '${join(versions, "t3")}' "$@"\n`, { mode: 0o755 });
      const found = await probe(ctx, state, "discover-found", "/ws?orchestrationProtocol=2");
      const described = await state.browser.evaluate(`raw("GET", "/.well-known/t3/environment")`);
      const sessions = connectSessions(state).map((each) => each.sessionId);
      const evidence = ctx.save("discover.json", JSON.stringify({ setting: ctx.env[setting], command: command.slice(ctx.dir.length), home: state.base.slice(ctx.dir.length), defaultHomeExists: existsSync(join(ctx.home, ".enclavis")), nowhere, nowhereDescribedStatus: nowhereDescribed.status, sawNothing, found, describedStatus: described.status, sessions }, null, 2));
      if (!refusedWith(nowhere.result, 502, "runner_unavailable") || nowhereDescribed.status !== 502 || !sawNothing) fail("With no runner to find, Connect did not say Enclavis is not running.", evidence);
      if (!succeeded(found.result) || described.status !== 200 || sessions.length !== 1 || existsSync(join(ctx.home, ".enclavis"))) fail("Connect did not find the runner in its custom home.", evidence);
      state.sessionId = sessions[0];
      return [nowhere.path, found.path, evidence];
    },
  },
  {
    user: "With a runner WebSocket open, removes the web app: enclavis-connect devices remove <device>.",
    see: "The WebSocket ends at once, the runner no longer lists the session, and its old pass gets 401.",
    run: async (ctx, state) => {
      const kept = await probe(ctx, state, "unlink-kept", "/ws?orchestrationProtocol=2", { keep: true });
      if (!succeeded(kept.result)) fail("The WebSocket to keep open did not open.", kept.path);
      const pass = state.record.passes.at(-1);
      if (await ticketStatus(state, pass) !== 200) fail("The pass the recorder kept does not work, so the 401 below would prove nothing.");
      if (connectSessions(state).length !== 1) fail("The runner does not list Connect's session before the removal.");
      const removed = await ctx.check("unlink", `enclavis-connect devices remove ${state.deviceId}`);
      const closed = await state.browser.evaluate("keptClosed(10000)");
      for (let tries = 0; tries < 30 && connectSessions(state).length > 0; tries += 1) await pause(500);
      const evidence = ctx.save("unlink.json", JSON.stringify({ closed, sessionsLeft: connectSessions(state).length, oldPassTicket: await ticketStatus(state, pass) }, null, 2));
      const said = JSON.parse(readFileSync(evidence, "utf8"));
      if (said.closed === "still open" || said.sessionsLeft !== 0 || said.oldPassTicket !== 401) fail("Removing the web app did not end its runner WebSocket and session.", evidence);
      return [removed.path, evidence];
    },
  },
  {
    user: "Pairs the web app again with a fresh key (enclavis-connect devices phone pair --confirm, then the six digits). With a runner WebSocket open, the web app removes itself with forgetDevice.",
    see: "The WebSocket ends at once, the runner no longer lists the session and its old pass gets 401, the link ends as removed, and Connect lists the web app as removed.",
    run: async (ctx, state) => {
      const pair = await ctx.check("again-pair", "enclavis-connect devices phone pair --confirm", `https://${relay}/pair#p=`);
      await state.browser.go(`${page}?again${new URL(pair.out.match(/https:\/\/\S+/)[0]).hash}`);
      let code;
      for (let tries = 0; tries < 100 && !code; tries += 1) { await pause(300); code = await state.browser.evaluate("window.code"); }
      if (!/^\d{6}$/.test(code ?? "")) fail("The web app did not show six digits again.", pair.path);
      const confirmed = await ctx.check("again-confirm", `enclavis-connect devices phone confirm ${code} --confirm`, "The phone is paired");
      const deviceId = confirmed.out.match(/device-[0-9a-f-]+/)?.[0];
      if (await state.browser.evaluate("window.paired") !== "paired" || await state.browser.evaluate("window.connect()") !== "linked") fail("The web app did not pair and link again.", confirmed.path);
      const kept = await probe(ctx, state, "forget-kept", "/ws?orchestrationProtocol=2", { keep: true });
      if (!succeeded(kept.result)) fail("The WebSocket to keep open did not open.", kept.path);
      const pass = state.record.passes.at(-1);
      if (await ticketStatus(state, pass) !== 200 || connectSessions(state).length !== 1) fail("No working Connect session before the removal, so the 401 below would prove nothing.");
      const forgot = await state.browser.evaluate("forget()");
      const closed = await state.browser.evaluate("keptClosed(10000)");
      for (let tries = 0; tries < 30 && connectSessions(state).length > 0; tries += 1) await pause(500);
      const listed = await ctx.check("forget-list", "enclavis-connect devices list");
      const device = JSON.parse(listed.out).devices.find((each) => each.deviceId === deviceId);
      const evidence = ctx.save("forget.json", JSON.stringify({ forgot, linkState: await state.browser.evaluate("linkState()"), closed, sessionsLeft: connectSessions(state).length, oldPassTicket: await ticketStatus(state, pass), removedAt: device?.removedAt ?? null }, null, 2));
      const said = JSON.parse(readFileSync(evidence, "utf8"));
      if (said.forgot !== "forgotten" || said.linkState !== "removed" || said.removedAt === null) fail("The web app did not remove itself.", evidence, listed.path);
      if (said.closed === "still open" || said.sessionsLeft !== 0 || said.oldPassTicket !== 401) fail("The web app's own removal did not end its runner WebSocket and session.", evidence);
      return [confirmed.path, evidence, listed.path];
    },
  },
  {
    user: "Searches the whole run folder, Connect's data, logs and evidence included, for every runner pass Connect used.",
    see: "No file holds any of them. The same search finds a session id the evidence does hold, so it can find what is there.",
    run: async (ctx, state) => {
      const find = (value) => { try { return execFileSync("/usr/bin/grep", ["-r", "-a", "-l", "-F", "-D", "skip", "--", value, ctx.dir], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n").filter(Boolean); } catch (error) { if (error.status === 1) return []; throw new Error(`The search of the run folder stopped with exit ${error.status}.`); } };
      const found = [...state.record.passes, state.journeyPass].map((pass, at) => ({ pass: at + 1, files: find(pass) }));
      const control = find(state.sessionId);
      const evidence = ctx.save("token-search.json", JSON.stringify({ passesSearched: found.length, found, control: { sessionIdFoundIn: control.length } }, null, 2));
      if (control.length === 0) fail("The search did not find a session id the evidence holds.", evidence);
      if (state.record.passes.length < 3) fail("The recorder kept fewer passes than the journey made.", evidence);
      if (found.some((each) => each.files.length > 0)) fail("A runner pass is written in the run folder.", evidence);
      return evidence;
    },
  },
];
