/*
 * Connect as a detached background program, with no service manager: on Windows, and on Linux where
 * there is no systemd user manager, such as a container or a microVM guest. start runs connectd in
 * its own session with its output in the service logs and waits until it answers; stop ends it.
 */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { isSea } from "node:sea";
import { controlEndpoint, controlSocketPath, readHealth } from "../control/control-client.js";
import { dataDirectory } from "../persistence/owner-database.js";
import { connectVersion } from "../host/runtime-identity.js";
import { ownerLockIsHeld } from "../lifecycle/owner-lock.js";
import { checkServiceLogs } from "../lifecycle/data-directory.js";
import { serviceLogDirectory } from "../lifecycle/connect-environment.js";

/** The daemon program: the packaged connectd, or Node with the daemon script in a source checkout. */
export const daemon = (): string[] => isSea() ? [process.execPath] : [process.execPath, "--jitless", "--disable-sigusr1", process.argv[1]!];

/** The files a placed Connect runs from in its data folder: the same ones the desktop app's service runs. */
export interface PlacedRuntime { readonly sidecar: string; readonly conductor: string; readonly version: string; readonly piExtension: string }
let placeRuntime: (() => Promise<PlacedRuntime>) | undefined;
/**
 * connectd on Linux sets this. A harness runs Connect's installed program from the data folder for its
 * pass, so a detached Connect copies its files there first and runs from there, as the service does.
 */
export const placeDetachedRuntimeWith = (place: () => Promise<PlacedRuntime>): void => { placeRuntime = place; };

const tail = (path: string): string => { try { return readFileSync(path, "utf8").slice(-4000); } catch { return ""; } };
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
/**
 * Windows hands a child every handle its parent may pass on, and libuv starts each child that way.
 * A connectd run from a shell that captures output can hold that shell's pipe without knowing it,
 * so a Connect started directly would keep the shell waiting for as long as it runs. The packaged
 * connectd-runner beside connectd starts it with its three standard handles and nothing else.
 */
const windowsStarter = (): string | undefined => {
  const starter = process.platform === "win32" && isSea() ? join(dirname(process.execPath), "connectd-runner.exe") : undefined;
  return starter !== undefined && existsSync(starter) ? starter : undefined;
};

export const startDetached = async (register?: (pid: number) => Promise<void>, beforeStart?: () => void): Promise<number> => {
  const current = await readHealth(controlSocketPath());
  if (current !== undefined) {
    if (register || current.version !== connectVersion()) { console.error("Stop the running Connect service before installing or switching versions."); return 1; }
    process.stdout.write("Connect is already running.\n"); return 0;
  }
  const data = dataDirectory();
  if (ownerLockIsHeld(data)) { console.error("Another Connect process still owns this data folder."); return 1; }
  const logDirectory = serviceLogDirectory(data);
  // The caller holds the lifecycle lock, which placing the files needs.
  const placed = await placeRuntime?.();
  // With no window, the daemon always takes the owner's --confirm from the command line.
  const [program, ...args] = placed === undefined ? daemon() : [placed.sidecar];
  const runtime = placed === undefined ? {} : { ENCLAVIS_CONNECT_SIDECAR: placed.sidecar, ENCLAVIS_CONNECT_CONDUCTOR_RUNTIME_DIR: placed.conductor, ENCLAVIS_CONNECT_RUNTIME_VERSION: placed.version, ENCLAVIS_CONNECT_PI_EXTENSION: placed.piExtension };
  const logs: number[] = [];
  let pid: number | undefined;
  let running = (): boolean => false;
  try {
    checkServiceLogs(data);
    mkdirSync(logDirectory, { recursive: true, mode: 0o700 });
    for (const name of ["connectd.log", "connectd.error.log"]) logs.push(openSync(join(logDirectory, name), "a", 0o600));
    beforeStart?.();
    const env = { ...process.env, ...runtime, ENCLAVIS_CONNECT_HEADLESS: "on", ENCLAVIS_CONNECT_DATA_DIR: data };
    const starter = windowsStarter();
    if (starter === undefined) {
      const child = spawn(program!, args, { detached: true, windowsHide: true, stdio: ["ignore", logs[0]!, logs[1]!], env });
      let failed = false;
      child.once("error", () => { failed = true; });
      child.unref();
      pid = child.pid;
      running = () => !failed && child.exitCode === null;
    } else {
      // The starter writes the new process id to descriptor 3 and exits at once.
      const started = spawnSync(starter, ["detach", program!, ...args], { windowsHide: true, stdio: ["ignore", logs[0]!, logs[1]!, "pipe"], env, encoding: "utf8", timeout: 30_000 });
      const said = String(started.output?.[3] ?? "").trim();
      if (started.status === 0 && /^\d+$/.test(said)) { const id = Number(said); pid = id; running = () => alive(id); }
    }
  } finally { for (const fd of logs) closeSync(fd); }
  for (const end = Date.now() + 60_000; running() && Date.now() < end; await new Promise((done) => setTimeout(done, 250))) {
    const health = await readHealth(controlSocketPath());
    if (health === undefined) continue;
    if (health.processId !== pid || health.version !== connectVersion()) { console.error("A different Connect service answered. Check service status before retrying."); return 1; }
    if (register) await register(health.processId);
    process.stdout.write("Connect is running.\n"); return 0;
  }
  // A failed start leaves no copy behind to hold the data folder against the next one. A connectd
  // that never answered can be stuck where SIGTERM never runs, so it ends with SIGKILL.
  if (running()) process.kill(pid!, "SIGKILL");
  const errorLog = join(logDirectory, "connectd.error.log");
  console.error(`Connect could not confirm startup. The end of ${errorLog}:\n${tail(errorLog)}\nThe end of ${join(logDirectory, "connectd.log")}:\n${tail(join(logDirectory, "connectd.log"))}`);
  return 1;
};

/**
 * Stop asks the running Connect over its owner socket or pipe. The process id health reports can name
 * nothing here, as in another process namespace, so SIGTERM to it is only the fallback when the ask fails.
 */
export const stopDetached = async (): Promise<number> => {
  const health = await readHealth(controlSocketPath());
  if (health === undefined) {
    if (ownerLockIsHeld(dataDirectory())) { console.error("Connect still owns this data folder and did not answer."); return 1; }
    process.stdout.write("Connect is not running.\n"); return 0;
  }
  const accepted = await new Promise<boolean>((done) => {
    const asked = request({ socketPath: controlEndpoint(controlSocketPath()), path: "/v1/control/stop", method: "POST", headers: { host: "connectd" }, agent: false }, (res) => {
      done(res.statusCode === 202); res.on("error", () => undefined); res.resume();
    });
    const deadline = setTimeout(() => { asked.destroy(); done(false); }, 5_000);
    asked.once("close", () => { clearTimeout(deadline); done(false); });
    asked.on("error", () => done(false)); asked.end();
  });
  if (!accepted && process.platform !== "win32") { try { process.kill(health.processId, "SIGTERM"); } catch { /* the wait below reports it */ } }
  for (const end = Date.now() + 60_000; Date.now() < end; await new Promise((done) => setTimeout(done, 250))) {
    if (await readHealth(controlSocketPath()) === undefined && !ownerLockIsHeld(dataDirectory())) { process.stdout.write("Connect stopped.\n"); return 0; }
  }
  console.error("Connect did not stop in time.");
  return 1;
};

export const statusDetached = async (): Promise<number> => {
  const health = await readHealth(controlSocketPath());
  process.stdout.write(health === undefined ? "Connect is not running.\n" : `Connect ${health.version} is running as process ${health.processId}.\n`);
  return 0;
};
