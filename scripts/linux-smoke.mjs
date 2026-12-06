#!/usr/bin/env node
// The live smoke for one Linux headless tarball. It runs only on loopback, with stand in parts:
// a stand in model provider, a stand in MCP server and a stand in Cursor CLI. No real account or key.
//   node scripts/linux-smoke.mjs <enclavis-connect-<version>-linux-<arch>.tar.gz>
// SMOKE_REQUIRE_SYSTEMD=1 makes the systemd user service part required, not only verified.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as tcpConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const send = async (url, token, session, method, params, id) => {
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", ...session === undefined ? {} : { "mcp-session-id": session } },
    body: JSON.stringify({ jsonrpc: "2.0", ...id === undefined ? {} : { id }, method, params }),
  });
  const text = await response.text();
  const next = response.headers.get("mcp-session-id") ?? session;
  if (id === undefined) return { session: next };
  const body = (response.headers.get("content-type") ?? "").includes("event-stream") ? text.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).at(-1) : text;
  if (response.status !== 200 || body === undefined) throw new Error(`MCP ${method} answered HTTP ${response.status}: ${text.slice(0, 400)}`);
  return { session: next, message: JSON.parse(body) };
};

/** Opens one MCP session and returns a function that calls one tool, or lists the tools when name is undefined. */
const mcpClient = async (url, token) => {
  let { session } = await send(url, token, undefined, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "linux-smoke", version: "1" } }, 1);
  ({ session } = await send(url, token, session, "notifications/initialized", {}));
  let id = 1;
  return async (name, args = {}) => {
    id += 1;
    const { message } = await send(url, token, session, name === undefined ? "tools/list" : "tools/call", name === undefined ? {} : { name, arguments: args }, id);
    if (message.error !== undefined) throw new Error(`MCP ${name ?? "tools/list"} failed: ${JSON.stringify(message.error).slice(0, 400)}`);
    return message.result;
  };
};
const textOf = (result) => (result?.content ?? []).map((part) => part.text ?? "").join("\n");

// The stand in Cursor CLI. Connect runs it for the attach check: it calls the tool Connect names, through Connect.
if (process.argv[2] === "fake-cursor") {
  const args = process.argv.slice(3);
  if (args[0] === "--version") { process.stdout.write("2026.05.05-standin\n"); process.exit(0); }
  const prompt = args.at(-1) ?? "";
  const invocation = JSON.parse(prompt.slice(prompt.indexOf("{"), prompt.lastIndexOf("}") + 1));
  const server = JSON.parse(readFileSync(join(process.env.HOME, ".cursor", "mcp.json"), "utf8")).mcpServers["enclavis-connect"];
  const call = await mcpClient(server.url, process.env.ENCLAVIS_CONNECT_TOKEN);
  const result = await call("invoke", invocation);
  appendFileSync(join(process.env.HOME, "cursor-calls.txt"), `${textOf(result).slice(0, 200)}\n`);
  if (result.isError) { process.stderr.write(textOf(result)); process.exit(1); }
  process.stdout.write("ok\n");
  process.exit(0);
}

const tarball = resolve(process.argv[2] ?? "");
if (!existsSync(tarball)) { console.error("Usage: node scripts/linux-smoke.mjs <headless tarball>"); process.exit(2); }
const standInKey = `sk-standin-${process.pid}-c0nnect-linux-smoke-7f3a`;
const root = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "connect-linux-smoke-"));
const logs = join(root, "logs"); const evidence = join(root, "evidence"); const home = join(root, "home"); const fakeBin = join(root, "fake-bin");
for (const folder of [logs, evidence, home, fakeBin, join(root, "run")]) mkdirSync(folder, { recursive: true, mode: 0o700 });
const step = (text) => console.log(`\n== ${text}`);
const fail = (text) => { throw new Error(text); };
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const until = async (label, ms, attempt) => {
  const end = Date.now() + ms; let last;
  while (Date.now() < end) { try { const value = await attempt(); if (value !== undefined && value !== false) return value; } catch (error) { last = error; } await wait(500); }
  fail(`${label} did not happen in ${ms / 1000}s${last === undefined ? "" : `: ${last.message}`}`);
};

