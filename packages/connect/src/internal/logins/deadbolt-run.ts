import { spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { dataDirectory } from "../persistence/owner-database.js";

/** Where Connect keeps Deadbolt's program and data, inside Connect's own data folder. */
export const loginsRoot = (): string => join(dataDirectory(), "logins");
export const deadboltProgram = (): string => join(loginsRoot(), "deadbolt");

/**
 * Deadbolt's own environment. Every folder it writes is under Connect's data
 * folder, so a person's own Deadbolt, if they have one, is never read or
 * changed. Its daemon socket goes in the temporary folder, whose path stays
 * short enough for a socket. It shows no window and checks for no update.
 */
export const deadboltEnvironment = (): Record<string, string> => ({
  DEADBOLT_HOME: join(loginsRoot(), "home"),
  XDG_CONFIG_HOME: join(loginsRoot(), "config"),
  XDG_STATE_HOME: join(loginsRoot(), "state"),
  XDG_DATA_HOME: join(loginsRoot(), "data"),
  TMPDIR: tmpdir(),
  DEADBOLT_NO_UI: "1",
  DEADBOLT_NO_UPDATE_CHECK: "1",
});

export interface DeadboltOutcome { readonly code: number; readonly stdout: string; readonly stderr: string }

/**
 * Runs the pinned program once with no shell and only the environment given.
 * A secret goes on standard input, never in an argument. The daemon a call
 * starts detaches, so the answer is read when this call itself exits.
 */
export const runDeadbolt = (program: string, args: readonly string[], environment: Record<string, string>, input?: string, timeoutMs = 60_000): Promise<DeadboltOutcome> => new Promise((done) => {
  const child = spawn(program, [...args], { shell: false, cwd: homedir(), stdio: ["pipe", "pipe", "pipe"], env: { PATH: "/usr/bin:/bin", HOME: homedir(), ...environment } });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  const timer = setTimeout(() => child.kill(), timeoutMs);
  child.stdout.on("data", (bytes: Buffer) => out.push(bytes));
  child.stderr.on("data", (bytes: Buffer) => err.push(bytes));
  child.stdin.on("error", () => undefined);
  child.on("error", () => { clearTimeout(timer); done({ code: -1, stdout: "", stderr: "the Logins program did not start" }); });
  child.on("exit", (code, signal) => {
    clearTimeout(timer);
    // Read what is already in the pipes, without waiting on a daemon that holds them.
    setImmediate(() => done({ code: code ?? (signal === null ? -1 : 128), stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }));
  });
  child.stdin.end(input ?? "");
});
