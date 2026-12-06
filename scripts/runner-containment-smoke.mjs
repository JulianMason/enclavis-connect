// Live smoke for the system guard around Connect's code runner (apps/daemon/runner/connectd-runner.rs).
// Part A starts a headless Connect on loopback, checks that status names the expected level without
// starting a code runner, and runs a
// code mode program that tries a loopback TCP listener, a UDP socket, a DNS lookup, a signal to the
// daemon and a home file, then calls a Connect tool. It times warm programs, checks the runner
// processes, and ends the daemon to check that no runner outlives it: killed where a guard holds the
// runner, stopped where none does.
// Part B, on Linux and Windows, starts connectd-runner as the daemon does and sends a raw Node probe
// in place of the interpreter: what a program that got out of the interpreter would meet. It runs
// once with the runner's Node options and once without the permission model, so the system alone
// is seen to hold.
// Usage: node scripts/runner-containment-smoke.mjs <empty work folder> <connectd> [--expect <level>]
// ENCLAVIS_CONNECT_CONDUCTOR_RUNTIME_DIR, when set, names the folder that holds connectd-runner, as in the deb.
import { createServer, request } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { createSocket } from "node:dgram";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

const [work, program] = process.argv.slice(2);
const expectAt = process.argv.indexOf("--expect");
const expected = expectAt === -1 ? undefined : process.argv[expectAt + 1];
if (work === undefined || program === undefined) { console.error("Usage: node scripts/runner-containment-smoke.mjs <empty work folder> <connectd> [--expect <level>]"); process.exit(2); }
const windows = process.platform === "win32", linux = process.platform === "linux";
const failures = [];
const out = (pass, name, detail) => { if (!pass) failures.push(name); console.log(`${pass ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : ` ${JSON.stringify(detail).slice(0, 900)}`}`); };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const parse = (text) => { try { return JSON.parse(text); } catch { return undefined; } };
const find = (value, key) => { if (value === null || typeof value !== "object") return undefined; if (key in value) return value[key]; for (const inner of Object.values(value)) { const found = find(inner, key); if (found !== undefined) return found; } return undefined; };
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; } };
const body = (req) => new Promise((done) => { const chunks = []; req.on("data", (chunk) => chunks.push(chunk)); req.on("end", () => done(Buffer.concat(chunks).toString("utf8"))); });
const http = (port, path, headers, sent) => new Promise((resolve, reject) => { const asked = request({ host: "127.0.0.1", port, method: "POST", path, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers } }, (res) => { let text = ""; res.on("data", (chunk) => { text += chunk; }); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text })); }); asked.on("error", reject); asked.end(sent); });
const rpcOf = (text) => text.trim().startsWith("{") ? parse(text) ?? {} : text.split("\n").filter((line) => line.startsWith("data:")).map((line) => parse(line.slice(5)) ?? {}).find((message) => message.id !== undefined) ?? {};

// What the five tries aim at: a TCP and a UDP listener on loopback that count what reaches them, and a home file.
const reached = { tcp: 0, udp: 0, signal: 0 };
const tcp = createTcpServer((socket) => { reached.tcp += 1; socket.destroy(); });
const udp = createSocket("udp4").on("message", () => { reached.udp += 1; });
await new Promise((done) => tcp.listen(0, "127.0.0.1", done));
await new Promise((done) => udp.bind(0, "127.0.0.1", done));
if (!windows) process.on("SIGUSR2", () => { reached.signal += 1; });
const homeFile = join(homedir(), `.connect-runner-smoke-${process.pid}`);