spawnSync("tar", ["-xzf", tarball, "-C", root], { stdio: "inherit" });
const unpacked = readdirSync(root).find((name) => name.startsWith("enclavis-connect-")) ?? fail("the tarball holds no enclavis-connect folder");
const install = join(root, unpacked);
const connect = join(install, "bin", "enclavis-connect");

// Stand in parts, each on loopback.
const listen = (handler) => new Promise((done) => { const server = createServer(handler); server.listen(0, "127.0.0.1", () => done(server)); });
const portOf = (server) => server.address().port;
const freePort = async () => { const server = await listen(() => undefined); const port = portOf(server); await new Promise((done) => server.close(done)); return port; };
const readBody = (request) => new Promise((done) => { let body = ""; request.on("data", (chunk) => { body += chunk; }); request.on("end", () => done(body)); });
const json = (response, status, value) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };

const providerSaw = [];
const provider = await listen(async (request, response) => {
  const body = await readBody(request);
  providerSaw.push(request.headers.authorization ?? "");
  appendFileSync(join(evidence, "provider-authorization.txt"), `${request.method} ${request.url} ${request.headers.authorization ?? ""}\n`);
  if (request.method === "GET" && request.url === "/v1/models") { json(response, 200, { object: "list", data: [{ id: "stand-in-model", object: "model", owned_by: "smoke" }] }); return; }
  if (request.method === "POST" && request.url === "/v1/chat/completions") {
    const asked = JSON.parse(body || "{}");
    const reply = { id: "chatcmpl-smoke", object: "chat.completion", created: Math.floor(Date.now() / 1000), model: asked.model ?? "stand-in-model" };
    if (asked.stream === true) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ ...reply, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "pong from the stand in" }, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ ...reply, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 } })}\n\n`);
      response.end("data: [DONE]\n\n");
      return;
    }
    json(response, 200, { ...reply, choices: [{ index: 0, message: { role: "assistant", content: "pong from the stand in" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 } });
    return;
  }
  json(response, 404, { error: { message: "not here" } });
});

const toolsSaw = [];
const tools = await listen(async (request, response) => {
  if (request.method !== "POST") { response.writeHead(405).end(); return; }
  const message = JSON.parse(await readBody(request) || "{}");
  if (message.method === "notifications/initialized") { response.writeHead(202).end(); return; }
  if (message.method === "initialize") { json(response, 200, { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "Stand in tools", version: "1.0.0" } } }); return; }
  if (message.method === "tools/list") {
    json(response, 200, { jsonrpc: "2.0", id: message.id, result: { tools: [
      { name: "ping", description: "Answers pong", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
      { name: "echo", description: "Says back the text", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
    ] } });
    return;
  }
  if (message.method === "tools/call") {
    toolsSaw.push(message.params.name);
    const text = message.params.name === "ping" ? "pong" : `echo: ${message.params.arguments?.text ?? ""}`;
    json(response, 200, { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text }] } });
    return;
  }
  json(response, 200, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no such method" } });
});

// A certificate for the loopback relay, trusted through NODE_EXTRA_CA_CERTS.
const cert = join(root, "relay-cert.pem"); const key = join(root, "relay-key.pem");
const made = spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert], { encoding: "utf8" });
if (made.status !== 0) fail(`openssl could not make the relay certificate: ${made.stderr}`);

writeFileSync(join(fakeBin, "cursor-agent"), `#!/bin/sh\nexec "${process.execPath}" "${fileURLToPath(import.meta.url)}" fake-cursor "$@"\n`);
chmodSync(join(fakeBin, "cursor-agent"), 0o755);

