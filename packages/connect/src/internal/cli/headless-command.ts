/*
 * What an owner needs on a box with no window: any control action from the command line, the end of
 * a sign in whose page was opened on another computer, and a systemd user service.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { controlCommandOperations, controlSocketPath, readHealth, requestControl, requestStatus, type ControlCommandOperation } from "../control/control-client.js";
import { connectVersion } from "../host/runtime-identity.js";
import { waitingReply } from "../control/waiting-items.js";
import type { RepairProgressV1, RepairStepEventV1, RepairStepV1, WaitingDecisionV1 } from "../../contracts/types.js";
import { otherServerText } from "../credentials/oauth-callback-server.js";
import { connectEnvironment, serviceLogDirectory } from "../lifecycle/connect-environment.js";
import { dataDirectory, databasePath, storedSchemaVersion } from "../persistence/owner-database.js";
import { latestSchemaVersion } from "../persistence/migrations.js";
import { checkControlSocket, checkServiceLogs, ensureOwnedDataDirectory } from "../lifecycle/data-directory.js";
import { withLifecycleLock } from "../lifecycle/owner-lock.js";
import { daemon, startDetached, statusDetached, stopDetached } from "./detached-service.js";

export const said = (error: unknown): string => {
  const text = error instanceof Error ? error.message : String(error);
  if (text.includes("connect_window_required")) return "This needs the Connect window. On a headless Connect, run it again with --confirm to do it from here.";
  return /"message":"((?:[^"\\]|\\.)*)"/.exec(text)?.[1] ?? text;
};

const repairStepNames: Record<RepairStepV1, string> = {
  copy: "Keep a copy of your settings",
  write: "Write the Connect settings",
  start: "Start a test copy of the harness",
  model: "Test a model reply",
  tool: "Test that the harness can use Connect tools",
  check: "Check the settings file once more",
  restore: "Put your settings back",
};
const repairStepOrder: readonly RepairStepV1[] = ["copy", "write", "start", "model", "tool", "check"];
const stateWords: Record<RepairStepEventV1["state"], string> = { started: "working", done: "done", failed: "failed", skipped: "skipped" };

/** A repair's steps as a person reads them: each step's latest state, the files written, and how it ended. */
export const repairProgressText = (progress: RepairProgressV1): string => {
  const latest = new Map<RepairStepV1, RepairStepEventV1>();
  for (const event of progress.events) latest.set(event.step, event);
  const lines = [...repairStepOrder, "restore" as const].flatMap((step) => {
    const event = latest.get(step);
    if (event === undefined) return [];
    const number = repairStepOrder.indexOf(step);
    return [
      `${number < 0 ? "" : `${String(number + 1)}. `}${repairStepNames[step]}: ${stateWords[event.state]}.${event.say === undefined ? "" : ` ${event.say}`}`,
      ...(event.files ?? []).map((file) => `   ${file.path}: ${String(file.added)} added, ${String(file.removed)} removed${file.fresh ? ", new file" : ""}.`),
    ];
  });
  const failed = repairStepOrder.find((step) => latest.get(step)?.state === "failed");
  const putBack = latest.get("restore")?.state === "done";
  const finished = repairStepOrder.filter((step) => latest.get(step)?.state === "done" || latest.get(step)?.state === "skipped").length;
  const end = !progress.ended ? (progress.events.length === 0 ? "This repair has not started yet, or Connect restarted since it ran." : "Still working. Run this again to see the next steps.")
    : failed !== undefined ? `Stopped at step ${String(repairStepOrder.indexOf(failed) + 1)}.${putBack ? " Your settings are back as they were." : ""}`
    : finished === repairStepOrder.length ? `Repaired. ${String(finished)} of ${String(repairStepOrder.length)} steps done.` : "Stopped.";
  const doctor = progress.doctor;
  const said = doctor === undefined ? undefined
    : doctor.state === "thinking" ? "Connect is asking your model how to fix this. Run this again to see its answer."
    : doctor.state === "proposed" ? [`Your model proposes a fix: ${doctor.fix === "new_pass" ? "give the harness a new pass" : "repair the harness again"}.`, doctor.why, "Connect makes the fix only when you confirm it."].filter(Boolean).join(" ")
    : doctor.why;
  return [...lines, end, ...(said === undefined ? [] : [said])].join("\n");
};

