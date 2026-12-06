// Live smoke for a headless Connect: start it, status, attach a stand in harness and make one tool
// call, run a relay with a paired member that makes a tool call and a model call, check the owner
// pipe on Windows, stop it cleanly, then look for the stand in keys in plain text. Every listener is
// on loopback and every outbound call off loopback lands on a local proxy that refuses it. With
// SMOKE_LAN=1 it also proves the dashboard on the machine's private address, for throwaway runners only.
// Usage: node scripts/headless-smoke.mjs <empty work folder> <connectd program> [arguments before the mode]
// For example: node scripts/headless-smoke.mjs D:\smoke D:\pkg\connectd.exe
import { createServer, request } from "node:http";
import { get } from "node:https";
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { lanProof } from "./lan-smoke.mjs";

const [work, program, ...prefix] = process.argv.slice(2);
if (work === undefined || program === undefined) { console.error("Usage: node scripts/headless-smoke.mjs <empty work folder> <connectd program> [arguments before the mode]"); process.exit(2); }
const windows = process.platform === "win32";
const failures = [];
const out = (pass, name, detail) => { if (!pass) failures.push(name); console.log(`${pass ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : ` ${JSON.stringify(detail).slice(0, 600)}`}`); };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const parse = (text) => { try { return JSON.parse(text); } catch { return undefined; } };
const find = (value, key) => { if (value === null || typeof value !== "object") return undefined; if (key in value) return value[key]; for (const inner of Object.values(value)) { const found = find(inner, key); if (found !== undefined) return found; } return undefined; };
const body = (req) => new Promise((done) => { const chunks = []; req.on("data", (chunk) => chunks.push(chunk)); req.on("end", () => done(Buffer.concat(chunks).toString("utf8"))); });
const json = (res, status, value, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(value)); };
const keyOf = (req) => (req.headers.authorization ?? "").replace(/^Bearer /, "") || String(req.headers["x-api-key"] ?? "");
const http = (port, method, path, headers, sent) => new Promise((resolve, reject) => { const asked = request({ host: "127.0.0.1", port, method, path, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers } }, (res) => { let text = ""; res.on("data", (chunk) => { text += chunk; }); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text })); }); asked.on("error", reject); asked.end(sent); });
const rpcOf = (text) => { if (text.trim().startsWith("{")) return parse(text) ?? {}; return text.split("\n").filter((line) => line.startsWith("data:")).map((line) => parse(line.slice(5)) ?? {}).find((message) => message.id !== undefined) ?? {}; };