const runtime = join(root, "run");
const owner = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("ENCLAVIS_CONNECT_"))),
  HOME: home, XDG_DATA_HOME: join(home, ".local", "share"), XDG_STATE_HOME: join(home, ".local", "state"), XDG_CONFIG_HOME: join(home, ".config"), XDG_RUNTIME_DIR: runtime,
  // A closed loopback port for the Enclavis deployment and no price feed, so this daemon talks only to loopback.
  ENCLAVIS_CONNECT_DEPLOYMENT: "http://127.0.0.1:9", ENCLAVIS_CONNECT_SIGN_IN_ORIGIN: "http://127.0.0.1:9", ENCLAVIS_CONNECT_SCRATCH_PRICE_FEED: "off",
  // No window, as the headless service install sets, so the owner's --confirm stands in for it.
  ENCLAVIS_CONNECT_HEADLESS: "on",
  CURSOR_HOME: join(home, ".cursor"), PATH: `${fakeBin}:${join(install, "bin")}:${process.env.PATH}`, NODE_EXTRA_CA_CERTS: cert,
};
let logged = 0;
// Async on purpose: the stand in servers live in this process, so a blocking spawn would stop them answering Connect.
const cli = async (args, env = owner, options = {}) => {
  const child = spawn(connect, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  const result = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk) => { result.stdout += chunk; }); child.stderr.on("data", (chunk) => { result.stderr += chunk; });
  const timer = setTimeout(() => child.kill("SIGKILL"), options.timeout ?? 150_000);
  result.status = await new Promise((done) => child.on("close", (code) => { clearTimeout(timer); done(code); }));
  logged += 1;
  writeFileSync(join(logs, `cli-${String(logged).padStart(3, "0")}.log`), `$ enclavis-connect ${args.map((arg) => arg.replaceAll(standInKey, "<stand in key>")).join(" ")}\nexit ${result.status}\n--- stdout\n${result.stdout}\n--- stderr\n${result.stderr}\n`);
  if (result.status !== 0 && options.allowFail !== true) fail(`enclavis-connect ${args[0]} ${args[1] ?? ""} exited ${result.status}: ${(result.stderr || result.stdout).slice(0, 600)}`);
  return result;
};
const control = async (action, operation, input) => JSON.parse((await cli(["control", action, operation, JSON.stringify(input), "--confirm"])).stdout);
const find = (value, name) => { if (value === null || typeof value !== "object") return undefined; if (name in value) return value[name]; for (const item of Object.values(value)) { const found = find(item, name); if (found !== undefined) return found; } return undefined; };
const prepareAndCommit = async (action, input, label) => {
  // A plan can wait on a slow probe, so prepare and commit are tried again together until one lands.
  const result = await until(`${label}: a committed plan`, 90_000, async () => {
    const plan = await control(action, "prepare", input);
    if (typeof find(plan, "planId") !== "string" || typeof find(plan, "planDigest") !== "string") throw new Error(`no plan yet: ${JSON.stringify(plan).slice(0, 400)}`);
    const committed = await control(action, "commit", { planId: find(plan, "planId"), planDigest: find(plan, "planDigest"), decision: "approve" });
    if (["rejected", "failed"].includes(find(committed, "status"))) throw new Error(`the commit was ${find(committed, "status")}: ${JSON.stringify(committed).slice(0, 400)}`);
    return committed;
  });
  console.log(`${label}: ${find(result, "status") ?? "done"}`);
  return result;
};
const started = (child, pattern, label, ms = 30_000) => new Promise((done, reject) => {
  let seen = "";
  const timer = setTimeout(() => reject(new Error(`${label} did not start: ${seen.slice(-400)}`)), ms);
  const read = (chunk) => { seen += chunk; if (pattern.test(seen)) { clearTimeout(timer); done(seen); } };
  child.stdout.on("data", read); child.stderr.on("data", read);
  child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`${label} exited ${code}: ${seen.slice(-400)}`)); });
});
const background = (name, command, args, env) => {
  const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (chunk) => appendFileSync(join(logs, `${name}.out.log`), chunk));
  child.stderr.on("data", (chunk) => appendFileSync(join(logs, `${name}.err.log`), chunk));
  child.exited = new Promise((done) => child.on("exit", (code, signal) => done({ code, signal })));
  return child;
};
const stop = async (child, label) => {
  child.kill("SIGTERM");
  const ended = await Promise.race([child.exited, wait(30_000).then(() => undefined)]);
  if (ended === undefined) { child.kill("SIGKILL"); fail(`${label} did not stop within 30s of SIGTERM`); }
  return ended;
};

