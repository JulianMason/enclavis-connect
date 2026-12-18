/*
 * Connect as a per user background program on Windows. It starts at sign in through the current
 * user's Run key, which needs no administrator, and runs as that user with no window. Documented in
 * docs/platforms/windows.md.
 */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { request } from "node:http";
import { isAbsolute, join, normalize } from "node:path";
import { isSea } from "node:sea";
import { controlEndpoint, controlSocketPath, readHealth } from "../control/control-client.js";
import { dataDirectory } from "../persistence/owner-database.js";
import { connectVersion } from "../host/runtime-identity.js";
import { ownerLockIsHeld } from "../lifecycle/owner-lock.js";
import { checkServiceLogs } from "../lifecycle/data-directory.js";
import { withServiceChange } from "./headless-command.js";
import { windowsSignIn } from "../lifecycle/windows-host.js";

const runKey = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const valueName = "Enclavis Connect";
const reg = (args: readonly string[]) => spawnSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe"), args, { encoding: "utf8", windowsHide: true, timeout: 30_000 });
/** The daemon program: the packaged connectd.exe, or Node with the daemon script in a source checkout. */
const daemon = (): string[] => isSea() ? [process.execPath] : [process.execPath, "--jitless", "--disable-sigusr1", process.argv[1]!];
// A sign-in does not inherit the install shell. Persist only paths, never key bytes or headers.
const settings = ["ENCLAVIS_CONNECT_DATA_DIR", "ENCLAVIS_CONNECT_SOCKET", "ENCLAVIS_CONNECT_DATABASE", "ENCLAVIS_CONNECT_CREDENTIAL_KEY_FILE"] as const;
const paths = () => settings.map(name => process.env[name] || "");
const validPaths = (values: readonly string[]) => values.length === settings.length && values.every(value => !value || isAbsolute(value) && /^[a-z]:[\\/]/i.test(value) && !/["\r\n]/.test(value));
export const runKeyLine = (): string => {
  const values = paths();
  if (!validPaths(values)) throw new Error("Use absolute local paths for Windows sign-in.");
  return [...daemon(), "owner", "service", "start", "--registered", ...values.map(value => value && normalize(value))]
    .map(part => `"${part.replace(/\\+$/, tail => tail + tail)}"`).join(" ");
};

const start = async (register?: (pid: number) => Promise<void>, beforeStart?: () => void): Promise<number> => {
  const current = await readHealth(controlSocketPath());
  if (current !== undefined) {
    if (register || current.version !== connectVersion()) { console.error("Stop the running Connect service before installing or switching versions."); return 1; }
    process.stdout.write("Connect is already running.\n"); return 0;
  }
  const data = dataDirectory();
  if (ownerLockIsHeld(data)) { console.error("Another Connect process still owns this data folder."); return 1; }
  // There is no window on Windows, so the daemon always takes the owner's --confirm from the command line.
  const [program, ...args] = daemon();
  const logs: number[] = [];
  let child;
  try {
    checkServiceLogs(data);
    for (const name of ["connectd.log", "connectd.error.log"]) logs.push(openSync(join(data, name), "a"));
    beforeStart?.();
    child = spawn(program!, args, { detached: true, windowsHide: true, stdio: ["ignore", logs[0]!, logs[1]!], env: { ...process.env, ENCLAVIS_CONNECT_HEADLESS: "on", ENCLAVIS_CONNECT_DATA_DIR: data } });
  } finally { for (const fd of logs) closeSync(fd); }
  let failed = false;
  child.once("error", () => { failed = true; });
  child.unref();
  for (const end = Date.now() + 60_000; !failed && child.exitCode === null && Date.now() < end; await new Promise((done) => setTimeout(done, 250))) {
    const health = await readHealth(controlSocketPath());
    if (health === undefined) continue;
    if (health.processId !== child.pid || health.version !== connectVersion()) { console.error("A different Connect service answered. Check service status before retrying."); return 1; }
    if (register) await register(health.processId);
    process.stdout.write("Connect is running.\n"); return 0;
  }
  console.error(`Connect could not confirm startup. Check service status and ${join(data, "connectd.error.log")} before retrying or signing out.`);
  return 1;
};

/** Windows sends no signal another program can catch, so stop asks over the owner pipe and the daemon ends as it does on SIGTERM. */
const stop = async (): Promise<number> => {
  if (await readHealth(controlSocketPath()) === undefined) {
    if (ownerLockIsHeld(dataDirectory())) { console.error("Connect still owns this data folder and did not answer."); return 1; }
    process.stdout.write("Connect is not running.\n"); return 0;
  }
  await new Promise<void>((done) => {
    const asked = request({ socketPath: controlEndpoint(controlSocketPath()), path: "/v1/control/stop", method: "POST", headers: { host: "connectd" }, agent: false }, (res) => {
      res.on("error", () => done()); res.on("end", done); res.resume();
    });
    const deadline = setTimeout(() => { asked.destroy(); done(); }, 5_000);
    asked.once("close", () => { clearTimeout(deadline); done(); });
    asked.on("error", () => done()); asked.end();
  });
  for (const end = Date.now() + 60_000; Date.now() < end; await new Promise((done) => setTimeout(done, 250))) {
    if (await readHealth(controlSocketPath()) === undefined && !ownerLockIsHeld(dataDirectory())) { process.stdout.write("Connect stopped.\n"); return 0; }
  }
  console.error("Connect did not stop in time.");
  return 1;
};

/** enclavis-connect service unit|install|start|stop|restart|status|uninstall on Windows. */
export const runWindowsService = async (verb: string, args: readonly string[] = []): Promise<number> => {
  if (args.length) {
    const values = args.slice(1);
    if (verb !== "start" || args[0] !== "--registered" || !validPaths(values)) return 2;
    settings.forEach((name, i) => {
      if (values[i]) process.env[name] = values[i]; else delete process.env[name];
    });
  }
  try {
    // A stale sign-in must not even claim a data directory or change its ACL.
    if (verb === "start" || verb === "install" || verb === "restart") {
      const line = runKeyLine();
      const prior = windowsSignIn();
      if (args.length && prior !== line) throw new Error("The registered Connect command has changed. Check Windows sign-in settings.");
      if (verb === "install" && line.length >= 260) throw new Error("Use shorter program and data paths for Windows sign-in.");
      checkRegistration(verb, prior, line, args.length > 0);
    }
    return await withServiceChange(verb, () => changeWindows(verb, args.length > 0));
  }
  catch (error) { console.error(error instanceof Error ? error.message : "The Windows service command failed."); return 1; }
};

const checkRegistration = (verb: string, previous: string | undefined, line: string, registered: boolean): void => {
  if (previous === line) return;
  const legacy = line.slice(0, line.indexOf(' "--registered"'));
  if (verb === "start" || verb === "restart") {
    if (registered || previous !== undefined && !(previous === legacy && paths().every(value => !value))) throw new Error("Use the registered Connect executable and paths, or reinstall to switch versions.");
    return;
  }
  const suffix = (text: string) => text.slice(text.indexOf(' "owner" '));
  if (previous && (!/^"[a-z]:\\[^"\r\n]+\\connectd\.exe" "owner" "service" "start"(?: "--registered"(?: "[^"\r\n]*"){4})?$/i.test(previous) ||
      suffix(previous) !== suffix(line) && !(previous.endsWith(' "service" "start"') && paths().every(value => !value)))) {
    throw new Error("Check the existing Connect sign-in command and use its data and key paths before changing it.");
  }
};

