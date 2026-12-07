/*
 * What an owner needs on a box with no window: any control action from the command line, the end of
 * a sign in whose page was opened on another computer, and a systemd user service.
 */
import { execFile } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { isSea } from "node:sea";
import { promisify } from "node:util";
import { controlCommandOperations, controlSocketPath, requestControl, type ControlCommandOperation } from "../control/control-client.js";
import { otherServerText } from "../credentials/oauth-callback-server.js";
import { connectEnvironment, serviceLogDirectory } from "../lifecycle/connect-environment.js";
import { dataDirectory } from "../persistence/owner-database.js";

export const said = (error: unknown): string => {
  const text = error instanceof Error ? error.message : String(error);
  if (text.includes("connect_window_required")) return "This needs the Connect window. On a headless Connect, run it again with --confirm to do it from here.";
  return /"message":"((?:[^"\\]|\\.)*)"/.exec(text)?.[1] ?? text;
};

/** enclavis-connect control <action> <query|prepare|commit|resume|cancel|retry> [input as JSON] [--confirm]. An approval is invocations.resume resume. */
export const runControlCommand = async (args: readonly string[]): Promise<number> => {
  const confirm = args.includes("--confirm");
  const [actionId, operation, input = "{}"] = args.filter((arg) => arg !== "--confirm");
  if (actionId === undefined || !controlCommandOperations.includes(operation as ControlCommandOperation)) { console.error(`Usage: enclavis-connect control <action> <${controlCommandOperations.join("|")}> [input as JSON] [--confirm]`); return 2; }
  let value: object;
  try { value = JSON.parse(input) as object; } catch { console.error("The input is not JSON."); return 2; }
  try { process.stdout.write(`${JSON.stringify(await requestControl(actionId, operation as ControlCommandOperation, value, undefined, undefined, confirm), null, 2)}\n`); return 0; } catch (error) { console.error(said(error)); return 1; }
};

/**
 * enclavis-connect sign-in finish <address>: the owner opened the sign in page on another computer,
 * which then tried to open a localhost address there. Pasting that address here delivers it to this
 * box's own sign in listener, which checks it exactly as if the browser had come here.
 */
export const runSignInCommand = async (args: readonly string[]): Promise<number> => {
  let address: URL | undefined;
  try { address = args[0] === "finish" && args[1] !== undefined ? new URL(args[1]) : undefined; } catch { address = undefined; }
  if (address === undefined || address.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(address.hostname) || address.port === "") { console.error("Usage: enclavis-connect sign-in finish <the localhost address the sign in page opened>"); return 2; }
  const status = await new Promise<number>((resolve) => {
    const asked = request({ host: "127.0.0.1", port: Number(address.port), path: `${address.pathname}${address.search}`, method: "GET", headers: { host: `localhost:${address.port}` }, timeout: 30_000 }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode ?? 0)); });
    asked.on("error", () => resolve(0)); asked.on("timeout", () => asked.destroy());
    asked.end();
  });
  if (status === 200) { process.stdout.write("Signed in.\n"); return 0; }
  console.error(status === 0 ? "Connect is not waiting for this sign in. Start the sign in again." : status === 202 ? "The provider has not finished yet. Try again in a moment." : status === 403 ? otherServerText : "The sign in was not completed. Start it again.");
  return 1;
};

