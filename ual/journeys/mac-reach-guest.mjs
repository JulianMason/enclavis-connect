// Mac reach from a cloud guest: a member's cloud computer, a Debian bookworm container here, runs the
// Linux x64 build of Connect with a second data folder paired as a device of the member's Mac over the
// real relay. It runs remote run in the foreground on 127.0.0.1 and calls the Mac's /mcp with its
// bearer, the way Codex in the guest does. The Mac's Connect serves Browser (OpenCode Browse, set up
// the way Connect ships it) into a stand in for the member's Chrome: Chrome for Testing with the
// Browse extension. A device at reach reads cannot drive the browser; at full it opens a page and
// reads its title with no ask; with ask_changes turned back on for the device the call waits for the
// owner's yes, until reach full again; with the Mac's Connect stopped the call fails fast with mac_unreachable.
// Needs Docker, Google Chrome in /Applications (Browser setup checks for it), Chrome for Testing
// (UAL_CHROMIUM, else Playwright's copy) and UAL_LINUX_TARBALL: the Linux x64 tarball of this commit.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pause, relay } from "../lib/phone.mjs";
import { fail } from "../lib/scratch.mjs";

export const title = "Mac reach from a cloud guest";
export const needs = [];

export const GUEST = "Cloud computer";
export const PORT = 8751;
export const DATA = "/workspace/.enclavis-connect-mac";
const PAGE = "https://example.com";
// debian:bookworm-slim for linux/amd64, by digest, so the run never retags the local image.
export const DEBIAN = "debian@sha256:89752e4ca018819124905ecbc6990f385c0e2aab3b7cf7ccb104d7ad3fc5ab5b";
// The public key in Browse's own manifest (anomalyco/browse public/manifest.json). With it Chrome gives the
// unpacked extension the ID Browse's relay trusts, so it stands in for the store copy a member installs.
const BROWSE_KEY = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAjWdgsBDUPCHO2u5bq3/Us1sLm+kiehLZBL0HIu3stwivGW+bgCDsD8KAEMFJcY04u3iudffTeEGdEe8pQfL7BSNRvyslszmvJrsoP7bVUKXrnRTw3CUsRjnwbqMoMElwegiCFUXPnqQ9ZeA2NGEhmWMyDXqqZxOo0z2q66GTgz9McbXOBK2QXYBPjUWxud814wSrE1lIQ2G58nQVeZenI3/PXZ4f1SACn6SdkiCR44NZwz89I1ISxftongLDED/1dlnivqJBzAtN1s2i+jWplLtOmLJJkh1LQ2jP3gWvYY1zT2RHJIw874SSrrhFt4Hguvo/L0Ge7ixvGp5tDAP2wwIDAQAB";
const UNPACKED_ID = "afeafocngkodbmaipcngoamamfmekgfo";
const EXTENSION = "https://anoma.ly/release/browse/extension/stable/chromium";
export const docker = ["/opt/homebrew/bin/docker", "/usr/local/bin/docker"].find(existsSync);
// Docker reads its own context from the person's ~/.docker, so only docker gets the real home.
export const dockerEnv = { HOME: homedir(), PATH: `${docker ? dirname(docker) : "/usr/local/bin"}:/usr/local/bin:/usr/bin:/bin` };
// Chrome 137 and later ignore --load-extension. Chrome for Testing still loads one.
const chromium = () => {
  if (process.env.UAL_CHROMIUM) return process.env.UAL_CHROMIUM;
  const root = join(homedir(), "Library/Caches/ms-playwright");
  const app = "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
  return existsSync(root) ? readdirSync(root).filter((name) => name.startsWith("chromium-")).sort().reverse().map((name) => join(root, name, app)).find(existsSync) : undefined;
};
const browseEnv = (ctx) => ({ PATH: "/usr/bin:/bin", HOME: ctx.home, OPENCODE_BROWSER_HOME: join(ctx.data, "browser/home"), OPENCODE_BROWSER_FILE_ROOTS: join(ctx.data, "browser/files"), OPENCODE_BROWSER_TOOLS: "plain", OPENCODE_BROWSER_AUTO_UPDATE: "off" });
const browse = (ctx) => join(ctx.data, "browser/browse");