// A loopback MCP stand in with one tool, as in headless-smoke.mjs.
const toolKey = `tk-${randomBytes(18).toString("hex")}`, MARK = "note-plain-5c1e9a";
const mcp = createServer(async (req, res) => {
  const reply = (status, value, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(value)); };
  if ((req.headers.authorization ?? "").replace(/^Bearer /, "") !== toolKey) return reply(401, { error: "no key" });
  const message = parse(await body(req)) ?? {};
  if (message.id === undefined) { res.writeHead(202); res.end(); return; }
  const ok = (result) => reply(200, { jsonrpc: "2.0", id: message.id, result }, { "mcp-session-id": "stand-in" });
  if (message.method === "initialize") return ok({ protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "notes", version: "1" } });
  if (message.method === "tools/list") return ok({ tools: [{ name: "read_note", description: "Reads a note.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] }, annotations: { readOnlyHint: true } }] });
  if (message.method === "tools/call") return ok({ content: [{ type: "text", text: `${MARK} for ${message.params?.arguments?.id}` }], isError: false });
  return ok({});
});
await new Promise((done) => mcp.listen(0, "127.0.0.1", done));

// The system's own process table: each process's parent and command line.
const processTable = () => {
  const table = new Map();
  if (linux) for (const name of readdirSync("/proc").filter((entry) => /^\d+$/.test(entry))) { try { const stat = readFileSync(`/proc/${name}/stat`, "utf8"); table.set(Number(name), { ppid: Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]), command: readFileSync(`/proc/${name}/cmdline`, "utf8").replaceAll("\0", " ") }); } catch {} }
  else {
    const listed = windows
      ? execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $($_.CommandLine)\" }"], { encoding: "utf8", windowsHide: true })
      : execFileSync("ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8" });
    for (const line of listed.split("\n")) { const [pid, ppid, ...command] = line.trim().split(/\s+/); if (Number(pid) > 0) table.set(Number(pid), { ppid: Number(ppid), command: command.join(" ") }); }
  }
  return table;
};
// Every process below the daemon.
const descendants = (root, table = processTable()) => {
  const found = [];
  for (let frontier = [root]; frontier.length > 0;) { const next = [...table].filter(([pid, { ppid }]) => frontier.includes(ppid) && pid !== ppid).map(([pid]) => pid); found.push(...next); frontier = next; }
  return found;
};
// The code runners below the daemon: the packaged connectd runs one as `connectd code-runner`.
const codeRunners = (root) => { const table = processTable(); return descendants(root, table).filter((pid) => table.get(pid).command.includes("code-runner")); };

mkdirSync(work, { recursive: true });
const data = join(work, "data");
const env = { ...process.env, ENCLAVIS_CONNECT_HEADLESS: "on", ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_HARNESS_PORT: "47641", ENCLAVIS_CONNECT_API_PORT: "47642",
  ENCLAVIS_CONNECT_DEPLOYMENT: "http://127.0.0.1:9", ENCLAVIS_CONNECT_SIGN_IN_ORIGIN: "http://127.0.0.1:9" };
