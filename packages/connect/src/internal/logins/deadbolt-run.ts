import { execFile, spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { dataDirectory } from "../persistence/owner-database.js";
import { DEADBOLT_PIN } from "../upstream/deadbolt-pin.js";
import { previousPrograms } from "../upstream/previous-pins.js";
import { fileSha256, parseStdioSource } from "../upstream/stdio-source.js";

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

/**
 * The Logins connection is only the one Connect registered at setup: its own
 * copy of the pinned program, started as `deadbolt mcp`. One made with an
 * earlier pin stays Logins until it moves to this pin. A connection that names
 * another file, other arguments or another digest is an ordinary one.
 */
export const isManagedLogins = (source: string): boolean => {
  const parsed = parseStdioSource(source);
  const digest = DEADBOLT_PIN.file?.binarySha256;
  return parsed !== undefined && digest !== undefined && parsed.command === deadboltProgram() && parsed.args.length === 1 && parsed.args[0] === "mcp" && parsed.script === undefined && [digest, ...previousPrograms("Deadbolt")].includes(parsed.sha256);
};

/** True when the program on disk is still the pinned build. Read again before every run. */
export const deadboltIntact = async (): Promise<boolean> => DEADBOLT_PIN.file !== undefined && await fileSha256(deadboltProgram()).catch(() => undefined) === DEADBOLT_PIN.file.binarySha256;

let settled: Promise<unknown> = Promise.resolve();
/**
 * Runs `step` after every Logins step queued before it: opening the vault for
 * a use, the lock after it, a check of the live vault and a move to a new pin.
 * So no check reads the vault while a lock lands.
 */
export const inTurn = <T>(step: () => Promise<T>): Promise<T> => {
  const done = settled.then(step);
  settled = done.catch(() => undefined);
  return done;
};

export interface DeadboltOutcome { readonly code: number; readonly stdout: string; readonly stderr: string; readonly overflow?: true }
export const CHANGED_PROGRAM = "the Logins program on this computer is not the pinned build, so Connect did not run it";
const errorBytes = 64 * 1024;

/**
 * Runs the pinned program once with no shell and only Deadbolt's own
 * environment, after its digest is checked. A secret goes on standard input,
 * never in an argument. Output past `outputBytes` stops the run, and the
 * outcome says so. The daemon a call starts detaches, so the answer is read
 * when this call itself exits.
 */
export const runDeadbolt = async (args: readonly string[], input?: string, { timeoutMs = 60_000, outputBytes = 1024 * 1024 }: { readonly timeoutMs?: number; readonly outputBytes?: number } = {}): Promise<DeadboltOutcome> => {
  if (!await deadboltIntact()) return { code: -1, stdout: "", stderr: CHANGED_PROGRAM };
  return new Promise((done) => {
    const child = spawn(deadboltProgram(), [...args], { shell: false, cwd: homedir(), stdio: ["pipe", "pipe", "pipe"], env: { PATH: "/usr/bin:/bin", HOME: homedir(), ...deadboltEnvironment() } });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outSize = 0;
    let errSize = 0;
    let overflow = false;
    const timer = setTimeout(() => child.kill(), timeoutMs);
    const take = (into: Buffer[], bytes: Buffer, size: number, limit: number): number => {
      if (size + bytes.length > limit) { overflow = true; child.kill(); return size; }
      into.push(bytes);
      return size + bytes.length;
    };
    child.stdout.on("data", (bytes: Buffer) => { outSize = take(out, bytes, outSize, outputBytes); });
    child.stderr.on("data", (bytes: Buffer) => { errSize = take(err, bytes, errSize, errorBytes); });
    child.stdin.on("error", () => undefined);
    child.on("error", () => { clearTimeout(timer); done({ code: -1, stdout: "", stderr: "the Logins program did not start" }); });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      // Read what is already in the pipes, without waiting on a daemon that holds them.
      setImmediate(() => done({ code: overflow ? -1 : code ?? (signal === null ? -1 : 128), stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), ...(overflow ? { overflow: true as const } : {}) }));
    });
    child.stdin.end(input ?? "");
  });
};

let curlChecked: Promise<string | undefined> | undefined;
/** Why /usr/bin/curl cannot carry a login, or nothing when it can: it needs 8.3.0 or newer for its variables. */
export const curlRefusal = (): Promise<string | undefined> => curlChecked ??= new Promise((done) => {
  execFile("/usr/bin/curl", ["--version"], { env: { PATH: "/usr/bin:/bin" }, timeout: 10_000, maxBuffer: 64 * 1024 }, (error, stdout) => {
    const found = /^curl (\d+)\.(\d+)\.(\d+)/.exec(String(stdout));
    if (error !== null || found === null) { curlChecked = undefined; done("this computer has no /usr/bin/curl, which sends a login's request"); return; }
    const [major, minor] = [Number(found[1]), Number(found[2])];
    done(major > 8 || (major === 8 && minor >= 3) ? undefined : `/usr/bin/curl is version ${found[1]}.${found[2]}.${found[3]}; a login needs 8.3.0 or newer`);
  });
});
