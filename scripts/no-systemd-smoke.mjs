// The live journey for a Linux box with no systemd, such as a container or a microVM guest. A supervisor
// runs one command, enclavis-connect service start, which must exit 0 and leave connectd running
// detached in its own session, answering status on its socket and holding its harness port on
// 127.0.0.1. It reaches the Enclavis runner ENCLAVIS_CONNECT_RUNNER names, here a loopback stand in.
// A second start finds it and starts no copy; service stop ends it. The old setting name reaches no runner.
// Usage, in a container with no systemd: connectd node-package scripts/no-systemd-smoke.mjs <unpacked tarball folder> <empty work folder>
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";

const [install, work] = process.argv.slice(2);
if (install === undefined || work === undefined) { console.error("Usage: connectd node-package scripts/no-systemd-smoke.mjs <unpacked tarball folder> <empty work folder>"); process.exit(2); }
const fail = (text) => { console.error(`\nThe no systemd journey failed: ${text}`); for (const name of ["connectd.log", "connectd.error.log"]) { try { console.error(`--- ${name}\n${readFileSync(join(data, name), "utf8").slice(-3000)}`); } catch { /* not written */ } } process.exit(1); };
const step = (text) => console.log(`\n== ${text}`);
const data = join(work, "data");
mkdirSync(join(work, "home"), { recursive: true, mode: 0o700 });
const harnessPort = await new Promise((done) => { const server = createServer().listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => done(port)); }); });
// A stand in runner: its home records this process and a loopback port that describes it as a runner does.
const runnerHome = join(work, "runner");
const runnerServer = createHttpServer((req, res) => { res.writeHead(req.url === "/.well-known/t3/environment" ? 200 : 404, { "content-type": "application/json" }); res.end(JSON.stringify({ environmentId: "stand-in-runner", serverVersion: "0.0.0-stand-in", capabilities: {} })); });
await new Promise((done) => runnerServer.listen(0, "127.0.0.1", done));
mkdirSync(join(runnerHome, "userdata"), { recursive: true });
writeFileSync(join(runnerHome, "userdata", "server-runtime.json"), JSON.stringify({ pid: process.pid, port: runnerServer.address().port }));
const runnerSetting = JSON.stringify({ command: "/bin/true", baseDir: runnerHome });
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("ENCLAVIS_CONNECT_") && !name.startsWith("XDG_") && name !== "DBUS_SESSION_BUS_ADDRESS")),
  HOME: join(work, "home"), ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_HEADLESS: "on", ENCLAVIS_CONNECT_HARNESS_PORT: String(harnessPort),
  // A closed loopback port for the Enclavis deployment and its sign in, so no stand in account is needed.
  ENCLAVIS_CONNECT_DEPLOYMENT: "http://127.0.0.1:9", ENCLAVIS_CONNECT_SIGN_IN_ORIGIN: "http://127.0.0.1:9",
  ENCLAVIS_CONNECT_RUNNER: runnerSetting,
};
const cli = (args, allowFail = false) => {
  const started = Date.now();
  const result = spawnSync(join(install, "bin", "enclavis-connect"), args, { env, encoding: "utf8", timeout: 150_000 });
  console.log(`$ enclavis-connect ${args.join(" ")}  (exit ${result.status}, ${Date.now() - started} ms)\n${(result.stdout + result.stderr).trim().slice(0, 600)}`);
  if (result.status !== 0 && !allowFail) fail(`enclavis-connect ${args.join(" ")} exited ${result.status}`);
  return result;
};
// connectd runs jitless, so fetch, which needs WebAssembly, is not there.
const get = (port, path, headers = {}) => new Promise((resolve, reject) => { request({ host: "127.0.0.1", port, path, headers }, (res) => { let text = ""; res.on("data", (chunk) => { text += chunk; }); res.on("end", () => resolve({ status: res.statusCode, text })); }).on("error", reject).end(); });
const pids = () => readdirSync("/proc").filter((pid) => /^\d+$/.test(pid));
// The daemon runs from the copy start placed in the data folder, so a harness has Connect's installed program for its pass.
// Its command line ends with that copy and has no other words; under an emulator the emulator comes first.
const connectds = () => pids().filter((pid) => { try { const words = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean); return words.at(-1) === join(data, "runtime", readlinkSync(join(data, "runtime", "connectd"))) && !readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z "); } catch { return false; } });
// Asked without blocking, so the stand in runner in this process can answer Connect's check.
const runnerState = () => new Promise((resolve) => execFile(join(install, "bin", "enclavis-connect"), ["control", "devices.runner", "query", "{}"], { env, encoding: "utf8", timeout: 60_000 }, (error, stdout) => {
  console.log(`$ enclavis-connect control devices.runner query {}  (${error === null ? "exit 0" : error.message})\n${stdout.trim()}`);
  try { resolve(JSON.parse(stdout).state); } catch { fail("devices.runner did not answer JSON"); }
}));
const statusPid = () => JSON.parse(cli(["status"]).stdout).product?.daemon?.diagnostics?.processId;
/** The inodes of the TCP sockets listening on 127.0.0.1 at a port, from /proc/net/tcp, where state 0A is LISTEN. */
const listening = (port) => readFileSync("/proc/net/tcp", "utf8").split("\n").slice(1).map((line) => line.trim().split(/\s+/)).filter((row) => row[1] === `0100007F:${port.toString(16).toUpperCase().padStart(4, "0")}` && row[3] === "0A").map((row) => row[9]);
const holds = (pid, inode) => readdirSync(`/proc/${pid}/fd`).some((fd) => { try { return readlinkSync(`/proc/${pid}/fd/${fd}`) === `socket:[${inode}]`; } catch { return false; } });

step("no systemd here");
const systemctl = spawnSync("systemctl", ["--user", "show-environment"], { env, encoding: "utf8" });
if (systemctl.status === 0) fail("a systemd user manager answers here, so this journey proves nothing");
console.log(systemctl.error?.code === "ENOENT" ? "systemctl is not installed" : `systemctl has no user manager: ${systemctl.stderr.trim()}`);

step("the supervisor's one command starts connectd detached");
cli(["service", "start"]);
const pid = statusPid();
const session = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[3];
if (session !== String(pid)) fail(`connectd ${pid} is not the leader of its own session (session ${session})`);
if (readlinkSync(`/proc/${pid}/fd/1`) !== join(data, "connectd.log") || readlinkSync(`/proc/${pid}/fd/2`) !== join(data, "connectd.error.log")) fail(`connectd's output does not go to the service logs: ${readlinkSync(`/proc/${pid}/fd/1`)}`);
if (!readFileSync(join(data, "connectd.log"), "utf8").includes("connectd ready")) fail("connectd.log does not say connectd is ready");
console.log(`connectd ${pid} answers status, leads its own session, and writes to ${data}/connectd.log`);

step("connectd holds its harness port on 127.0.0.1");
const inodes = listening(harnessPort);
if (!inodes.some((inode) => holds(pid, inode))) fail(`no TCP LISTEN on 127.0.0.1:${harnessPort} is held by connectd ${pid} (listening inodes: ${inodes.join(" ") || "none"})`);
console.log(`/proc/net/tcp shows 127.0.0.1:${harnessPort} LISTEN, socket inode ${inodes.join(" ")}, held by connectd ${pid}`);
const refused = await get(harnessPort, "/v1/models");
if (refused.status !== 401) fail(`GET /v1/models with no pass answered ${refused.status}, not 401`);
const pass = join(work, "delegation");
cli(["delegate", "no-systemd", "--to-file", pass, "--confirm"]);
const models = await get(harnessPort, "/v1/models", { authorization: `Bearer ${readFileSync(pass, "utf8").trim()}` });
const listed = JSON.parse(models.text);
if (models.status !== 200 || listed.object !== "list") fail(`GET /v1/models answered ${models.status}: ${JSON.stringify(listed).slice(0, 300)}`);
console.log(`GET /v1/models answers 401 with no pass and 200 with a delegation: ${JSON.stringify(listed).slice(0, 200)}`);

step("connectd reaches the runner ENCLAVIS_CONNECT_RUNNER names");
const named = await runnerState();
if (named !== "ready") fail(`devices.runner says ${named}, not ready, with ENCLAVIS_CONNECT_RUNNER naming the stand in runner`);
console.log(`devices.runner says ready for the stand in runner at ${runnerHome}`);

step("a second start finds it and starts no copy");
const again = cli(["service", "start"]);
if (!again.stdout.includes("already running") || statusPid() !== pid) fail("the second start did not find the running connectd");
if (connectds().length !== 1) fail(`there are ${connectds().length} connectd processes: ${connectds().join(" ")}`);
console.log(`still one connectd, ${pid}`);

step("service stop ends it");
cli(["service", "stop"]);
if (cli(["status"], true).status === 0) fail("connectd still answers status after service stop");
if (connectds().length !== 0) fail(`connectd still runs: ${connectds().join(" ")}`);
if (!readFileSync(join(data, "connectd.log"), "utf8").includes("connectd stopped signal=SIGTERM")) fail("connectd did not report its SIGTERM stop");

step("the old setting name reaches no runner");
delete env.ENCLAVIS_CONNECT_RUNNER;
env.ENCLAVIS_CONNECT_SCRATCH_RUNNER = runnerSetting;
cli(["service", "start"]);
const old = await runnerState();
if (old !== "missing") fail(`devices.runner says ${old}, not missing, with only ENCLAVIS_CONNECT_SCRATCH_RUNNER set`);
console.log("devices.runner says missing with only ENCLAVIS_CONNECT_SCRATCH_RUNNER set, though the same stand in runner still answers");
cli(["service", "stop"]);
runnerServer.close();
console.log("\nThe no systemd journey passed.");