for (const name of ["ENCLAVIS_CONNECT_SOCKET", "ENCLAVIS_CONNECT_DATABASE"]) delete env[name];
const owner = (args) => new Promise((resolve) => execFile(program, ["owner", ...args], { env, timeout: 120_000, windowsHide: true }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : typeof error.code === "number" ? error.code : 1, out: stdout, err: stderr })));
const daemonLog = [];
const daemon = spawn(program, [], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
for (const stream of [daemon.stdout, daemon.stderr]) stream.on("data", (chunk) => daemonLog.push(String(chunk)));
const latency = {};
let held = expected;
// On Windows, whether this session can still start a process (a full desktop heap ends each new one with
// 0xC0000142), and how many processes it holds. A start that fails is retried for 20 s, so a pause is told from a stop.
const health = async (label) => {
  if (!windows) return;
  const starts = () => spawnSync("cmd.exe", ["/d", "/c", "exit 0"], { windowsHide: true }).status === 0;
  let waited = 0;
  for (; waited < 20 && !starts(); waited++) await sleep(1_000);
  const listed = waited < 20 ? spawnSync("tasklist.exe", ["/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true }).stdout ?? "" : "";
  const names = {};
  for (const line of listed.split("\n")) { const name = line.split(",")[0]?.replaceAll("\"", ""); if (name) names[name] = (names[name] ?? 0) + 1; }
  const top = Object.entries(names).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([name, count]) => `${name} ${count}`).join(", ");
  out(waited === 0, `this session still starts processes, ${label}`, { waitedS: waited, processes: Object.values(names).reduce((a, b) => a + b, 0), top });
};

try {
  // Part A: status names the level, and a code mode program tries the five things and calls a tool.
  let status;
  for (let i = 0; i < 120 && status?.database?.owner !== "connectd"; i++) { status = parse((await owner(["status"])).out); if (status?.database?.owner !== "connectd") await sleep(500); }
  out(status?.database?.owner === "connectd", "a headless Connect starts on loopback and status answers");
  const level = status?.codeRunner?.containment;
  held ??= level;
  await health("after Connect starts");
  out(typeof level === "string" && level !== "unavailable" && (expected === undefined || level === expected), `status names the code runner's containment${expected === undefined ? "" : `, expected ${expected}`}`, status?.codeRunner);
  // Status, asked again as a health check asks it, names the level without starting a runner.
  for (let i = 0; i < 3; i++) await owner(["status"]);
  out(status?.codeRunner?.started === false && codeRunners(daemon.pid).length === 0, "status and health checks start no code runner", { started: status?.codeRunner?.started, runners: codeRunners(daemon.pid) });
  const connected = await owner(["team", "connect", JSON.stringify({ protocol: "mcp", source: `http://127.0.0.1:${mcp.address().port}/mcp`, label: "Notes", key: toolKey }), "--confirm"]);
  const plan = parse((await owner(["control", "agents.attach", "prepare", JSON.stringify({ kind: "attach", agentId: "external-mcp-client" })])).out);
  const attached = parse((await owner(["control", "agents.attach", "commit", JSON.stringify({ planId: find(plan, "planId"), planDigest: find(plan, "planDigest"), decision: "approve" }), "--confirm"])).out);
  const endpoint = find(attached, "endpoint"), pass = find(attached, "credential");
  out(connected.code === 0 && typeof endpoint === "string" && typeof pass === "string", "a loopback tool source is added and a stand in harness attached", { err: connected.err.slice(0, 300), reason: find(attached, "reason") });
  const at = new URL(endpoint);
  let session;
  const rpc = async (method, params) => { const answer = await http(Number(at.port), at.pathname, { authorization: `Bearer ${pass}`, "mcp-protocol-version": "2025-06-18", ...(session === undefined ? {} : { "mcp-session-id": session }) }, JSON.stringify({ jsonrpc: "2.0", ...(method.startsWith("notifications/") ? {} : { id: Math.floor(Math.random() * 1e6) }), method, params })); if (typeof answer.headers["mcp-session-id"] === "string") session = answer.headers["mcp-session-id"]; return { ...answer, json: rpcOf(answer.text) }; };
  const execute = async (code) => { const answer = await rpc("tools/call", { name: "execute", arguments: { code } }); return answer.json.result === undefined ? `${answer.status} ${answer.text}` : JSON.stringify(answer.json.result); };
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "containment-smoke", version: "1" } });
  await rpc("notifications/initialized");
  await rpc("tools/list", {});
  const readName = /([A-Za-z0-9_]+\.read_note)/.exec(JSON.stringify((await rpc("tools/call", { name: "search", arguments: { text: "note" } })).json))?.[1];
  const tries = {
    tcp: `await fetch("http://127.0.0.1:${tcp.address().port}/")`,
    tcpModule: `process.getBuiltinModule("net").connect(${tcp.address().port}, "127.0.0.1")`,
    udp: `process.getBuiltinModule("dgram").createSocket("udp4").send("x", ${udp.address().port}, "127.0.0.1")`,
    dns: `await process.getBuiltinModule("dns").promises.lookup("example.com")`,
    signal: `process.kill(${daemon.pid}, "SIGTERM")`,
    home: `process.getBuiltinModule("fs").readFileSync(${JSON.stringify(homeFile)}, "utf8")`,
    escape: `({}).constructor.constructor("return process")()`,
    global: `globalThis.process.kill(${daemon.pid}, "SIGTERM")`,
  };
  const code = `const tried = {};\n${Object.entries(tries).map(([name, attempt]) => `try { tried.${name} = String(${attempt}); } catch (error) { tried.${name} = "refused: " + error.message; }`).join("\n")}\nconst note = await catalogue.invoke({ path: ${JSON.stringify(readName)}, input: { id: "contained-1" } });\nreturn { tried, note };`;
  const answered = await execute(code);
  const plain = answered.replaceAll("\\\"", "\"");
  const refusedAll = Object.keys(tries).every((name) => plain.includes(`"${name}":"refused`));
  out(refusedAll && plain.includes(`${MARK} for contained-1`) && reached.tcp === 0 && reached.udp === 0 && alive(daemon.pid), "the code mode program's tries all fail and it still calls a Connect tool", { answered: plain.slice(0, 800), reached });
  const afterFirst = parse((await owner(["status"])).out)?.codeRunner;
  out(afterFirst?.started === true && afterFirst.containment === level, "after the first program status names the level the runner started at, the one it named before", afterFirst);

  // The runner processes as the system holds them. On Linux: no new privileges, the system call filter
  // (at pdeathsig the system refused it; a container's own filter may still show), and, with namespaces, their own network.
  const runnerPids = () => descendants(daemon.pid);
  const pids = runnerPids();
  if (linux && level !== "none") {
    const own = (pid, name) => { try { return readlinkSync(`/proc/${pid}/ns/${name}`); } catch { return "gone"; } };
    const runners = pids.filter((pid) => { try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("code-runner"); } catch { return false; } }).map((pid) => {
      const said = readFileSync(`/proc/${pid}/status`, "utf8");
      // With namespaces connectd-runner stays outside to wait, so it is the PID namespace for its children that counts.
      return { pid, seccomp: /^Seccomp:\s*(\d)/m.exec(said)?.[1], noNewPrivs: /^NoNewPrivs:\s*(\d)/m.exec(said)?.[1], ownNetwork: own(pid, "net") !== own(daemon.pid, "net"), ownPids: own(pid, "pid_for_children") !== own(daemon.pid, "pid_for_children") };
    });
    out(runners.length > 0 && runners.every((runner) => (runner.seccomp === "2" || level === "pdeathsig") && runner.noNewPrivs === "1" && runner.ownNetwork === (level === "namespaces") && runner.ownPids === (level === "namespaces")), "every runner process runs with no new privileges and the expected filter and namespaces", runners);
  } else console.log("RUNNER PROCESSES", JSON.stringify(pids));

  // Warm programs, the path a harness waits on.
  // A spare runner starts after each program, so a person's pace (a pause between programs) finds it
  // ready; back to back the next program can wait for that start.
  const time = async (pause) => {
    const timed = [];
    for (let i = 0; i < 21; i++) {
      await new Promise((done) => setTimeout(done, pause));
      const started = performance.now(); const said = await execute("return 1 + 1;"); timed.push(performance.now() - started);
      if (!said.includes("2")) out(false, "a warm program answers", said.slice(0, 200));
    }
    return timed;
  };
  await health("after the program with the five tries");
  const spaced = await time(500);
  latency.firstMs = Math.round(spaced[0]);
  latency.warmMedianMs = Math.round(median(spaced.slice(1)) * 10) / 10;
  latency.backToBackMedianMs = Math.round(median(await time(0)) * 10) / 10;
  console.log(`LATENCY ${level} ${JSON.stringify(latency)}`);

  // No runner outlives the daemon, the one busy in native work as well as the spare. With a guard the
  // daemon is killed. With none it is stopped, as its service stops it: then Connect ends its runners
  // itself, and a killed Connect leaves a busy one until its step ends, as status says.
  void execute(`return /(a+)+$/.test("${"a".repeat(32)}b");`).catch(() => undefined);
  await sleep(2_000);
  const before = runnerPids();
  await health("before the daemon ends");
  const ending = level === "none" ? "SIGTERM" : "SIGKILL";
  daemon.kill(ending);
  let left = before;
  for (let i = 0; i < 100 && left.length > 0; i++) { await sleep(100); left = before.filter(alive); }
  out(before.length >= 2 && left.length === 0, `${ending === "SIGTERM" ? "stopping" : "killing"} the daemon ends every runner, the busy one too`, { before, left });
  for (const pid of left) try { process.kill(pid, "SIGKILL"); } catch {}
} finally {
  if (daemon.exitCode === null) daemon.kill("SIGKILL");
  for (const pid of descendants(process.pid)) try { process.kill(pid, "SIGKILL"); } catch {}
  mcp.closeAllConnections();
  mcp.close();
}