/** enclavis-connect control <action> [query|prepare|commit|resume|cancel|retry] [input as JSON] [--confirm] [--json]. The operation defaults to query. An approval is invocations.resume resume. */
export const runControlCommand = async (args: readonly string[]): Promise<number> => {
  const confirm = args.includes("--confirm");
  const json = args.includes("--json");
  const [actionId, operation = "query", input = "{}"] = args.filter((arg) => arg !== "--confirm" && arg !== "--json");
  if (actionId === undefined || !controlCommandOperations.includes(operation as ControlCommandOperation)) { console.error(`Usage: enclavis-connect control <action> [${controlCommandOperations.join("|")}] [input as JSON] [--confirm] [--json]`); return 2; }
  let value: object;
  try { value = JSON.parse(input) as object; } catch { console.error("The input is not JSON."); return 2; }
  try {
    const answer = await requestControl(actionId, operation as ControlCommandOperation, value, undefined, undefined, confirm);
    // A repair's progress is for a person; every other answer, and this one with --json, stays JSON for scripts.
    const progress = actionId === "agents.progress" && !json ? answer as RepairProgressV1 : undefined;
    process.stdout.write(`${progress?.schema === "RepairProgressV1" ? repairProgressText(progress) : JSON.stringify(answer, null, 2)}\n`);
    return 0;
  } catch (error) { console.error(said(error)); return 1; }
};

/** enclavis-connect waiting [reply <id> <once|always|deny>] [--confirm]: what waits for you, and one answer to it, as the phone gives it. */
export const runWaitingCommand = async (args: readonly string[]): Promise<number> => {
  const [verb, id, decision] = args.filter((arg) => arg !== "--confirm");
  if (!(verb === undefined || verb === "reply" && id !== undefined && (decision === "once" || decision === "always" || decision === "deny"))) { console.error("Usage: enclavis-connect waiting [reply <id> <once|always|deny>] [--confirm]"); return 2; }
  try {
    const waiting = (await requestStatus()).waiting ?? [];
    if (verb === undefined) { process.stdout.write(`${JSON.stringify(waiting, null, 2)}\n`); return 0; }
    const reply = waitingReply(waiting, id!, decision as WaitingDecisionV1);
    if ("refused" in reply) { console.error(reply.refused === "not_waiting" ? "Nothing with that id waits for you now." : "That answer is not offered for this one."); return 1; }
    process.stdout.write(`${JSON.stringify(await requestControl(reply.actionId, reply.operation, reply.input, undefined, undefined, args.includes("--confirm")), null, 2)}\n`);
    return 0;
  } catch (error) { console.error(said(error)); return 1; }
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
const carried = ["ENCLAVIS_CONNECT_HARNESS_PORT", "ENCLAVIS_CONNECT_API_PORT", "ENCLAVIS_CONNECT_DATABASE", "ENCLAVIS_CONNECT_CREDENTIAL_KEY_FILE", "OTEL_EXPORTER_OTLP_ENDPOINT", "XDG_DATA_HOME", "XDG_STATE_HOME"];
const logFile = (name: string): string => {
  const path = join(serviceLogDirectory(dataDirectory()), name);
  if (/[\r\n]/.test(path)) throw new Error("A setting for the service has a line break.");
  return path.replace(/%/g, "%%");
};
/** The service files the desktop app keeps in its data folder, so the service never runs from where the app was opened. */
export interface ServiceRuntime { readonly sidecar: string; readonly conductor: string; readonly version: string; readonly piExtension: string; readonly window: string }
export const systemdUnit = (runtime?: ServiceRuntime): string => {
  const keyFile = connectEnvironment.credentialKeyFile();
  if (keyFile !== undefined && !isAbsolute(keyFile)) throw new Error("Use an absolute path for the service credential key file.");
  if (![unitPath(), databasePath(), controlSocketPath(), serviceLogDirectory(dataDirectory())].every(isAbsolute)) throw new Error("Use absolute service, database, socket and log paths for systemd.");
  const start = runtime !== undefined ? [runtime.sidecar] : daemon();
  // The service command is the headless choice; the desktop app's service names its window for the seat check instead.
  const placed = runtime === undefined ? [["ENCLAVIS_CONNECT_HEADLESS", "on"]] : [["ENCLAVIS_CONNECT_HEADLESS", "off"], ["ENCLAVIS_CONNECT_WINDOW_PATH", runtime.window], ["ENCLAVIS_CONNECT_SIDECAR", runtime.sidecar], ["ENCLAVIS_CONNECT_CONDUCTOR_RUNTIME_DIR", runtime.conductor], ["ENCLAVIS_CONNECT_RUNTIME_VERSION", runtime.version], ["ENCLAVIS_CONNECT_PI_EXTENSION", runtime.piExtension]];
  // The data folder and socket this command uses, so the service listens where this command line looks.
  const environment = [["ENCLAVIS_CONNECT_DATA_DIR", dataDirectory()], ["ENCLAVIS_CONNECT_SOCKET", controlSocketPath()], ...placed, ...carried.flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]!]])];
  return [
    "[Unit]", "Description=Enclavis Connect", "After=network-online.target", "",
    "[Service]", `ExecStart=${start.map(value => quoted(value).replaceAll("$", "$$$$")).join(" ")}`, ...environment.map(([name, value]) => `Environment=${quoted(`${name}=${value}`)}`),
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
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("systemctl was not found. Without systemd, enclavis-connect service start and stop run Connect as a background program.");
    throw new Error(`systemctl ${args.join(" ")} did not succeed.`);
  }
};

