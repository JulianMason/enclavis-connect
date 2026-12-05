import { accessSync, appendFileSync, closeSync, constants as fsConstants, existsSync, openSync, readSync, statSync, utimesSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { runOwnedCommand } from "../../../scripts/bounded-io.mjs";

/**
 * Why the window cannot reach the service, read from launchd, the socket and the logs.
 * Only reads, except one line in the error log when the cause changes.
 */
export type ServiceCause =
  | "answering" | "version_mismatch" | "starting" | "not_answering" | "socket_refused"
  | "crashed" | "stopped" | "keychain_failed" | "data_unreadable" | "start_failed";

export interface ServiceDiagnosisV1 { readonly schema: "ConnectServiceDiagnosisV1"; readonly cause: ServiceCause }

/**
 * `printService` gives the launchd record of the service, or nothing when it is not loaded.
 * `installedIsPackaged` says whether the installed service is this app's own build.
 */
/** `logs` is the folder of the service logs: the data folder on a Mac, the state folder on Linux. */
interface DiagnoseInput { readonly data: string; readonly logs: string; readonly socket: string; readonly printService: () => Promise<string>; readonly version: string; readonly installedIsPackaged: () => boolean }

/** A process this young that does not answer yet is still starting. */
const startingForMs = 60_000;
const tailBytes = 16 * 1024;

const tail = (path: string): string => {
  try {
    const size = statSync(path).size; const length = Math.min(size, tailBytes); const buffer = Buffer.alloc(length);
    const descriptor = openSync(path, "r");
    try { readSync(descriptor, buffer, 0, length, size - length); } finally { closeSync(descriptor); }
    return buffer.toString("utf8");
  } catch { return ""; }
};
const modified = (path: string): number => { try { return statSync(path).mtimeMs; } catch { return 0; } };

type Health = { readonly version: string } | { readonly error: string };
const health = (socket: string): Promise<Health> => new Promise((resolve) => {
  const asked = request({ socketPath: socket, path: "/v1/health", method: "GET", timeout: 2_000 }, (response) => {
    let body = ""; response.setEncoding("utf8");
    response.on("data", (chunk: string) => { body += chunk; if (body.length > 4096) asked.destroy(); });
    response.on("end", () => { try { const value = JSON.parse(body) as { version?: unknown }; resolve(typeof value.version === "string" ? { version: value.version } : { error: "invalid" }); } catch { resolve({ error: "invalid" }); } });
  });
  asked.on("timeout", () => { asked.destroy(); resolve({ error: "timeout" }); });
  asked.on("error", (error: NodeJS.ErrnoException) => resolve({ error: error.code ?? "error" }));
  asked.end();
});

/** `ps` gives the age as [[dd-]hh:]mm:ss. */
const ageMs = (elapsed: string): number | undefined => {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(elapsed.trim());
  if (match === null) return undefined;
  const [, days = "0", hours = "0", minutes, seconds] = match;
  return (((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000;
};

const read = async (file: string, args: readonly string[]): Promise<string> => {
  try { return await runOwnedCommand(file, [...args], { timeoutMs: 3_000, gracefulMs: 300, hardMs: 300, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], label: `service diagnosis ${file}` }) as string; }
  catch { return ""; }
};

/** Why the last start stopped, from the line the daemon wrote when it did not start. */
const startFailure = (errorLog: string): ServiceCause => {
  const said = errorLog.slice(errorLog.lastIndexOf("connectd did not start")).toLowerCase();
  if (/keychain|secitem|errsec|security framework/.test(said)) return "keychain_failed";
  if (/eacces|eperm|permission denied|operation not permitted/.test(said)) return "data_unreadable";
  return "start_failed";
};

const decide = async ({ data, logs, socket, printService, version, installedIsPackaged }: DiagnoseInput): Promise<{ readonly cause: ServiceCause; readonly detail: string }> => {
  if (existsSync(data)) {
    try { accessSync(data, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK); }
    catch (error) { return { cause: "data_unreadable", detail: `data folder ${(error as NodeJS.ErrnoException).code ?? "unreadable"}` }; }
  }
  const answer = await health(socket);
  if ("version" in answer) return answer.version === version ? { cause: "answering", detail: `service ${answer.version}` } : { cause: "version_mismatch", detail: `service ${answer.version}, app ${version}` };
  const printed = await printService();
  if (printed.length === 0) return { cause: "stopped", detail: "service not loaded" };
  const field = (name: string): string | undefined => new RegExp(`^\\t${name} = (.+)$`, "m").exec(printed)?.[1]?.trim();
  const state = field("state"); const pid = field("pid"); const signal = field("last terminating signal"); const exit = field("last exit code");
  if (pid !== undefined) {
    const age = ageMs(await read("ps", ["-o", "etime=", "-p", pid]));
    const detail = `pid ${pid}, age ${age === undefined ? "unknown" : `${Math.round(age / 1000)}s`}, socket ${answer.error}`;
    // Refused means this user may not use the socket. No listener on it is a service that does not answer.
    if (answer.error === "EACCES" || answer.error === "EPERM") return { cause: "socket_refused", detail };
    // A service from another build answers, but not in this build's form.
    if (answer.error === "invalid" && !installedIsPackaged()) return { cause: "version_mismatch", detail: `${detail}, service from another build` };
    return { cause: age !== undefined && age < startingForMs ? "starting" : "not_answering", detail };
  }
  if (state === "spawn scheduled" || signal !== undefined || exit !== undefined && exit !== "0" && exit !== "(never exited)") return { cause: "crashed", detail: `state ${state ?? "unknown"}, signal ${signal ?? "none"}, exit ${exit ?? "none"}` };
  const errorPath = join(logs, "connectd.error.log"); const errorLog = tail(errorPath);
  // A clean stop writes its last line to the output log. A failed start writes to the error log last.
  if (errorLog.includes("connectd did not start") && modified(errorPath) >= modified(join(logs, "connectd.log"))) return { cause: startFailure(errorLog), detail: errorLog.slice(errorLog.lastIndexOf("connectd did not start")).split("\n")[0]!.slice(0, 400) };
  return { cause: "stopped", detail: `state ${state ?? "unknown"}, exit ${exit ?? "none"}` };
};

export const diagnoseService = async (input: DiagnoseInput): Promise<ServiceDiagnosisV1> => {
  const { cause, detail } = await decide(input);
  // The window shows a short code. The raw detail goes to the log, once for each new cause.
  if (cause !== "answering" && cause !== "data_unreadable") {
    const errorPath = join(input.logs, "connectd.error.log");
    const last = [...tail(errorPath).matchAll(/\{"event":"service_diagnosis","cause":"([a-z_]+)"/g)].at(-1)?.[1];
    if (last !== cause && existsSync(input.data)) {
      try {
        // The note keeps the log's time, so it never reads as a newer start failure.
        const before = existsSync(errorPath) ? statSync(errorPath) : undefined;
        appendFileSync(errorPath, `${new Date().toISOString()} ${JSON.stringify({ event: "service_diagnosis", cause, detail })}\n`);
        if (before !== undefined) utimesSync(errorPath, before.atime, before.mtime);
      } catch { /* the window still gets the cause */ }
    }
  }
  return { schema: "ConnectServiceDiagnosisV1", cause };
};
