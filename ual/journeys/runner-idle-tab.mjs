// Runner idle tab: a web app tab holds the runner's /ws open through Connect, as the Enclavis web
// does on a cloud computer, with nothing running. enclavis-connect control activity counts the tab
// in open, never calls it busy, and lastActivityAt stays put through an idle wait longer than the
// link's ping. A harness tool call in flight is busy. The runner is a loopback stand in that answers
// its description, mints a WebSocket ticket for Connect's session and keeps the socket open; Connect
// learns of it only from ENCLAVIS_CONNECT_RUNNER.
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { build } from "esbuild";
import { openBrowser } from "../lib/browser.mjs";
import { bash, hook, saved } from "../lib/claude-hook.mjs";
import { csp, pause, phoneSteps, relay } from "../lib/phone.mjs";
import { fail, freePort, repo } from "../lib/scratch.mjs";

export const title = "Runner idle tab";
export const needs = [];

const page = `https://${relay}/runner-idle-tab`;
const idleMs = 25_000;

/** The stand in runner: its description, a ticket for Connect's session alone, and a /ws that takes only such a ticket. */
const stubRunner = (state) => {
  const server = createServer((request, response) => {
    request.resume();
    const json = (status, body) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
    if (request.url === "/.well-known/t3/environment") return json(200, { environmentId: "stub-runner", serverVersion: "0.0.0-stub", capabilities: {} });
    if (request.url === "/api/auth/websocket-ticket" && request.method === "POST" && request.headers.authorization === `Bearer ${state.session}`) {
      const ticket = randomBytes(24).toString("base64url");
      state.tickets.add(ticket);
      return json(200, { ticket });
    }
    json(401, { error: { code: "unauthorized" } });
  });
  const { WebSocketServer } = createRequire(join(repo, "packages/connect/package.json"))("ws");
  const sockets = state.runnerSockets = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url, "http://runner");
    if (url.pathname !== "/ws" || !state.tickets.has(url.searchParams.get("wsTicket"))) { socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n"); return; }
    sockets.handleUpgrade(request, socket, head, (tab) => { state.tabs.push({ opened: true }); const seen = state.tabs.at(-1); tab.send("runner hello"); tab.on("close", () => { seen.closed = true; }); });
  });
  return server;
};

// The web app's page: it pairs with the invite after #, links, and holds /ws open until release.
const pageScript = `
import { createLink, createSealedWebSocket, newKeyPair, pairDevice, readInvite, relayOf } from "@enclavis/sealed-link-web";
const invite = readInvite(location.hash);
const own = newKeyPair();
const relay = relayOf(location.host);
let link;
window.paired = pairDevice(relay, invite, own, "Enclavis web", (code) => { window.code = code; }).then(() => "paired", (error) => "not paired: " + error.message);
window.connect = () => { link = createLink({ relay, route: invite.route, macKey: invite.macKey, own }); return link.connect().then(() => "linked"); };
window.hold = (path) => new Promise((resolve) => {
  const socket = window.held = createSealedWebSocket(link, path);
  const seen = { opened: false, errors: [] };
  const timer = setTimeout(() => resolve({ ...seen, timedOut: true }), 30000);
  socket.addEventListener("message", (event) => { clearTimeout(timer); seen.opened = true; seen.first = String(event.data); resolve(seen); });
  socket.addEventListener("error", (event) => seen.errors.push(event.message ?? "error"));
  socket.addEventListener("close", (event) => { clearTimeout(timer); seen.close = event.code; resolve(seen); });
});
window.release = () => new Promise((resolve) => { window.held.addEventListener("close", (event) => resolve(event.code)); window.held.close(1000); });
`;

const activity = async (ctx, name) => {
  const read = await ctx.check(name, "enclavis-connect control activity");
  return { ...JSON.parse(read.out), path: read.path };
};