// The loopback stand ins: an MCP tool server, an OpenAI compatible model and a proxy that refuses everything.
const keys = { tool: `tk-${randomBytes(18).toString("hex")}`, model: `mk-${randomBytes(18).toString("hex")}` };
const MARK = { result: "res-plain-a7d3f2", reply: "reply-plain-e2f9d6" };
const toolCalls = [], modelCalls = [], outbound = [];
const mcp = createServer(async (req, res) => {
  if (keyOf(req) !== keys.tool) return json(res, 401, { error: "no key" });
  if (req.method !== "POST") { res.writeHead(405); res.end(); return; }
  const message = parse(await body(req)) ?? {};
  if (message.id === undefined) { res.writeHead(202); res.end(); return; }
  const ok = (result) => json(res, 200, { jsonrpc: "2.0", id: message.id, result }, { "mcp-session-id": "stand-in" });
  if (message.method === "initialize") return ok({ protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "notes", version: "1" } });
  if (message.method === "tools/list") return ok({ tools: [{ name: "read_note", description: "Reads a note.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] }, annotations: { readOnlyHint: true } }] });
  if (message.method === "tools/call") { toolCalls.push(message.params); return ok({ content: [{ type: "text", text: `${MARK.result} for ${message.params?.arguments?.id}` }], isError: false }); }
  return ok({});
});
const model = createServer(async (req, res) => {
  modelCalls.push(`${req.method} ${req.url}`);
  if (keyOf(req) !== keys.model) return json(res, 401, { error: { message: "no key" } });
  if (req.method === "GET" && req.url === "/v1/models") return json(res, 200, { object: "list", data: [{ id: "stub-model", object: "model", owned_by: "stub" }] });
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") return json(res, 404, { error: { message: "not here" } });
  const asked = parse(await body(req)) ?? {};
  modelCalls.push(`model=${asked.model}`);
  const message = { role: "assistant", content: MARK.reply }, usage = { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 };
  if (asked.stream !== true) return json(res, 200, { id: "c", object: "chat.completion", created: 1, model: "stub-model", choices: [{ index: 0, message, finish_reason: "stop" }], usage });
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "stub-model", choices: [{ index: 0, delta: message, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "stub-model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })}\n\n`);
  res.end("data: [DONE]\n\n");
});
const proxy = createServer((req, res) => { outbound.push(`${req.method} ${req.url}`); res.writeHead(403); res.end(); });
proxy.on("connect", (req, socket) => { outbound.push(`CONNECT ${req.url}`); socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"); });
for (const listener of [mcp, model, proxy]) await new Promise((done) => listener.listen(0, "127.0.0.1", done));
const portOf = (listener) => listener.address().port;

mkdirSync(work, { recursive: true });
const server = join(work, "server"), memberData = join(work, "member"), cert = join(work, "relay-cert.pem"), key = join(work, "relay-key.pem");
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
const env = { ...process.env, ENCLAVIS_CONNECT_HEADLESS: "on", ENCLAVIS_CONNECT_DATA_DIR: server, ENCLAVIS_CONNECT_HARNESS_PORT: "47631", ENCLAVIS_CONNECT_API_PORT: "47632",
  ENCLAVIS_CONNECT_DEPLOYMENT: "http://127.0.0.1:9", ENCLAVIS_CONNECT_SIGN_IN_ORIGIN: "http://127.0.0.1:9", NODE_EXTRA_CA_CERTS: cert,
  HTTPS_PROXY: `http://127.0.0.1:${portOf(proxy)}`, HTTP_PROXY: `http://127.0.0.1:${portOf(proxy)}`, NO_PROXY: "127.0.0.1,localhost" };
for (const name of ["ENCLAVIS_CONNECT_SOCKET", "ENCLAVIS_CONNECT_DATABASE"]) delete env[name];
const member = { ENCLAVIS_CONNECT_DATA_DIR: memberData, ENCLAVIS_CONNECT_HARNESS_PORT: "47633", ENCLAVIS_CONNECT_API_PORT: "47634" };
const owner = (args, extra = {}) => new Promise((resolve) => execFile(program, [...prefix, "owner", ...args], { env: { ...env, ...extra }, timeout: 120_000, windowsHide: true }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : typeof error.code === "number" ? error.code : 1, out: stdout, err: stderr })));
const started = (args, extra, sink) => { const child = spawn(program, [...prefix, "owner", ...args], { env: { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }); for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => sink.push(String(chunk))); return child; };
const children = [], daemonLog = [], relayLog = [], runLog = [];
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const runKey = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";

let daemon, daemonPid;
try {
  // Start. On Windows through the per user Run key, the way it starts at sign in; elsewhere in the foreground.
  if (windows) {
    const installed = await owner(["service", "install"]);
    const line = (() => { try { return execFileSync("reg.exe", ["query", runKey, "/v", "Enclavis Connect"], { encoding: "utf8" }); } catch { return ""; } })();
    out(installed.code === 0 && line.includes("owner"), "service install saves the Run key and starts Connect", { code: installed.code, out: installed.out.trim(), err: installed.err.slice(0, 300), runKey: line.trim().split("\n").pop()?.trim() });
  } else { daemon = spawn(program, prefix, { env, stdio: ["ignore", "pipe", "pipe"] }); for (const stream of [daemon.stdout, daemon.stderr]) stream.on("data", (chunk) => daemonLog.push(String(chunk))); }
  let status;
  for (let i = 0; i < 120 && status?.database?.owner !== "connectd"; i++) { status = parse((await owner(["status"])).out); if (status?.database?.owner !== "connectd") await sleep(500); }
  out(status?.database?.owner === "connectd", "the daemon starts headless and status answers", { owner: status?.database?.owner, mode: status?.product?.daemon?.mode });
  const second = await new Promise((resolve) => execFile(program, prefix, { env, timeout: 60_000, windowsHide: true }, (error, stdout, stderr) => resolve({ code: error ? error.code ?? 1 : 0, err: String(stderr) })));
  out(second.code === 0 && second.err.includes("connectd did not start"), "a second daemon on the same data folder refuses to start", second);
  if (windows) {
    const said = (await owner(["service", "status"])).out;
    daemonPid = Number(/process (\d+)/.exec(said)?.[1]);
    const pipe = readFileSync(join(server, "connectd.sock"), "utf8").trim();
    out(/^\\\\\.\\pipe\\enclavis-connect-[0-9a-f]{32}$/.test(pipe) && alive(daemonPid), "the control socket file names a random owner pipe and the daemon runs", { said: said.trim(), pipe });
    const check = await new Promise((resolve) => execFile(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", fileURLToPath(new URL("windows-pipe-check.ps1", import.meta.url)), "-Pipe", pipe, "-Pointer", join(server, "connectd.sock"), "-Data", server], { timeout: 180_000, windowsHide: true, env: { ...process.env, PSModulePath: undefined } }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : error.code, text: `${stdout}${stderr}` })));
    console.log(check.text.trim());
    out(check.code === 0, "the owner pipe and its socket file refuse another Windows user", { code: check.code });
  }

  // A tool source and a model, both loopback stand ins, added from the owner's command line. Each change that gives power takes --confirm.
  const connected = await owner(["team", "connect", JSON.stringify({ protocol: "mcp", source: `http://127.0.0.1:${portOf(mcp)}/mcp`, label: "Notes", key: keys.tool }), "--confirm"]);
  out(connected.code === 0, "a tool source on a loopback stand in is added", { code: connected.code, err: connected.err.slice(0, 300) });
  const added = await owner(["team", "add_model", JSON.stringify({ provider: "vllm", endpoint: `http://127.0.0.1:${portOf(model)}/v1`, label: "Stub", key: keys.model }), "--confirm"]);
  out(added.code === 0, "a model on a loopback stand in is added", { code: added.code, err: added.err.slice(0, 300) });

  // A stand in harness: Other MCP app, attached from the owner's command line, then one tool call with its pass.
  const plan = parse((await owner(["control", "agents.attach", "prepare", JSON.stringify({ kind: "attach", agentId: "external-mcp-client" })])).out);
  const attached = parse((await owner(["control", "agents.attach", "commit", JSON.stringify({ planId: find(plan, "planId"), planDigest: find(plan, "planDigest"), decision: "approve" }), "--confirm"])).out);
  const endpoint = find(attached, "endpoint"), pass = find(attached, "credential");
  out(typeof endpoint === "string" && typeof pass === "string", "a stand in harness is attached from the owner's command line", { status: find(attached, "status"), endpoint, reason: find(attached, "reason") });
  if (typeof endpoint === "string" && typeof pass === "string") {
    const at = new URL(endpoint);
    let session;
    const rpc = async (method, params) => { const answer = await http(Number(at.port), "POST", at.pathname, { authorization: `Bearer ${pass}`, "mcp-protocol-version": "2025-06-18", ...(session === undefined ? {} : { "mcp-session-id": session }) }, JSON.stringify({ jsonrpc: "2.0", ...(params === undefined && method.startsWith("notifications/") ? {} : { id: Math.floor(Math.random() * 1e6) }), method, params })); if (typeof answer.headers["mcp-session-id"] === "string") session = answer.headers["mcp-session-id"]; return { ...answer, json: rpcOf(answer.text) }; };
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stand-in-harness", version: "1" } });
    await rpc("notifications/initialized");
    const listed = await rpc("tools/list", {});
    const found = JSON.stringify((await rpc("tools/call", { name: "search", arguments: { text: "note" } })).json);
    const readName = /([A-Za-z0-9_]+\.read_note)/.exec(found)?.[1];
    // A harness works in code mode: one execute program calls the tool.
    const read = await rpc("tools/call", { name: "execute", arguments: { code: `return await catalogue.invoke({ path: ${JSON.stringify(readName)}, input: { id: "harness-1" } });` } });
    const readText = JSON.stringify(read.json.result ?? read.json);
    out(read.status === 200 && readText.includes(`${MARK.result} for harness-1`) && toolCalls.some((call) => call.arguments?.id === "harness-1"), "tool call: the stand in harness reaches the loopback MCP stand in through Connect", { init: init.status, list: listed.status, readName, text: readText.slice(0, 600) });
  }

  // A relay on loopback and a paired member: one tool call and one model call from the member.
  const relay = started(["relay", "--host", "127.0.0.1", "--port", "47635", "--cert", cert, "--key", key], {}, relayLog); children.push(relay);
  let health;
  for (let i = 0; i < 60 && health === undefined; i++) { try { health = await new Promise((resolve, reject) => { const asked = get({ host: "127.0.0.1", port: 47635, path: "/", ca: readFileSync(cert) }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); }); asked.on("error", reject); }); } catch { await sleep(250); } }
  out(health !== undefined, "the relay answers TLS on loopback", { health });
  const relayAt = "wss://127.0.0.1:47635";
  const set = await owner(["devices", "relay", relayAt]);
  let listening = false;
  for (let i = 0; i < 60 && !listening; i++) { listening = parse((await owner(["devices", "list"])).out)?.listening === true; if (!listening) await sleep(250); }
  out(set.code === 0 && listening, "the server listens on the loopback relay", { code: set.code, err: set.err.slice(0, 200) });
  const invite = await owner(["team", "invite", JSON.stringify({ role: "member", name: "Adaeze" }), "--confirm"]);
  const code = parse(invite.out)?.code;
  const paired = await owner(["remote", "pair", "--relay", relayAt, "--code", String(code ?? ""), "--name", "Adaeze"], member);
  out(code !== undefined && paired.code === 0, "a member pairs from an invite code", { invite: invite.code, pair: paired.code, err: `${invite.err}${paired.err}`.slice(0, 300) });
  const device = started(["remote", "run", "--port", "0"], member, runLog); children.push(device);
  let port;
  for (let i = 0; i < 240 && port === undefined; i++) { const match = /Tools: http:\/\/127\.0\.0\.1:(\d+)\/mcp/.exec(runLog.join("")); if (match) port = Number(match[1]); else await sleep(250); }
  const token = (await owner(["remote", "token"], member)).out.trim();
  const auth = { authorization: `Bearer ${token}`, "mcp-protocol-version": "2025-06-18" };
  let session, init;
  const rpc = async (method, params) => { const answer = await http(port, "POST", "/mcp", { ...auth, ...(session === undefined ? {} : { "mcp-session-id": session }) }, JSON.stringify({ jsonrpc: "2.0", id: Math.floor(Math.random() * 1e6), method, params })); if (typeof answer.headers["mcp-session-id"] === "string") session = answer.headers["mcp-session-id"]; return { ...answer, json: rpcOf(answer.text) }; };
  for (let i = 0; i < 20 && port !== undefined && init?.status !== 200; i++) { init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "member", version: "1" } }); if (init.status !== 200) await sleep(500); }
  if (port !== undefined) await http(port, "POST", "/mcp", { ...auth, ...(session === undefined ? {} : { "mcp-session-id": session }) }, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
  const found = port === undefined ? "" : JSON.stringify((await rpc("tools/call", { name: "search", arguments: { text: "note" } })).json);
  const readName = /([A-Za-z0-9_]+\.read_note)/.exec(found)?.[1];
  const read = port === undefined ? { status: 0, json: {} } : await rpc("tools/call", { name: "invoke", arguments: { path: readName, input: { id: "member-1" } } });
  const readText = JSON.stringify(read.json.result ?? read.json);
  out(read.status === 200 && readText.includes(`${MARK.result} for member-1`) && toolCalls.some((call) => call.arguments?.id === "member-1"), "tool call: a member's call goes through the relay to the loopback MCP stand in", { port, init: init?.status, readName, text: readText.slice(0, 200) });
  const models = port === undefined ? { text: "{}" } : await http(port, "GET", "/v1/models", { authorization: `Bearer ${token}` });
  const modelId = (rpcOf(models.text).data ?? []).map((entry) => entry.id).find((id) => id.includes("stub-model"));
  const chat = port === undefined ? { status: 0, text: "" } : await http(port, "POST", "/v1/chat/completions", { authorization: `Bearer ${token}` }, JSON.stringify({ model: modelId, messages: [{ role: "user", content: "say the word" }] }));
  out(chat.status === 200 && chat.text.includes(MARK.reply) && modelCalls.some((call) => call.startsWith("model=")), "model call: a member's chat completion goes through the relay to the loopback model stand in", { modelId, status: chat.status, text: chat.text.slice(0, 200) });

  // The dashboard listens on the machine's private addresses, so it runs only where SMOKE_LAN=1 says the machine is a throwaway runner.
  if (process.env.SMOKE_LAN === "1") {
    try { out(true, "the dashboard on the local network", await lanProof(async (args) => { const ran = await owner(args); return { status: ran.code, stdout: ran.out, stderr: ran.err }; })); }
    catch (error) { out(false, "the dashboard on the local network", error.message); }
  }
} finally {
  for (const child of children.reverse()) { child.kill(); await new Promise((done) => child.exitCode !== null ? done() : child.once("exit", done)); }
  // Stop. On Windows over the owner pipe, then the Run key goes; elsewhere with SIGTERM.
  if (windows) {
    const removed = await owner(["service", "uninstall"]);
    let gone = false;
    for (let i = 0; i < 120 && !gone; i++) { gone = Number.isFinite(daemonPid) && !alive(daemonPid); if (!gone) await sleep(250); }
    const keyLeft = (() => { try { execFileSync("reg.exe", ["query", runKey, "/v", "Enclavis Connect"], { stdio: "ignore" }); return true; } catch { return false; } })();
    out(removed.code === 0 && gone && !keyLeft && !existsSync(join(server, "connectd.sock")), "service uninstall stops Connect cleanly over the owner pipe and removes the Run key", { code: removed.code, out: removed.out.trim(), err: removed.err.slice(0, 300), gone, keyLeft, socketFileLeft: existsSync(join(server, "connectd.sock")) });
  } else if (daemon !== undefined) {
    const exited = new Promise((done) => daemon.exitCode !== null ? done({ code: daemon.exitCode }) : daemon.once("exit", (code, signal) => done({ code, signal })));
    daemon.kill("SIGTERM");
    const ended = await Promise.race([exited, sleep(30_000).then(() => "timeout")]);
    out(ended !== "timeout" && (ended.code === 0 || ended.signal === "SIGTERM"), "the daemon stops on SIGTERM", ended);
    if (ended === "timeout") daemon.kill("SIGKILL");
  }
  for (const listener of [mcp, model, proxy]) { listener.closeAllConnections(); listener.close(); }
  // No stand in key may be left in plain text in either data folder, the daemon's logs among them.
  const files = [server, memberData].filter(existsSync).flatMap((folder) => readdirSync(folder, { recursive: true }).map((name) => join(folder, String(name)))).filter((path) => statSync(path).isFile());
  const hits = files.filter((path) => { const bytes = readFileSync(path); return bytes.includes(keys.tool) || bytes.includes(keys.model); });
  const logHits = [daemonLog, relayLog, runLog].filter((sink) => sink.join("").includes(keys.tool) || sink.join("").includes(keys.model)).length;
  out(hits.length === 0 && logHits === 0, `no stand in key in plain text across ${files.length} data and log files`, { hits, logHits });
  console.log("OUTBOUND refused at the loopback proxy:", JSON.stringify(outbound));
  console.log("RELAY LOG", relayLog.join("").split("\n").slice(-3).join(" | ").slice(0, 300));
  console.log("MEMBER LOG", runLog.join("").split("\n").slice(-4).join(" | ").slice(0, 400));
  for (const name of ["connectd.log", "connectd.error.log"]) if (existsSync(join(server, name))) console.log(`${name} tail:\n${readFileSync(join(server, name), "utf8").split("\n").slice(-15).join("\n")}`);
  console.log(failures.length === 0 ? "SMOKE PASSED" : `SMOKE FAILED: ${failures.join("; ")}`);
  process.exit(failures.length === 0 ? 0 : 1);
}
