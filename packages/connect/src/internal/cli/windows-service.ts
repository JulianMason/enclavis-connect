/*
 * Connect as a per user background program on Windows. It starts at sign in through the current
 * user's Run key, which needs no administrator, and runs as that user with no window. Documented in
 * docs/platforms/windows.md.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, openSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { isSea } from "node:sea";
import { controlEndpoint, controlSocketPath, readHealth } from "../control/control-client.js";
import { dataDirectory } from "../persistence/owner-database.js";

const runKey = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const valueName = "Enclavis Connect";
const reg = (args: readonly string[]) => spawnSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe"), args, { encoding: "utf8", windowsHide: true, timeout: 30_000 });
/** The daemon program: the packaged connectd.exe, or Node with the daemon script in a source checkout. */
const daemon = (): string[] => isSea() ? [process.execPath] : [process.execPath, "--jitless", "--disable-sigusr1", process.argv[1]!];
/** The Run key line. Windows paths cannot hold a double quote, so quoting each part is enough. */
export const runKeyLine = (): string => [...daemon(), "owner", "service", "start"].map((part) => `"${part}"`).join(" ");

const until = async (want: boolean, ms: number): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((done) => setTimeout(done, 250))) if ((await readHealth(controlSocketPath()) !== undefined) === want) return true;
  return false;
};

const start = async (): Promise<number> => {
  if (await readHealth(controlSocketPath()) !== undefined) { process.stdout.write("Connect is already running.\n"); return 0; }
  const data = dataDirectory();
  mkdirSync(data, { recursive: true });
  const log = (name: string) => openSync(join(data, name), "a");
  // There is no window on Windows, so the daemon always takes the owner's --confirm from the command line.
  const [program, ...args] = daemon();
  spawn(program!, args, { detached: true, windowsHide: true, stdio: ["ignore", log("connectd.log"), log("connectd.error.log")], env: { ...process.env, ENCLAVIS_CONNECT_HEADLESS: "on", ENCLAVIS_CONNECT_DATA_DIR: data } }).unref();
  if (await until(true, 60_000)) { process.stdout.write("Connect is running.\n"); return 0; }
  console.error(`Connect did not start. See ${join(data, "connectd.error.log")}.`);
  return 1;
};

/** Windows sends no signal another program can catch, so stop asks over the owner pipe and the daemon ends as it does on SIGTERM. */
const stop = async (): Promise<number> => {
  if (await readHealth(controlSocketPath()) === undefined) { process.stdout.write("Connect is not running.\n"); return 0; }
  await new Promise<void>((done) => { const asked = request({ socketPath: controlEndpoint(controlSocketPath()), path: "/v1/control/stop", method: "POST", headers: { host: "connectd" }, timeout: 5_000 }, (res) => { res.resume(); res.on("end", done); }); asked.on("error", () => done()); asked.on("timeout", () => asked.destroy()); asked.end(); });
  if (await until(false, 60_000)) { process.stdout.write("Connect stopped.\n"); return 0; }
  console.error("Connect did not stop in time.");
  return 1;
};

/** enclavis-connect service unit|install|start|stop|restart|status|uninstall on Windows. */
export const runWindowsService = async (verb: string): Promise<number> => {
  if (verb === "unit") { process.stdout.write(`${runKey}\\${valueName} = ${runKeyLine()}\n`); return 0; }
  if (verb === "start") return start();
  if (verb === "stop") return stop();
  if (verb === "restart") return await stop() === 0 ? start() : 1;
  if (verb === "status") {
    const health = await readHealth(controlSocketPath());
    process.stdout.write(health === undefined ? "Connect is not running.\n" : `Connect ${health.version} is running as process ${health.processId}.\n`);
    return 0;
  }
  if (verb === "install") {
    const added = reg(["add", runKey, "/v", valueName, "/t", "REG_SZ", "/d", runKeyLine(), "/f"]);
    if (added.status !== 0) { console.error(`Windows did not save the start at sign in: ${(added.stderr || added.stdout).trim()}`); return 1; }
    process.stdout.write("Connect starts when you sign in to Windows.\n");
    return start();
  }
  if (verb === "uninstall") {
    const stopped = await stop();
    reg(["delete", runKey, "/v", valueName, "/f"]);
    process.stdout.write("Connect no longer starts at sign in. Connect's data is kept.\n");
    return stopped;
  }
  return 2;
};