const enabledState = async (): Promise<string | undefined> => {
  const rows = await systemctl("list-unit-files", "--no-legend", "--no-pager", "--plain");
  return rows.split("\n").map(line => line.trim().split(/\s+/)).find(([name]) => name === unitName)?.[1];
};

/** Only act on the registration for this user, folder and socket. Stop stays available during recovery. */
export const ownedUnit = (stopping = false): string | undefined => {
  const path = unitPath();
  if (!stopping && lstatSync(`${path}.previous`, { throwIfNoEntry: false })) throw new Error(`Check the earlier installation and ${path}.previous before retrying.`);
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return undefined;
  if (!file.isFile() || !stopping && file.nlink !== 1 || file.size > 1_048_576 || file.uid !== process.getuid?.()) throw new Error("Check the existing Connect user service file.");
  const text = readFileSync(path, "utf8");
  if (!text.startsWith("[Unit]\nDescription=Enclavis Connect\n") || !text.includes('\nExecStart="/') ||
      !text.includes(`\nEnvironment=${quoted(`ENCLAVIS_CONNECT_DATA_DIR=${dataDirectory()}`)}\n`) ||
      !text.includes(`\nEnvironment=${quoted(`ENCLAVIS_CONNECT_SOCKET=${controlSocketPath()}`)}\n`)) throw new Error("The registered Connect service does not match this data directory and socket.");
  return text;
};

const waitForUnit = async (version: string, desired: string): Promise<void> => {
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    const health = await readHealth(controlSocketPath());
    if (health?.version === version && health.processId > 0 && health.processId === Number(await systemctl("show", "--property=MainPID", "--value", unitName))) {
      if (ownedUnit(true) !== desired || (await systemctl("show", "--property=FragmentPath", "--value", unitName)).trim() !== unitPath()) throw new Error("The active service is not the expected Connect user unit.");
      return;
    }
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error("The selected Connect service did not answer in time.");
};