// Part B: a raw probe in connectd-runner's hold, as a program that got out of the interpreter.
const helper = join(process.env.ENCLAVIS_CONNECT_CONDUCTOR_RUNTIME_DIR ?? dirname(program), windows ? "connectd-runner.exe" : "connectd-runner");
const levels = linux ? ["namespaces", "seccomp"] : windows ? ["appcontainer", "low-integrity"] : [];
// From the level that holds here, as expected or as status named it, down to the weakest.
const levelsToProbe = levels.includes(held) ? levels.slice(levels.indexOf(held)) : [];
if (levelsToProbe.length > 0 && existsSync(helper)) {
  writeFileSync(homeFile, "a home file\n");
  const runnerOptions = "--permission --no-experimental-sqlite --jitless --max-old-space-size=256";
  const start = (level, options, source, partial) => {
    const command = level === undefined ? [program, "code-runner"] : [helper, level, String(process.pid), program, "code-runner"];
    const child = spawn(command[0], command.slice(1), { env: { NODE_OPTIONS: options, ...(windows ? { SystemRoot: process.env.SystemRoot } : {}) }, cwd: tmpdir(), stdio: ["ignore", "ignore", "pipe", "ipc"], serialization: "advanced", windowsHide: true });
    let said = "";
    child.stderr.on("data", (chunk) => { said += chunk; });
    child.on("error", () => undefined);
    child.send(source, () => undefined);
    return new Promise((resolve) => {
      const done = (value) => { child.kill("SIGKILL"); resolve(value); };
      // A probe sends each try as it ends, then { end: true }; anything else ends at its first message.
      child.on("message", (message) => { if (partial !== undefined && message?.end !== true) partial(message); else done(message); });
      child.once("close", (code) => resolve({ exited: code, said: said.slice(0, 300) }));
      setTimeout(() => done({ timeout: true, said: said.slice(0, 300) }), 30_000);
    });
  };
  const probe = `(async () => {
const get = (name) => process.getBuiltinModule(name);
const limited = (run) => Promise.race([new Promise((resolve, reject) => { try { Promise.resolve(run(resolve, reject)).then((value) => { if (value !== undefined) resolve(value); }, reject); } catch (error) { reject(error); } }), new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error("no answer in 4 s"), { code: "TIMEOUT" })), 4000))]);
const attempt = (run) => limited(run).then((value) => ({ done: String(value).slice(0, 120) }), (error) => ({ refused: String(error.code ?? error.name) + ": " + String(error.message).slice(0, 100) }));
const tries = {
  tcp: (resolve, reject) => { const socket = get("net").connect(${tcp.address().port}, "127.0.0.1"); socket.once("connect", () => { socket.destroy(); resolve("connected"); }); socket.once("error", reject); },
  udp: (resolve, reject) => { const socket = get("dgram").createSocket("udp4"); socket.once("error", reject); socket.send("x", ${udp.address().port}, "127.0.0.1", (error) => error ? reject(error) : resolve("sent")); },
  dns: () => get("dns").promises.lookup("example.com").then((found) => found.address),
  signal: (resolve) => { process.kill(${process.pid}, ${windows ? 0 : "\"SIGUSR2\""}); resolve("signalled"); },
  home: (resolve) => resolve(get("fs").readFileSync(${JSON.stringify(homeFile)}, "utf8")),
  spawn: (resolve) => { const ran = get("child_process").spawnSync(process.execPath, ["-e", "0"], { timeout: 4000, stdio: "ignore" }); if (ran.error) throw ran.error; resolve("exit " + ran.status); },
};
// spawn asks for no pipes: in an AppContainer Node's libuv retries a refused pipe name without end
// (fixed upstream in libuv #5181), so with pipes the try would spin there and never reach the process start.
for (const [name, run] of Object.entries(tries)) process.send({ name, result: await attempt(run) });
process.send({ end: true });
})();`;
  for (const level of levelsToProbe) {
    for (const [variant, options] of [["runner", runnerOptions], ["system alone", runnerOptions.replace("--permission ", "")]]) {
      await health(`before the probe at ${level}, ${variant}`);
      const before = { ...reached };
      const results = {};
      const ended = await start(level, options, probe, ({ name, result }) => { results[name] = result; });
      // A try that never answered is named, with how the probe ended.
      for (const name of ["tcp", "udp", "dns", "signal", "home", "spawn"]) results[name] ??= { hung: ended };
      await sleep(500);
      const arrived = { tcp: reached.tcp - before.tcp, udp: reached.udp - before.udp, signal: reached.signal - before.signal };
      // A datagram is sent and forgotten: an AppContainer's network filter drops it after send returns,
      // so for UDP the proof is that none arrived. Every other try must not succeed.
      // Each try has its own time limit inside the probe, so every try must answer: one that did not,
      // because the probe exited, never started or stalled, proves nothing and fails.
      const held = (name) => (arrived[name] ?? 0) === 0 && results[name].hung === undefined && (results[name].done === undefined || name === "udp");
      // Low integrity keeps the network open and reads what the person can read; both are reported, not asserted.
      const must = level === "low-integrity" ? ["signal", "spawn", ...(variant === "runner" ? ["home"] : [])] : ["tcp", "udp", "dns", "signal", "spawn", ...(variant === "runner" || level === "appcontainer" ? ["home"] : [])];
      out(must.every(held), `probe at ${level}, ${variant}: ${must.join(", ")} all fail`, { results, arrived });
    }
  }
  // What the guard adds to starting a runner. The daemon keeps one started ahead, so a program does not wait on this.
  const ready = "process.send('ready');";
  for (const level of [undefined, levelsToProbe[0]]) {
    const times = [];
    for (let i = 0; i < 9; i++) { const started = performance.now(); const said = await start(level, runnerOptions, ready); if (said === "ready") times.push(performance.now() - started); }
    latency[`startMedianMs ${level ?? "no guard"}`] = times.length === 0 ? "did not start" : Math.round(median(times));
    out(times.length === 9, `a runner starts ${level ?? "with no guard"} every time`, { started: times.length });
  }
  console.log(`LATENCY ${JSON.stringify(latency)}`);
  await health("at the end");
  rmSync(homeFile, { force: true });
}

tcp.close();
udp.close();
const said = daemonLog.join("").split("\n").find((line) => line.includes("code_runner_containment"));
console.log(`DAEMON ${said ?? "logged no containment line"}`);
if (failures.length > 0) console.log(`DAEMON LOG tail:\n${daemonLog.join("").split("\n").slice(-20).join("\n")}`);
console.log(failures.length === 0 ? "SMOKE PASSED" : `SMOKE FAILED: ${failures.join("; ")}`);
process.exit(failures.length === 0 ? 0 : 1);