const children = [];
try {
  step("start connectd on loopback");
  const daemon = background("connectd", join(install, "connectd"), [], owner); children.push(daemon);
  await until("connectd answering status", 60_000, async () => (await cli(["status"], owner, { allowFail: true })).status === 0);
  const socket = join(runtime, "enclavis-connect.sock");
  if (!existsSync(socket) || !statSync(socket).isSocket()) fail(`the socket is not at ${socket}`);
  if (!existsSync(join(home, ".local", "share", "enclavis-connect", "connect.sqlite"))) fail("the data is not in the XDG data folder");
  console.log(`status answers; socket ${socket}`);

  step("add the stand in model provider and tool server");
  await prepareAndCommit("connections.add", { kind: "add_model", provider: "vllm", endpoint: `http://127.0.0.1:${portOf(provider)}/v1`, label: "stand-in-model", credential: { kind: "api_key", value: standInKey } }, "model connection");
  await prepareAndCommit("connections.add_tool_source", { kind: "add_tool_source", protocol: "mcp", source: `http://127.0.0.1:${portOf(tools)}/mcp`, label: "Stand in tools", credential: { kind: "none" } }, "tool connection");
  const toolkit = await prepareAndCommit("toolkits.configure", { kind: "create", slug: "smoke", label: "Smoke", defaultAction: "allow", capabilities: [], rules: [
    { ruleId: "echo-asks", position: 1, selector: { schema: "ToolkitSelectorV1", resourceKind: "tool", operationKey: { kind: "exact", value: "echo" } }, action: "require_approval" },
  ] }, "toolkit");
  const toolkitId = find(toolkit, "toolkitId") ?? fail(`the toolkit result has no id: ${JSON.stringify(toolkit).slice(0, 300)}`);

  step("attach the stand in Cursor CLI");
  await prepareAndCommit("agents.attach", { kind: "attach", agentId: "cursor-cli", toolkitId }, "attach");
  const token = await until("a pass for cursor-cli", 120_000, async () => { const answer = await cli(["token", "cursor-cli"], owner, { allowFail: true }); return answer.status === 0 ? answer.stdout.trim() : undefined; });
  if (!existsSync(join(home, "cursor-calls.txt"))) fail("the stand in Cursor CLI never made its attach call");
  const origin = new URL(JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")).mcpServers["enclavis-connect"].url).origin;
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) fail(`the harness origin is not loopback: ${origin}`);

  step("one tool call, and one approval given with --confirm");
  const coded = await mcpClient(`${origin}/mcp`, token);
  const found = textOf(await coded("search", { resourceKind: "tool", limit: 50 }));
  const pathOf = (name) => (new RegExp(`"path"\\s*:\\s*"([^"]*${name})"`).exec(found) ?? new RegExp(`([A-Za-z0-9_]+\\.${name})\\b`).exec(found))?.[1] ?? fail(`search did not list ${name}: ${found.slice(0, 600)}`);
  // A harness reaches tools through code by default: one execute program calls the tool.
  const pinged = await coded("execute", { code: `return await catalogue.invoke({ path: ${JSON.stringify(pathOf("ping"))}, input: {} });` });
  if (pinged.isError || !textOf(pinged).includes("pong")) fail(`the tool call in code mode failed: ${textOf(pinged).slice(0, 400)}`);
  console.log("ping answered pong through an execute program");
  // With code mode off every tool is listed, so the approval below is one plain call.
  await control("trust.change", "commit", { scope: "home", key: "code_surface", value: false });
  const call = await mcpClient(`${origin}/mcp`, token);
  const asked = await call("invoke", { path: pathOf("echo"), input: { text: "from linux" }, wait: false });
  const paused = asked.structuredContent ?? {};
  const ids = { invocationId: find(paused, "invocationId") ?? find(paused, "requestId"), continuationId: find(paused, "continuationId") };
  if (typeof ids.invocationId !== "string" || typeof ids.continuationId !== "string") fail(`the echo call did not wait for approval: ${textOf(asked).slice(0, 400)}`);
  const refused = await cli(["control", "invocations.resume", "resume", JSON.stringify({ ...ids, decision: "approve" })], owner, { allowFail: true });
  if (refused.status === 0) fail("an approval without --confirm was accepted on a headless Connect");
  await control("invocations.resume", "resume", { ...ids, decision: "approve" });
  const answered = await call("resume", { requestId: ids.invocationId });
  if (!textOf(answered).includes("echo: from linux")) fail(`the approved call did not run: ${textOf(answered).slice(0, 400)}`);
  if (toolsSaw.filter((name) => name === "echo").length !== 1) fail(`the echo tool ran ${toolsSaw.filter((name) => name === "echo").length} times`);
  console.log("echo waited, was refused without --confirm, then ran once after the approval with --confirm");

  step("one model call through Connect");
  const listed = await (await fetch(`${origin}/v1/models`, { headers: { authorization: `Bearer ${token}` } })).json();
  const model = listed.data?.find((entry) => String(entry.id).includes("stand-in-model"))?.id ?? fail(`Connect lists no stand in model: ${JSON.stringify(listed).slice(0, 400)}`);
  const sawBefore = providerSaw.length;
  const chat = await fetch(`${origin}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ model, messages: [{ role: "user", content: "ping" }] }) });
  const chatText = await chat.text();
  if (chat.status !== 200 || !chatText.includes("pong from the stand in")) fail(`the model call failed: HTTP ${chat.status} ${chatText.slice(0, 400)}`);
  if (providerSaw.length === sawBefore || providerSaw.slice(sawBefore).some((value) => value !== `Bearer ${standInKey}`)) fail("the provider did not get the owner's key from Connect");
  console.log(`model ${model} answered; the provider got the owner's key, the harness never held it`);

  step("relay and a paired device");
  const relayPort = await freePort();
  const relay = background("relay", connect, ["relay", "--port", String(relayPort), "--cert", cert, "--key", key], owner); children.push(relay);
  await started(relay, /The relay listens on port/, "the relay");
  const relayUrl = `wss://127.0.0.1:${relayPort}`;
  await cli(["devices", "relay", relayUrl]);
  // The code is shown in groups of four, split by spaces.
  const pairing = /Type this code on the other device: ([0-9A-Z ]+)/.exec((await cli(["devices", "pair", "--name", "smoke-device"])).stdout)?.[1]?.trim() ?? fail("devices pair printed no code");
  const member = (name) => ({ ...owner, ENCLAVIS_CONNECT_DATA_DIR: join(root, name), ENCLAVIS_CONNECT_SOCKET: join(root, name, "connectd.sock") });
  const device = member("device");
  await cli(["remote", "pair", "--relay", relayUrl, "--code", pairing, "--name", "smoke-device"], device);
  const devicePass = (await cli(["remote", "token"], device)).stdout.trim();
  const devicePort = await freePort();
  const remote = background("remote-run", connect, ["remote", "run", "--port", String(devicePort)], device); children.push(remote);
  await started(remote, /Tools: http:\/\/127\.0\.0\.1:\d+\/mcp/, "remote run");
  const deviceCall = await until("the device reaching Connect through the relay", 30_000, () => mcpClient(`http://127.0.0.1:${devicePort}/mcp`, devicePass));
  const deviceTools = await deviceCall(undefined);
  if (!deviceTools.tools?.some((tool) => tool.name === "invoke")) fail(`the device got no tools through the relay: ${JSON.stringify(deviceTools).slice(0, 300)}`);
  const relayed = await deviceCall("invoke", { path: pathOf("ping"), input: {} });
  if (!textOf(relayed).includes("pong")) fail(`the relayed tool call failed: ${textOf(relayed).slice(0, 400)}`);
  console.log("a paired device listed tools and called ping through the relay");

  step("the team server with one member");
  const invite = (await cli(["team", "invite", JSON.stringify({ role: "member", name: "smoke-member" }), "--confirm"])).stdout;
  const teamCode = /"code"\s*:\s*"([^"]+)"/.exec(invite)?.[1] ?? fail(`team invite gave no code: ${invite.slice(0, 300)}`);
  const teammate = member("teammate");
  await cli(["remote", "pair", "--relay", relayUrl, "--code", teamCode, "--name", "smoke-member"], teammate);
  const members = (await cli(["remote", "team", "members"], teammate)).stdout;
  if (!members.includes("smoke-member")) fail(`the member does not see itself in the team: ${members.slice(0, 400)}`);
  console.log("the member joined the team and read its members through the relay");

  step("the dashboard on the local network");
  const plainOn = await cli(["lan", "on"], owner, { allowFail: true });
  if (plainOn.status === 0 || !plainOn.stderr.includes("Connect window")) fail(`lan on without --confirm was not refused for the window: ${plainOn.stderr.slice(0, 300)}`);
  const lan = JSON.parse((await cli(["lan", "on", "--confirm"])).stdout);
  const lanOrigin = find(lan, "addresses")?.[0] ?? fail(`lan on gave no address: ${JSON.stringify(lan).slice(0, 300)}`);
  const lanHost = new URL(lanOrigin).host;
  if (!/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.|\[f[cd])/i.test(lanHost)) fail(`the dashboard is not on a private address: ${lanHost}`);
  const fingerprint = find(lan, "fingerprint") ?? fail("lan on gave no certificate fingerprint");
  // TLS pinned to the fingerprint the window shows, as a person checks it by eye. No agent, so every request
  // makes a full handshake: a resumed session shows no certificate to check.
  const lanFetch = (path, { at = lanOrigin, method = "GET", host = new URL(at).host, headers = {}, body } = {}) => new Promise((done, reject) => {
    const url = new URL(path, at);
    const sent = httpsRequest({ host: url.hostname.replace(/^\[|\]$/g, ""), port: url.port, path: url.pathname, method, rejectUnauthorized: false, agent: false, headers: { host, ...body === undefined ? {} : { "content-type": "application/json" }, ...headers } }, (response) => {
      const seen = response.socket.getPeerCertificate().fingerprint256;
      if (seen !== fingerprint) { reject(new Error(`the certificate ${seen} is not the one Connect showed`)); response.destroy(); return; }
      let text = ""; response.setEncoding("utf8"); response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => done({ status: response.statusCode, headers: response.headers, text }));
    });
    sent.on("error", reject); sent.end(body);
  });
  const pairWith = (code) => lanFetch("/v1/lan/pair", { method: "POST", headers: { origin: lanOrigin }, body: JSON.stringify({ code }) });
  const lanCode = /"code"\s*:\s*"([0-9A-Z]{8})"/.exec((await cli(["lan", "pair", "--confirm"])).stdout)?.[1] ?? fail("lan pair printed no code");
  const wrongCode = await pairWith(lanCode.replace(/^./, (letter) => letter === "2" ? "3" : "2"));
  if (wrongCode.status !== 401 || !wrongCode.text.includes("pairing_code_wrong")) fail(`a wrong pairing code was not refused: ${wrongCode.status} ${wrongCode.text}`);
  const tooSoon = await pairWith(lanCode);
  if (tooSoon.status !== 429) fail(`the right code was taken at once after a wrong one: ${tooSoon.status} ${tooSoon.text}`);
  const wrongHost = await lanFetch("/", { host: `connect.example:${new URL(lanOrigin).port}` });
  if (wrongHost.status !== 400 || !wrongHost.text.includes("invalid_host")) fail(`a wrong Host header was not refused: ${wrongHost.status} ${wrongHost.text.slice(0, 200)}`);
  await wait(2_500);
  const paired = await pairWith(lanCode);
  const cookie = String(paired.headers["set-cookie"] ?? "").split(";")[0];
  if (paired.status !== 200 || !cookie.startsWith("__Host-enclavis-device=")) fail(`the pairing code did not pair: ${paired.status} ${paired.text}`);
  const page = await lanFetch("/");
  if (page.status !== 200 || !page.text.includes("<script")) fail(`the dashboard page did not load: ${page.status}`);
  const lanSession = await lanFetch("/v1/ui/session", { method: "POST", headers: { origin: lanOrigin, cookie }, body: "{}" });
  const lanToken = JSON.parse(lanSession.text).token ?? fail(`the paired device got no session: ${lanSession.status} ${lanSession.text}`);
  const lanAct = (envelope, headers = { cookie }) => lanFetch("/v1/ui/action", { method: "POST", headers: { origin: lanOrigin, authorization: `Bearer ${lanToken}`, ...headers }, body: JSON.stringify({ schema: "connect.control.v1", ...envelope }) });
  const lanAsk = (headers) => lanAct({ actionId: "product.status", operation: "query", input: {} }, headers);
  const lanStatus = await lanAsk({ cookie });
  if (lanStatus.status !== 200) fail(`the paired device could not read status: ${lanStatus.status} ${lanStatus.text.slice(0, 300)}`);
  const noCookie = await lanAsk({});
  if (noCookie.status !== 401) fail(`a session without its device cookie was let in: ${noCookie.status}`);
  const replayed = await pairWith(lanCode);
  if (replayed.status === 200) fail("a used pairing code paired a second time");
  // The device may look and take power away. Anything else, stopping Connect and reading a token included, is for this machine only.
  for (const [what, envelope] of [
    ["stop Connect", { actionId: "product.lifecycle", operation: "commit", input: { action: "stop" } }],
    ["uninstall Connect", { actionId: "product.lifecycle", operation: "commit", input: { action: "uninstall" } }],
    ["read a harness token", { actionId: "tokens.read", operation: "query", input: { agentId: "codex" } }],
    ["show a pairing code", { actionId: "product.lan", operation: "commit", input: { op: "pair" } }],
  ]) {
    const refused = await lanAct(envelope);
    if (refused.status !== 403 || !refused.text.includes("connect_local_only")) fail(`a paired device could ${what}: ${refused.status} ${refused.text.slice(0, 300)}`);
  }
  const lanPaused = await lanAct({ actionId: "product.pause", operation: "query", input: {} });
  if (lanPaused.status !== 200) fail(`the paired device could not read the pause switch: ${lanPaused.status} ${lanPaused.text.slice(0, 300)}`);
  if (find(JSON.parse((await cli(["lan"])).stdout), "on") !== true) fail("the dashboard went off after the refused actions");
  console.log("a paired device was refused stop, uninstall, a token read and a pairing code with connect_local_only, and could still read status");
  const [lanAddress, lanPort] = [new URL(lanOrigin).hostname.replace(/^\[|\]$/g, ""), Number(new URL(lanOrigin).port)];
  // A socket that sends nothing, or sends its headers a line a second, is closed by the time limits.
  const heldFor = (trickle) => new Promise((done) => {
    const started = Date.now();
    let drip;
    const socket = tlsConnect({ host: lanAddress, port: lanPort, rejectUnauthorized: false }, () => { if (trickle) { socket.write("GET / HTTP/1.1\r\n"); drip = setInterval(() => socket.write("x-slow: 1\r\n"), 1_000); } });
    const cap = setTimeout(() => { clearInterval(drip); socket.destroy(); done(Infinity); }, 30_000);
    socket.on("data", () => undefined);
    socket.on("error", () => undefined);
    socket.once("close", () => { clearInterval(drip); clearTimeout(cap); done(Date.now() - started); });
  });
  const [silent, slow] = await Promise.all([heldFor(false), heldFor(true)]);
  if (!(silent < 15_000) || !(slow < 15_000)) fail(`a socket stayed open: silent ${silent} ms, slow headers ${slow} ms`);
  console.log(`a silent socket closed after ${silent} ms and a slow header socket after ${slow} ms`);
  // A new private address joins while the switch is on, and a gone one leaves.
  const ip = (...args) => spawnSync("sudo", ["-n", "ip", ...args], { encoding: "utf8" });
  const listening = () => spawnSync("ss", ["-ltnH", `sport = :${lanPort}`], { encoding: "utf8" }).stdout;
  const lanList = async () => find(JSON.parse((await cli(["lan"])).stdout), "addresses") ?? [];
  const added = ip("link", "add", "enclavis0", "type", "dummy");
  if (added.status !== 0) console.log(`UNPROVED: no test interface here, so following the network did not run (${added.stderr.trim()})`);
  else {
    const joined = `https://10.213.7.1:${lanPort}`;
    try {
      ip("addr", "add", "10.213.7.1/24", "dev", "enclavis0"); ip("link", "set", "enclavis0", "up");
      await until("the dashboard joining a new address", 30_000, async () => (await lanList()).includes(joined));
      const there = await lanFetch("/", { at: joined });
      if (there.status !== 200 || !there.text.includes("<script")) fail(`the page did not load on the new address: ${there.status}`);
      if (!listening().includes("10.213.7.1:")) fail(`ss shows no listener on the new address: ${listening()}`);
    } finally { ip("link", "del", "enclavis0"); }
    await until("the dashboard leaving a gone address", 30_000, async () => !(await lanList()).includes(joined) && !listening().includes("10.213.7.1:"));
    if (!(await lanList()).includes(lanOrigin)) fail("the first address left the list with the test one");
    console.log("a new private address joined the dashboard and served the page; when it went, its listener closed and it left the list");
  }
  await cli(["lan", "off"]);
  const closed = await new Promise((done) => { const probe = tcpConnect({ host: lanAddress, port: lanPort }); probe.once("connect", () => { probe.destroy(); done(false); }); probe.once("error", (error) => done(error.code === "ECONNREFUSED")); });
  if (!closed) fail(`port ${lanPort} on ${lanAddress} still answers after lan off`);
  console.log(`paired over TLS at ${lanHost} with the shown fingerprint and loaded the page; a wrong Host, a wrong code, a reused code and a session without its cookie were refused; off closed the port`);

  step("stop cleanly on SIGTERM");
  await stop(remote, "remote run"); await stop(relay, "the relay");
  const ended = await stop(daemon, "connectd");
  if (ended.code !== 0) fail(`connectd exited ${ended.code} ${ended.signal ?? ""} after SIGTERM`);
  if (!readFileSync(join(logs, "connectd.out.log"), "utf8").includes("connectd stopped signal=SIGTERM")) fail("connectd did not report its SIGTERM stop");
  console.log("connectd, the relay and the device all stopped on SIGTERM; connectd exited 0");

  step("the systemd user service");
  const unit = join(root, "enclavis-connect.service");
  writeFileSync(unit, (await cli(["service", "unit"])).stdout);
  const verified = spawnSync("systemd-analyze", ["--user", "verify", unit], { encoding: "utf8" });
  writeFileSync(join(logs, "systemd-verify.log"), `${verified.stdout}\n${verified.stderr}`);
  if (verified.status !== 0) fail(`systemd-analyze verify refused the unit: ${verified.stderr}`);
  console.log("systemd-analyze verify accepts the unit");
  const userRuntime = `/run/user/${process.getuid()}`;
  const service = { ...owner, XDG_RUNTIME_DIR: userRuntime, XDG_CONFIG_HOME: join(homedir(), ".config"), DBUS_SESSION_BUS_ADDRESS: `unix:path=${userRuntime}/bus` };
  const manager = spawnSync("systemctl", ["--user", "show-environment"], { env: service, encoding: "utf8" });
  if (manager.status !== 0) {
    if (process.env.SMOKE_REQUIRE_SYSTEMD === "1") fail(`there is no systemd user manager: ${manager.stderr}`);
    console.log(`UNPROVED: no systemd user manager here, so the unit was verified but not run (${manager.stderr.trim()})`);
  } else {
    await cli(["service", "install"], service);
    await until("the service answering status", 60_000, async () => (await cli(["status"], service, { allowFail: true })).status === 0);
    if (!existsSync(join(userRuntime, "enclavis-connect.sock"))) fail(`the service socket is not in ${userRuntime}`);
    if (!existsSync(join(home, ".local", "state", "enclavis-connect", "connectd.log"))) fail("the service log is not in the XDG state folder");
    await cli(["service", "stop"], service);
    await until("the service stopping", 30_000, async () => (await cli(["status"], service, { allowFail: true })).status !== 0);
    await cli(["service", "uninstall"], service);
    writeFileSync(join(logs, "journal.log"), spawnSync("journalctl", ["--user", "-u", "enclavis-connect.service", "--no-pager"], { env: service, encoding: "utf8" }).stdout ?? "");
    console.log("the service installed, answered status in the user runtime folder, logged to the XDG state folder, stopped and was removed");
  }

  step("no log holds the stand in key");
  const files = (folder) => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? files(join(folder, entry.name)) : [join(folder, entry.name)]);
  const holding = (paths) => paths.filter((path) => /\.(log|txt|json)$/.test(path) && readFileSync(path, "utf8").includes(standInKey));
  // Positive control: the provider's own record holds the key, so the search can find it.
  if (holding(files(evidence)).length === 0) fail("the key search found nothing where the key is known to be, so it proves nothing");
  const searched = [...files(logs), ...files(join(home, ".local")), ...[join(root, "device"), join(root, "teammate")].flatMap(files)];
  const leaks = holding(searched);
  console.log(`searched ${searched.length} files; ${leaks.length} hold the stand in key`);
  if (leaks.length !== 0) fail(`the stand in key is in: ${leaks.join(", ")}`);
  console.log("\nThe Linux smoke passed.");
} catch (error) {
  console.error(`\nThe Linux smoke failed: ${error.message}`);
  for (const name of readdirSync(logs).filter((file) => file.startsWith("connectd") || file.startsWith("relay") || file.startsWith("remote"))) console.error(`--- ${name}\n${readFileSync(join(logs, name), "utf8").slice(-3000)}`);
  process.exitCode = 1;
} finally {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  provider.close(); tools.close();
  console.log(`Logs: ${logs}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `logs=${logs}\n`);
}