const changeWindows = async (verb: string, registered: boolean): Promise<number> => {
  if (verb === "unit") { process.stdout.write(`${runKey}\\${valueName} = ${runKeyLine()}\n`); return 0; }
  if (verb === "stop") return stop();
  if (verb === "status") {
    const health = await readHealth(controlSocketPath());
    process.stdout.write(health === undefined ? "Connect is not running.\n" : `Connect ${health.version} is running as process ${health.processId}.\n`);
    return 0;
  }
  const previous = windowsSignIn();
  const line = runKeyLine();
  checkRegistration(verb, previous, line, registered);
  if (verb === "start" || verb === "restart") {
    return verb === "restart" && await stop() !== 0 ? 1 : start();
  }
  if (verb === "install") {
    // A new build can migrate the database before its first health reply.
    // Do not leave a different build set to open it on the next login.
    const switching = previous !== undefined && previous !== line;
    const suspend = () => {
      if (windowsSignIn() !== previous) throw new Error("Sign-in command changed during installation.");
      if (!switching) return;
      if (reg(["delete", runKey, "/v", valueName, "/f"]).status !== 0 || windowsSignIn() !== undefined) throw new Error("Could not confirm removal of the previous sign-in command. Check Windows sign-in settings before retrying.");
      process.stdout.write("Previous Connect sign-in disabled. Finish installation before signing out.\n");
    };
    return start(async pid => {
      try {
        if (windowsSignIn() !== (switching ? undefined : previous)) throw new Error("Sign-in command changed during installation.");
        const live = async () => {
          const state = await readHealth(controlSocketPath());
          if (state?.processId !== pid || state.version !== connectVersion()) throw new Error("The selected process stopped answering.");
        };
        await live();
        if (previous !== line && reg(["add", runKey, "/v", valueName, "/t", "REG_SZ", "/d", line, "/f"]).status !== 0) throw new Error("Sign-in command was not written.");
        if (windowsSignIn() !== line) throw new Error("Sign-in command did not match.");
        await live();
      } catch (error) {
        throw new Error(`Connect started as process ${pid}, but installation could not be confirmed. Check service status and the Windows sign-in command before signing out. Stop the service before retrying.`, { cause: error });
      }
      process.stdout.write("Connect starts when you sign in to Windows.\n");
    }, suspend);
  }
  if (verb === "uninstall") {
    const stopped = await stop();
    if (stopped !== 0) return 1;
    if (windowsSignIn() !== previous || previous && (reg(["delete", runKey, "/v", valueName, "/f"]).status !== 0 || windowsSignIn() !== undefined)) { console.error("Windows did not confirm removal of the sign-in command."); return 1; }
    process.stdout.write("Connect no longer starts at sign in. Connect's data is kept.\n");
    return stopped;
  }
  return 2;
};