export const removeSystemdUnit = async (): Promise<void> => {
  const text = ownedUnit();
  if (text === undefined) {
    if (await enabledState() !== undefined || await readHealth(controlSocketPath())) throw new Error("No matching Connect unit for the remaining registration or running service.");
    await systemctl("daemon-reload");
    return;
  }
  const file = lstatSync(unitPath());
  await systemctl("disable", "--now", unitName);
  if (await readHealth(controlSocketPath())) throw new Error("Connect still answers after the service stopped. Check the running service before removing it.");
  if (ownedUnit() !== text || lstatSync(unitPath()).ino !== file.ino) throw new Error("The Connect unit changed during removal.");
  rmSync(unitPath());
  await systemctl("daemon-reload");
  if (await enabledState() !== undefined) throw new Error("Check the remaining Connect registration.");
};

/** Both service modes share a name. Check it before touching desktop runtime files too. */
export const checkSystemdRegistration = (desired: string): string | undefined => {
  const previous = ownedUnit();
  if (previous !== undefined) {
    if (previous.includes('Environment="ENCLAVIS_CONNECT_WINDOW_PATH=') !== desired.includes('Environment="ENCLAVIS_CONNECT_WINDOW_PATH=')) throw new Error("Uninstall the existing user service before changing between desktop and headless mode.");
    for (const name of ["DATA_DIR", "SOCKET", "DATABASE", "CREDENTIAL_KEY_FILE"]) {
      const setting = (text: string) => text.split("\n").filter(line => line.startsWith(`Environment="ENCLAVIS_CONNECT_${name}=`)).join("\n");
      if (setting(previous) !== setting(desired)) throw new Error(`Use the existing ENCLAVIS_CONNECT_${name} setting before reinstalling Connect.`);
    }
  }
  return previous;
};

export const activateSystemd = async (desired: string, version: string, restart: boolean): Promise<void> => {
  const path = unitPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  mkdirSync(serviceLogDirectory(dataDirectory()), { recursive: true, mode: 0o700 });
  const stat = lstatSync(path, { throwIfNoEntry: false });
  const previous = checkSystemdRegistration(desired);
  const changed = previous !== desired;
  const write = (text: string): void => {
    const tmp = `${path}.${randomUUID()}`;
    try {
      writeFileSync(tmp, text, { mode: 0o600, flag: "wx", flush: true });
      if (!stat) linkSync(tmp, path);
      else {
        if (lstatSync(path).ino !== stat.ino || readFileSync(path, "utf8") !== previous) throw new Error("The existing Connect unit changed during installation.");
        renameSync(tmp, path);
      }
    }
    finally { rmSync(tmp, { force: true }); }
  };
  const state = await enabledState();
  if (stat ? state !== "enabled" && state !== "disabled" : state !== undefined) throw new Error("Check the Connect user service registration before installing.");
  const enabled = state === "enabled";
  const saved = `${path}.previous`;
  if (lstatSync(saved, { throwIfNoEntry: false })) throw new Error(`An earlier install left a backup at ${saved}. Check the service before retrying.`);
  if (changed && stat) linkSync(path, saved);
  if (changed) {
    try { write(desired); }
    catch (error) { if (stat && lstatSync(saved).ino === stat.ino && lstatSync(path).ino === stat.ino) rmSync(saved); throw error; }
  }
  let starting = false;
  try {
    await systemctl("daemon-reload");
    if (!enabled) await systemctl("enable", unitName);
    starting = true;
    await systemctl(restart || changed ? "restart" : "start", unitName);
    await waitForUnit(version, desired);
    if (await enabledState() !== "enabled") throw new Error("The Connect service did not stay enabled.");
    if (changed && stat) {
      if (lstatSync(saved).ino !== stat.ino || readFileSync(saved, "utf8") !== previous) throw new Error("The saved Connect service file changed.");
      rmSync(saved);
    }
  } catch (error) {
    if (readFileSync(path, "utf8") !== desired) throw new Error("The service file changed during installation. Check it and any .previous copy before retrying.", { cause: error });
    if (!changed && enabled) throw error;
    // Do not open a possibly migrated database in an older runtime automatically.
    if (starting) await systemctl("stop", unitName);
    if (starting || !enabled && await enabledState() === "enabled") await systemctl("disable", unitName);
    if (changed) {
      if (ownedUnit(true) !== desired) throw new Error("Check the changed service file before recovery.", { cause: error });
      if (previous === undefined) rmSync(path);
      else {
        if (lstatSync(saved).ino !== stat?.ino || readFileSync(saved, "utf8") !== previous) throw new Error("Check the saved Connect unit before recovery.", { cause: error });
        renameSync(saved, path);
      }
      await systemctl("daemon-reload");
    }
    throw new Error("Connect activation failed. Check service status and database compatibility before re-enabling or restarting.", { cause: error });
  }
};