export const steps = [
  {
    setup: "A loopback stand in runner with its home in the run folder. Its command lists no sessions and issues one for 24 hours. Connect restarts with only the runner setting.",
    run: async (ctx, state) => {
      state.session = `session-${randomBytes(24).toString("base64url")}`;
      state.tickets = new Set();
      state.tabs = [];
      const server = stubRunner(state);
      const port = await freePort();
      await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
      ctx.onStop(() => { for (const tab of state.runnerSockets.clients) tab.terminate(); server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
      const base = join(ctx.dir, "rit", "base");
      mkdirSync(join(base, "userdata"), { recursive: true, mode: 0o700 });
      writeFileSync(join(base, "userdata", "server-runtime.json"), JSON.stringify({ pid: process.pid, port }));
      const command = join(ctx.dir, "rit", "enclavis");
      writeFileSync(command, `#!/bin/sh\ncase "$1 $2 $3" in\n"auth session list") echo '[]' ;;\n"auth session issue") echo '{"token":"${state.session}","expiresAt":"${new Date(Date.now() + 24 * 3_600_000).toISOString()}"}' ;;\n"auth session revoke") ;;\n*) exit 1 ;;\nesac\n`, { mode: 0o755 });
      ctx.env.ENCLAVIS_CONNECT_RUNNER = JSON.stringify({ command, baseDir: base });
      await ctx.stopConnect();
      const started = await ctx.start();
      const bundled = await build({ stdin: { contents: pageScript, resolveDir: join(repo, "apps/phone"), loader: "js" }, bundle: true, format: "esm", write: false, target: "es2022" });
      state.script = bundled.outputFiles[0].text;
      return [started, ctx.save("scratch-setting.txt", `ENCLAVIS_CONNECT_RUNNER names the stand in runner at 127.0.0.1:${port}\n`)];
    },
  },
  phoneSteps[1],
  {
    user: "Opens the pairing link in the web app, then types the six digits it shows on the Mac: enclavis-connect devices phone confirm <code>.",
    see: "Connect says it is paired, and the web app links to the Mac over the relay.",
    run: async (ctx, state) => {
      const browser = state.browser = await openBrowser(ctx);
      browser.root.on("Fetch.requestPaused", ({ requestId, request }) => {
        const script = new URL(request.url).pathname.endsWith(".js");
        const body = script ? state.script : "<!doctype html><title>Runner idle tab</title><script type=module src=/runner-idle-tab.js></script>";
        browser.root.send("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: script ? "text/javascript" : "text/html" }, { name: "content-security-policy", value: csp }], body: Buffer.from(body).toString("base64") }).catch(() => {});
      });
      await browser.root.send("Fetch.enable", { patterns: [{ urlPattern: `${page}*`, requestStage: "Request" }] });
      await browser.go(`${page}${new URL(state.link).hash}`);
      let code;
      for (let tries = 0; tries < 100 && !code; tries += 1) { await pause(300); code = await browser.evaluate("window.code"); }
      if (!/^\d{6}$/.test(code ?? "")) fail("The web app did not show six digits.");
      const confirmed = await ctx.check("phone-confirm", `enclavis-connect devices phone confirm ${code} --confirm`, "The phone is paired");
      const paired = await browser.evaluate("window.paired");
      const linked = await browser.evaluate("window.connect()");
      if (paired !== "paired" || linked !== "linked") fail("The web app did not pair and link.", confirmed.path, ctx.save("pair.txt", `${paired}, ${linked}\n`));
      return confirmed.path;
    },
  },
  {
    user: `Reads enclavis-connect control activity. The web app opens the runner's /ws and keeps it open with nothing running. Activity is read at once, and again after ${idleMs / 1000} seconds idle.`,
    see: "Before: busy false, open 0. The tab's socket reaches the runner and gets its first message. With the tab open and idle Activity says busy false and open 1 both times, and lastActivityAt is the same as before the tab opened.",
    run: async (ctx, state) => {
      const before = await activity(ctx, "activity-before");
      const held = await state.browser.evaluate(`hold("/ws")`);
      const open = await activity(ctx, "activity-open");
      await pause(idleMs);
      const idle = await activity(ctx, "activity-idle");
      state.idle = idle;
      const evidence = ctx.save("tab-idle.json", JSON.stringify({ before, held, runnerTabs: state.tabs, open, idle }, null, 2));
      if (!held.opened || held.first !== "runner hello" || state.tabs.length !== 1) fail("The tab did not open the runner's /ws through Connect.", evidence);
      for (const said of [open, idle]) if (said.busy !== false) fail(`With only an idle tab open, Activity said busy ${said.busy}.`, evidence, said.path);
      if (before.busy !== false || before.open !== 0) fail(`Before the tab, Activity said busy ${before.busy} and open ${before.open}.`, evidence, before.path);
      for (const said of [open, idle]) {
        if (said.open !== 1) fail(`With one tab open, Activity said open ${said.open}.`, evidence, said.path);
        if (said.lastActivityAt !== before.lastActivityAt) fail("The idle tab moved lastActivityAt.", evidence, said.path);
      }
      return [before.path, open.path, idle.path, evidence];
    },
  },
  {
    user: "With the tab still open, Claude Code starts ls with its own Bash tool: its PreToolUse hook runs, as Connect's carrier sets it. Activity is read while the call runs. Then its PostToolUse hook runs and Activity is read again.",
    see: "While the call runs Activity says busy true and open 1. After it ends: busy false, open 1, and lastActivityAt is newer than before the call.",
    run: async (ctx, state) => {
      const pre = { hook_event_name: "PreToolUse", ...bash("ls"), tool_use_id: "toolu_ual_idle_tab" };
      const post = { ...pre, hook_event_name: "PostToolUse", tool_response: { stdout: "", stderr: "", interrupted: false } };
      const hooks = [saved(ctx, "hook-pre.txt", pre, await hook(ctx, pre))];
      const running = await activity(ctx, "activity-call-running");
      hooks.push(saved(ctx, "hook-post.txt", post, await hook(ctx, post)));
      const ended = state.ended = await activity(ctx, "activity-call-ended");
      const evidence = ctx.save("tool-call.json", JSON.stringify({ idle: state.idle, running, ended }, null, 2));
      if (running.busy !== true || running.open !== 1) fail(`While a tool call ran, Activity said busy ${running.busy} and open ${running.open}.`, evidence, running.path);
      if (ended.busy !== false || ended.open !== 1) fail(`After the tool call, Activity said busy ${ended.busy} and open ${ended.open}.`, evidence, ended.path);
      if (!(Date.parse(ended.lastActivityAt) > (state.idle.lastActivityAt === null ? 0 : Date.parse(state.idle.lastActivityAt)))) fail("The tool call did not move lastActivityAt.", evidence, ended.path);
      return [...hooks, running.path, ended.path, evidence];
    },
  },
  {
    user: "The web app closes the tab's socket. Activity is read again.",
    see: "The runner sees the socket close. Activity says busy false, open 0, and the same lastActivityAt as after the tool call.",
    run: async (ctx, state) => {
      const code = await state.browser.evaluate("release()");
      for (let tries = 0; tries < 40 && !state.tabs[0].closed; tries += 1) await pause(250);
      const after = await activity(ctx, "activity-closed");
      const evidence = ctx.save("tab-closed.json", JSON.stringify({ code, runnerTabs: state.tabs, after }, null, 2));
      if (!state.tabs[0].closed) fail("The runner did not see the tab close.", evidence);
      if (after.busy !== false || after.open !== 0) fail(`After the tab closed, Activity said busy ${after.busy} and open ${after.open}.`, evidence, after.path);
      if (after.lastActivityAt !== state.ended.lastActivityAt) fail("Closing the tab moved lastActivityAt.", evidence, after.path);
      return [after.path, evidence];
    },
  },
];