export const unitName = "enclavis-connect.service";
export const unitPath = (): string => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user", unitName);
const quoted = (value: string): string => {
  if (/[\r\n]/.test(value)) throw new Error("A setting for the service has a line break.");
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"").replace(/%/g, "%%")}"`;
};
/** The settings this command was given travel into the unit, except the telemetry headers, which carry a secret. */
const carried = ["ENCLAVIS_CONNECT_HEADLESS", "ENCLAVIS_CONNECT_HARNESS_PORT", "ENCLAVIS_CONNECT_API_PORT", "ENCLAVIS_CONNECT_DATABASE", "OTEL_EXPORTER_OTLP_ENDPOINT", "XDG_DATA_HOME", "XDG_STATE_HOME"];
const logFile = (name: string): string => {
  const path = join(serviceLogDirectory(dataDirectory()), name);
  if (/[\r\n]/.test(path)) throw new Error("A setting for the service has a line break.");
  return path.replace(/%/g, "%%");
};
/** The service files the desktop app keeps in its data folder, so the service never runs from where the app was opened. */
export interface ServiceRuntime { readonly sidecar: string; readonly conductor: string; readonly version: string; readonly piExtension: string; readonly window: string }
export const systemdUnit = (runtime?: ServiceRuntime): string => {
  const start = runtime !== undefined ? [runtime.sidecar] : isSea() ? [process.execPath] : [process.execPath, "--jitless", "--disable-sigusr1", process.argv[1]!];
  // The service command is the headless choice; the desktop app's service names its window for the seat check instead.
  const placed = runtime === undefined ? [["ENCLAVIS_CONNECT_HEADLESS", "on"]] : [["ENCLAVIS_CONNECT_WINDOW_PATH", runtime.window], ["ENCLAVIS_CONNECT_SIDECAR", runtime.sidecar], ["ENCLAVIS_CONNECT_CONDUCTOR_RUNTIME_DIR", runtime.conductor], ["ENCLAVIS_CONNECT_RUNTIME_VERSION", runtime.version], ["ENCLAVIS_CONNECT_PI_EXTENSION", runtime.piExtension]];
  // The data folder and socket this command uses, so the service listens where this command line looks.
  const environment = [["ENCLAVIS_CONNECT_DATA_DIR", dataDirectory()], ["ENCLAVIS_CONNECT_SOCKET", controlSocketPath()], ...placed, ...carried.flatMap((name) => process.env[name] === undefined || runtime === undefined && name === "ENCLAVIS_CONNECT_HEADLESS" ? [] : [[name, process.env[name]!]])];
  return [
    "[Unit]", "Description=Enclavis Connect", "After=network-online.target", "",
    "[Service]", `ExecStart=${start.map(quoted).join(" ")}`, ...environment.map(([name, value]) => `Environment=${quoted(`${name}=${value}`)}`),
    // The same two logs a Mac keeps, so recent errors and the log trim read them. systemd takes the rest of the line as the path.
    `StandardOutput=append:${logFile("connectd.log")}`, `StandardError=append:${logFile("connectd.error.log")}`,
    "Restart=on-failure", "UMask=0077", "NoNewPrivileges=yes",
    // Seccomp settings work in a user service. The namespace ones (ProtectSystem, PrivateTmp, ProtectHome)
    // need unprivileged user namespaces, which many hosts turn off, so the service would not start there.
    // MemoryDenyWriteExecute and RestrictNamespaces would break the coding tools Connect starts.
    "LockPersonality=yes", "RestrictRealtime=yes", "RestrictSUIDSGID=yes", "SystemCallArchitectures=native", "",
    "[Install]", "WantedBy=default.target", "",
  ].join("\n");
};

export const systemctl = async (...args: string[]): Promise<string> => {
  try { return (await promisify(execFile)("systemctl", ["--user", ...args], { timeout: 30_000, encoding: "utf8" })).stdout; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("systemctl was not found. Connect runs as a systemd user service only where systemd is.");
    throw new Error(`systemctl ${args.join(" ")} did not succeed.`);
  }
};

/** enclavis-connect service unit|install|start|stop|restart|status|uninstall: Connect as a systemd user service. */
export const runSystemdService = async (verb: string): Promise<number> => {
  try {
    if (verb === "unit") { process.stdout.write(systemdUnit()); return 0; }
    if (verb === "install") {
      if (!connectEnvironment.noMacDesktop()) { console.error("On a Mac with its window Connect runs as a launch agent: use enclavis-connect install."); return 1; }
      mkdirSync(join(unitPath(), ".."), { recursive: true, mode: 0o700 });
      // systemd makes the log files but not their folder.
      mkdirSync(serviceLogDirectory(dataDirectory()), { recursive: true, mode: 0o700 });
      writeFileSync(unitPath(), systemdUnit(), { mode: 0o600 });
      process.stdout.write(`The service is written at ${unitPath()}.\n`);
      await systemctl("daemon-reload");
      await systemctl("enable", "--now", unitName);
      process.stdout.write("Connect runs as a systemd user service. To keep it running after you log out, run: loginctl enable-linger\n");
      return 0;
    }
    if (verb === "uninstall") {
      await systemctl("disable", "--now", unitName).catch(() => "");
      rmSync(unitPath(), { force: true });
      await systemctl("daemon-reload");
      process.stdout.write("The service is removed. Connect's data is kept.\n");
      return 0;
    }
    process.stdout.write(await systemctl(verb, unitName));
    return 0;
  } catch (error) { console.error(error instanceof Error ? error.message : "The service command failed."); return 1; }
};