/** Runs a program to its end, with a time limit, and returns what it said. */
export const run = (command, args, env, timeoutMs = 180_000) => new Promise((resolve) => {
  const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = ""; let err = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { err += chunk; });
  const timer = setTimeout(() => { err += `\n[stopped after ${timeoutMs / 1000} seconds]`; child.kill("SIGKILL"); }, timeoutMs);
  child.on("error", (error) => { err += error.message; });
  child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? -1, out, err }); });
});

// One MCP request from the guest, the way Codex makes it: initialize, then the call, on 127.0.0.1 with the bearer.
// node:http, since the packaged connectd runs scripts with no WebAssembly, which fetch needs.
export const guestClient = `
import { request as post } from "node:http";
const asked = JSON.parse(process.argv[2]);
let session;
const send = (method, params, id) => new Promise((resolve) => {
  const started = Date.now();
  const headers = { authorization: "Bearer " + process.env.ENCLAVIS_MAC_TOKEN, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", ...(session ? { "mcp-session-id": session } : {}) };
  const req = post({ host: "127.0.0.1", port: ${PORT}, path: "/mcp", method: "POST", headers }, (res) => {
    let text = "";
    res.setEncoding("utf8");
    res.on("data", (chunk) => { text += chunk; });
    res.on("end", () => {
      session = res.headers["mcp-session-id"] ?? session;
      const data = (res.headers["content-type"] ?? "").includes("event-stream") ? text.split("\\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).at(-1) : text;
      let body; try { body = JSON.parse(data ?? ""); } catch { body = text; }
      resolve({ status: res.statusCode, ms: Date.now() - started, body });
    });
  });
  req.on("error", (error) => resolve({ status: 0, ms: Date.now() - started, body: String(error) }));
  req.end(JSON.stringify({ jsonrpc: "2.0", ...(id === undefined ? {} : { id }), method, params }));
});
const began = Date.now();
const init = await send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "guest", version: "1" } }, 1);
if (init.status !== 200) { console.log(JSON.stringify({ step: "initialize", ...init, totalMs: Date.now() - began })); process.exit(0); }
await send("notifications/initialized", {});
const answer = await send(asked.method, asked.params ?? {}, 2);
console.log(JSON.stringify({ step: asked.method, ...answer, totalMs: Date.now() - began }));
`;

/** One MCP request typed in the guest. Saves what it said and returns the parsed answer. */
export const guest = async (ctx, state, name, request) => {
  const script = `ENCLAVIS_MAC_TOKEN=$(cat ${DATA}/mac-token) exec ${state.install}/connectd node-package /guest/mac-mcp.mjs "$1"`;
  const done = await run(docker, ["exec", state.container, "sh", "-c", script, "sh", JSON.stringify(request)], dockerEnv);
  const path = ctx.save(`guest-${name}.txt`, `guest$ ${script.replace('"$1"', `'${JSON.stringify(request)}'`)}\nexit ${done.code}\n--- stdout\n${done.out}\n--- stderr\n${done.err}`);
  let said;
  try { said = JSON.parse(done.out.trim().split("\n").at(-1)); } catch { fail(`The guest's ${name} call printed no answer.`, path); }
  return { said, path, text: JSON.stringify(said.body) };
};
/** The pages open in the member's browser. */
export const tabs = async (state) => (await (await fetch(`http://127.0.0.1:${state.devtools}/json/list`)).json()).filter((each) => each.type === "page").map((each) => each.url);

/**
 * Browser's navigate from the guest to a page of its own, while the Mac's status is watched. With an
 * ask expected the owner allows it once; with none, any approval that shows is denied and the step fails.
 */
export const navigate = async (ctx, state, step, asks) => {
  const url = `${PAGE}/?step=${step}`;
  const asking = guest(ctx, state, `navigate-${step}`, { method: "tools/call", params: { name: "invoke", arguments: { path: state.navigate, input: { url } } } });
  let ended = false; let held; const evidence = [];
  asking.finally(() => { ended = true; });
  for (let tries = 0; tries < 60 && !ended && !held; tries += 1) {
    const status = await ctx.type("enclavis-connect status");
    held = (JSON.parse(status.out || "{}").pendingApprovals ?? []).find((each) => JSON.stringify(each).includes("navigate"));
    if (held) evidence.push(ctx.save(`navigate-${step}-waiting.txt`, `$ enclavis-connect status\n${status.out}`));
    else await pause(1_000);
  }
  if (held) {
    const decision = asks ? "approve" : "deny";
    evidence.push((await ctx.check(`${step}-${decision}`, `enclavis-connect control invocations.resume resume '${JSON.stringify({ invocationId: held.invocationId, continuationId: held.continuationId, decision })}' --confirm`)).path);
  }
  const answered = await asking;
  const open = await tabs(state);
  evidence.unshift(answered.path, ctx.save(`member-tabs-after-${step}.json`, JSON.stringify(open, null, 2)));
  if (asks && !held) fail("The call ran without waiting for the owner.", ...evidence);
  if (!asks && held) fail("The call waited for the owner at reach full.", ...evidence);
  if (!answered.text.includes("Example Domain")) fail("The answer does not carry the page title.", ...evidence);
  if (!open.some((each) => each.startsWith(url))) fail("The member's browser does not have the page open.", ...evidence);
  return evidence;
};