/** A downgrade must be refused before it can interrupt a working service. */
export const withServiceChange = async (verb: string, change: () => Promise<number>): Promise<number> => {
  if (verb === "unit" || verb === "status") return change();
  if (verb === "install" || verb === "start") ensureOwnedDataDirectory();
  return withLifecycleLock(async () => {
    if (["install", "start", "restart"].includes(verb)) {
      checkControlSocket();
      checkServiceLogs(dataDirectory());
      if ((storedSchemaVersion(databasePath()) ?? 0) > latestSchemaVersion) throw new Error("This version of Connect cannot read the current database. Use the newer release.");
    }
    return change();
  });
};

/** A systemd user manager answers. A container or a microVM guest often has none, or no systemctl at all. */
const userManager = (): Promise<boolean> => systemctl("show-environment").then(() => true, () => false);

/** Where no systemd user manager answers, Connect runs as a detached program in its own session. */
const changeDetached = async (verb: string): Promise<number> =>
  verb === "status" ? statusDetached() : verb === "stop" ? stopDetached() : verb === "restart" && await stopDetached() !== 0 ? 1 : startDetached();

/** enclavis-connect service unit|install|start|stop|restart|status|uninstall: Connect as a systemd user service, or a detached program with no systemd. */
export const runSystemdService = async (verb: string): Promise<number> => {
  try {
    if (process.platform !== "linux") { console.error("On a Mac use enclavis-connect install to register the background service."); return 1; }
    if (["start", "stop", "restart", "status"].includes(verb) && !await userManager()) return await withServiceChange(verb, () => changeDetached(verb));
    return await withServiceChange(verb, () => changeSystemd(verb));
  } catch (error) { console.error(error instanceof Error ? error.message : "The service command failed."); return 1; }
};

const changeSystemd = async (verb: string): Promise<number> => {
    if (verb === "unit") { process.stdout.write(systemdUnit()); return 0; }
    if (verb === "install") {
      await activateSystemd(systemdUnit(), connectVersion(), true);
      process.stdout.write(`The service is written at ${unitPath()}.\n`);
      process.stdout.write("Connect runs as a systemd user service. To keep it running after you log out, run: loginctl enable-linger\n");
      return 0;
    }
    if (verb === "uninstall") {
      await removeSystemdUnit();
      process.stdout.write("The service is removed. Connect's data is kept.\n");
      return 0;
    }
    const registered = ownedUnit(verb === "stop" || verb === "status");
    if (!registered) throw new Error("No Connect user service is installed for this account.");
    if (verb === "start" || verb === "restart") {
      const identity = (unit: string) => unit.split("\n").filter(line => /^(ExecStart=|Environment="ENCLAVIS_CONNECT_(DATABASE|CREDENTIAL_KEY_FILE|HEADLESS)=)/.test(line)).join("\n");
      if (identity(registered) !== identity(systemdUnit())) throw new Error("Use the registered Connect program and service settings, or install this version first.");
      await systemctl(verb, unitName);
      await waitForUnit(connectVersion(), registered);
    } else {
      process.stdout.write(await systemctl(verb, unitName));
      if (verb === "stop" && await readHealth(controlSocketPath())) throw new Error("Connect is still answering after systemd stopped its unit.");
    }
    return 0;
};