export const steps = [
  {
    setup: "Sets up Browser on the Mac the way Connect ships it: enclavis-connect control browser.setup commit '{\"browser\":\"Google Chrome\"}' --confirm.",
    run: async (ctx) => {
      if (!docker) fail("Docker is not installed.");
      if (!process.env.UAL_LINUX_TARBALL || !existsSync(process.env.UAL_LINUX_TARBALL)) fail("Set UAL_LINUX_TARBALL to the Linux x64 tarball of this commit.");
      if (!chromium()) fail("No Chrome for Testing. Set UAL_CHROMIUM to one.");
      // Ends last: Connect first, then the Browse relay the pairing started, so nothing outlives the run.
      ctx.onStop(async () => {
        await ctx.stopConnect();
        const token = (() => { try { return readFileSync(join(ctx.data, "browser/home/relay-token"), "utf8").trim(); } catch { return undefined; } })();
        const seen = existsSync(browse(ctx)) ? await run(browse(ctx), ["status", "--json"], browseEnv(ctx), 15_000) : undefined;
        const running = (() => { try { return JSON.parse(seen?.out ?? "").relay; } catch { return undefined; } })();
        if (!running?.pid || !token) return;
        await fetch(`${running.endpoint}/shutdown`, { method: "POST", headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
        for (let tries = 0; tries < 100; tries += 1) { try { process.kill(running.pid, 0); } catch { return; } await pause(100); }
      });
      const set = await ctx.check("browser-setup", "enclavis-connect control browser.setup commit '{\"browser\":\"Google Chrome\"}' --confirm", /"setUp":\s*true/);
      if (!existsSync(browse(ctx))) fail("Connect did not fetch the pinned Browse program.", set.path);
      return set.path;
    },
  },
  {
    setup: "Opens the member's browser: Chrome for Testing with the OpenCode Browse extension, paired to Browse with browse pair, as Connect's Set up does.",
    run: async (ctx, state) => {
      const zip = join(ctx.dir, "extension.zip"); const unpacked = join(ctx.dir, "extension");
      writeFileSync(zip, Buffer.from(await (await fetch(EXTENSION)).arrayBuffer()));
      const unzipped = await run("/usr/bin/unzip", ["-q", "-o", zip, "-d", unpacked], { PATH: "/usr/bin:/bin" });
      if (unzipped.code !== 0) fail("The Browse extension did not unzip.", ctx.save("unzip.txt", unzipped.err));
      const manifest = JSON.parse(readFileSync(join(unpacked, "manifest.json"), "utf8"));
      writeFileSync(join(unpacked, "manifest.json"), JSON.stringify({ ...manifest, key: BROWSE_KEY }));
      const profile = join(ctx.dir, "member-chrome");
      mkdirSync(profile, { mode: 0o700 });
      ctx.spawn(chromium(), ["--headless=new", `--user-data-dir=${profile}`, `--load-extension=${unpacked}`, `--disable-extensions-except=${unpacked}`,
        "--disable-features=DisableLoadExtensionCommandLineSwitch", "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check",
        "--use-mock-keychain", "--password-store=basic", "about:blank"], { log: join(ctx.dir, "member-chrome.log") });
      for (let tries = 0; tries < 80 && !existsSync(join(profile, "DevToolsActivePort")); tries += 1) await pause(250);
      if (!existsSync(join(profile, "DevToolsActivePort"))) fail("The member's browser did not start.", join(ctx.dir, "member-chrome.log"));
      const [port, path] = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n");
      state.devtools = Number(port);
      const pairing = spawn(browse(ctx), ["pair", "--wait-seconds", "120"], { env: browseEnv(ctx), stdio: ["ignore", "pipe", "pipe"] });
      ctx.onStop(() => { if (pairing.exitCode === null) pairing.kill(); });
      let said = "";
      pairing.stdout.on("data", (chunk) => { said += chunk; });
      pairing.stderr.on("data", (chunk) => { said += chunk; });
      for (let tries = 0; tries < 60 && !/Pairing code: \w{4}-\w{4}/.test(said); tries += 1) await pause(250);
      const code = /Pairing code: (\w{4})-(\w{4})/.exec(said);
      if (!code) fail("browse pair gave no code.", ctx.save("browse-pair.txt", said));
      const status = JSON.parse((await run(browse(ctx), ["status", "--json"], browseEnv(ctx))).out);
      const relayPort = /:(\d+)$/.exec(status.relay?.endpoint ?? "")?.[1];
      const link = `chrome-extension://${UNPACKED_ID}/welcome.html#code=${code[1]}${code[2]}${relayPort === "19988" ? "" : `&port=${relayPort}`}`;
      // The pairing link opens in the browser that has the extension, as browse pair and Connect open it.
      const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
      await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
      socket.send(JSON.stringify({ id: 1, method: "Target.createTarget", params: { url: link } }));
      for (let tries = 0; tries < 120 && !said.includes("Paired"); tries += 1) await pause(500);
      socket.close();
      const paired = ctx.save("browse-pair.txt", `$ browse pair --wait-seconds 120\n${said}`);
      if (!said.includes("Paired")) fail("The member's browser did not pair with Browse.", paired);
      for (let tries = 0; tries < 30; tries += 1) {
        const now = await run(browse(ctx), ["status", "--json"], browseEnv(ctx));
        if (JSON.parse(now.out).pairingState === "connected") return [paired, ctx.save("browse-status.json", now.out)];
        await pause(500);
      }
      fail("Browse does not see the member's browser as connected.", paired);
    },
  },
  {
    user: `On the Mac: enclavis-connect devices relay wss://${relay}/relay, then enclavis-connect devices pair --name '${GUEST}' --confirm.`,
    see: "Connect listens on the relay and gives a pairing code.",
    run: async (ctx, state) => {
      const relayed = await ctx.check("relay", `enclavis-connect devices relay wss://${relay}/relay`);
      for (let tries = 0; tries < 60 && JSON.parse((await ctx.type("enclavis-connect devices list")).out || "{}").listening !== true; tries += 1) await pause(500);
      const offered = await ctx.check("pair", `enclavis-connect devices pair --name '${GUEST}' --confirm`, "Type this code on the other device");
      state.code = offered.out.match(/other device: ([0-9A-Z ]+)/)?.[1].trim();
      if (!state.code) fail("Connect showed no code.", offered.path);
      return [relayed.path, offered.path];
    },
  },
  {
    user: `In the guest (Debian bookworm, x86_64): unpacks Connect for Linux, then with ENCLAVIS_CONNECT_DATA_DIR=${DATA} types remote pair with the code, keeps remote token in a file at mode 600, and runs remote run --port ${PORT} in the foreground.`,
    see: `remote pair says the device is paired. remote run says Tools: http://127.0.0.1:${PORT}/mcp and Linked to your Mac. The guest listens on 127.0.0.1:${PORT} only, and the token file is mode 600.`,
    run: async (ctx, state) => {
      const tarball = process.env.UAL_LINUX_TARBALL;
      state.install = `/opt/${basename(tarball).replace(/\.tar\.gz$/, "")}`;
      state.container = `mac-reach-${process.pid}`;
      const folder = join(ctx.dir, "guest");
      mkdirSync(folder, { mode: 0o700 });
      writeFileSync(join(folder, "mac-mcp.mjs"), guestClient);
      // The guest's own lines, as its platform runs them. remote run stays in the foreground: the platform
      // keeps the process while it holds its listening socket.
      const guestLines = [
        "set -e", `tar -xzf /tarball/${basename(tarball)} -C /opt`, `export PATH=${state.install}/bin:$PATH ENCLAVIS_CONNECT_DATA_DIR=${DATA}`,
        `mkdir -p -m 700 ${DATA}`, `enclavis-connect remote pair --relay wss://${relay}/relay --code "$CODE" --name "${GUEST}"`,
        `(umask 077; enclavis-connect remote token > ${DATA}/mac-token)`, `exec enclavis-connect remote run --port ${PORT}`,
      ].join("\n");
      const log = join(ctx.dir, "guest.log");
      writeFileSync(log, `guest$ ${guestLines.replaceAll("\n", "\nguest$ ")}\n`);
      const out = openSync(log, "a");
      const child = spawn(docker, ["run", "--rm", "--init", "--platform", "linux/amd64", "--name", state.container, "-e", `CODE=${state.code}`,
        "-v", `${dirname(tarball)}:/tarball:ro`, "-v", `${folder}:/guest:ro`, DEBIAN, "sh", "-c", guestLines], { env: dockerEnv, stdio: ["ignore", out, out] });
      ctx.onStop(async () => {
        await run(docker, ["rm", "-f", state.container], dockerEnv, 60_000);
        if (child.exitCode === null && child.signalCode === null) await Promise.race([new Promise((resolve) => child.once("exit", resolve)), pause(20_000)]);
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      });
      for (let tries = 0; tries < 360 && !readFileSync(log, "utf8").includes("Linked to your Mac.") && child.exitCode === null; tries += 1) await pause(500);
      const said = readFileSync(log, "utf8");
      if (!said.includes("This device is paired")) fail("remote pair did not pair the guest.", log);
      if (!said.includes(`Tools: http://127.0.0.1:${PORT}/mcp`) || !said.includes("Linked to your Mac.")) fail("remote run did not link to the Mac.", log);
      // LISTEN rows (state 0A) on the guest's port, from the kernel's own tables: 0100007F is 127.0.0.1.
      const tables = await run(docker, ["exec", state.container, "sh", "-c", "cat /proc/net/tcp /proc/net/tcp6; stat -c '%a %n' " + `${DATA}/mac-token`], dockerEnv);
      const hex = PORT.toString(16).toUpperCase().padStart(4, "0");
      const listening = tables.out.split("\n").map((line) => line.trim().split(/\s+/)).filter((cols) => cols[3] === "0A" && cols[1]?.endsWith(`:${hex}`)).map((cols) => cols[1]);
      const sockets = ctx.save("guest-listen.txt", `guest$ cat /proc/net/tcp /proc/net/tcp6; stat -c '%a %n' ${DATA}/mac-token\n${tables.out}\nLISTEN on ${PORT}: ${JSON.stringify(listening)}\n`);
      if (listening.length !== 1 || listening[0] !== `0100007F:${hex}`) fail(`The guest does not listen on 127.0.0.1:${PORT} alone.`, sockets);
      if (!tables.out.includes(`600 ${DATA}/mac-token`)) fail("The token file is not mode 600.", sockets);
      return [log, sockets];
    },
  },
  {
    user: `From the guest: tools/list, then the search tool for Browser's navigate, on http://127.0.0.1:${PORT}/mcp with the bearer.`,
    see: "Connect's tools answer, and search finds Browser's navigate tool.",
    run: async (ctx, state) => {
      const listed = await guest(ctx, state, "tools-list", { method: "tools/list" });
      const names = (listed.said.body?.result?.tools ?? []).map((tool) => tool.name);
      ctx.save("guest-tool-names.txt", `${names.join("\n")}\n`);
      if (listed.said.status !== 200 || !names.includes("invoke")) fail("tools/list did not list Connect's tools.", listed.path);
      const found = await guest(ctx, state, "search-navigate", { method: "tools/call", params: { name: "search", arguments: { text: "navigate" } } });
      state.navigate = /([A-Za-z0-9_-]+\.navigate)\b/.exec(found.text)?.[1];
      if (!state.navigate) fail("search did not find Browser's navigate tool.", found.path);
      const devices = await ctx.check("devices-list", "enclavis-connect devices list", GUEST);
      state.deviceId = JSON.parse(devices.out).devices.find((each) => each.name === GUEST)?.deviceId;
      return [listed.path, found.path, devices.path];
    },
  },
  {
    user: `From the guest, at the reach a new device has (reads): invoke {path: <navigate>, input: {url: "${PAGE}"}}.`,
    see: "Connect refuses: the device reaches read tools only. The member's browser opens nothing.",
    run: async (ctx, state) => {
      const asked = await guest(ctx, state, "navigate-at-reads", { method: "tools/call", params: { name: "invoke", arguments: { path: state.navigate, input: { url: PAGE } } } });
      const open = await tabs(state);
      const seen = ctx.save("member-tabs-after-reads.json", JSON.stringify(open, null, 2));
      if (!/read tools only|DEVICE_READS_ONLY/.test(asked.text)) fail("Connect did not refuse the browser at reach reads.", asked.path);
      if (open.some((url) => url.startsWith(PAGE))) fail("The member's browser opened the page anyway.", seen);
      return [asked.path, seen];
    },
  },
  {
    user: `On the Mac: enclavis-connect devices reach <the guest's device> full --confirm.`,
    see: "Connect says the device now reaches what any harness on its Toolkit may, without asking you.",
    run: async (ctx, state) => (await ctx.check("reach-full", `enclavis-connect devices reach ${state.deviceId} full --confirm`, "without asking you")).path,
  },
  {
    user: `From the guest: invoke {path: <navigate>, input: {url: "${PAGE}/?step=full"}}. The owner presses nothing.`,
    see: "No approval waits on the Mac. The answer carries the page title Example Domain, and the member's browser has the page open.",
    run: async (ctx, state) => navigate(ctx, state, "full", false),
  },
  {
    user: `On the Mac: enclavis-connect control trust.change commit '{"scope":"harness:<the guest's device>","key":"ask_changes","value":true}' --confirm.`,
    see: "Connect turns asks before a change back on for this device only.",
    run: async (ctx, state) => (await ctx.check("asks-back-on", `enclavis-connect control trust.change commit '${JSON.stringify({ scope: `harness:${state.deviceId}`, key: "ask_changes", value: true })}' --confirm`, [])).path,
  },
  {
    user: `From the guest: invoke {path: <navigate>, input: {url: "${PAGE}/?step=asks"}}. The owner allows it once with control invocations.resume --confirm.`,
    see: "The call waits for the owner's yes, then the answer carries Example Domain and the member's browser has the page open.",
    run: async (ctx, state) => navigate(ctx, state, "asks", true),
  },
  {
    user: `On the Mac: enclavis-connect devices reach <the guest's device> full --confirm, again.`,
    see: "Connect says the device reaches what any harness on its Toolkit may, without asking.",
    run: async (ctx, state) => (await ctx.check("reach-full-again", `enclavis-connect devices reach ${state.deviceId} full --confirm`, "without asking you")).path,
  },
  {
    user: `From the guest: invoke {path: <navigate>, input: {url: "${PAGE}/?step=again"}}. The owner presses nothing.`,
    see: "No approval waits on the Mac, and the page opens.",
    run: async (ctx, state) => navigate(ctx, state, "again", false),
  },
  {
    user: "On the Mac: enclavis-connect log --tool navigate --limit 10.",
    see: `Activity names ${GUEST} and each navigate call: the two at full say allowed by your setting, and only the one after asks came back on says approved by you.`,
    run: async (ctx) => {
      const log = await ctx.check("activity", "enclavis-connect log --tool navigate --limit 10", [GUEST, /navigate/i]);
      const done = log.out.split("\n").filter((line) => line.includes(GUEST) && /navigate/i.test(line) && line.includes("|  done"));
      const [again, asks, full] = done;
      if (done.length < 3) fail("Activity does not show the three navigate calls.", log.path);
      if (!full.includes("allowed by your setting") || full.includes("approved by you")) fail("The first call at full does not say your setting allowed it.", log.path);
      if (!asks.includes("approved by you")) fail("The call after asks came back on does not say you approved it.", log.path);
      if (!again.includes("allowed by your setting") || again.includes("approved by you")) fail("The call at full again does not say your setting allowed it.", log.path);
      return log.path;
    },
  },
  {
    user: "Stops Connect on the Mac, then the guest calls again at once, and again until it fails.",
    see: "The guest's call answers 503 mac_unreachable in well under a second, a few seconds at most after the Mac's Connect stopped.",
    run: async (ctx, state) => {
      await ctx.stopConnect({ graceful: true });
      const stopped = Date.now(); const tries = [];
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const asked = await guest(ctx, state, `mac-off-${attempt}`, { method: "tools/list" });
        tries.push({ afterStopMs: Date.now() - stopped, status: asked.said.status, callMs: asked.said.ms, body: asked.said.body });
        if (asked.said.status === 503) break;
        await pause(500);
      }
      const timings = ctx.save("mac-off-timings.json", JSON.stringify(tries, null, 2));
      const last = tries.at(-1);
      if (last?.status !== 503 || last.body?.error?.code !== "mac_unreachable") fail("The guest's call did not fail with mac_unreachable.", timings);
      if (last.callMs > 2_000 || last.afterStopMs > 20_000) fail("The guest's call did not fail fast.", timings);
      return timings;
    },
  },
];
