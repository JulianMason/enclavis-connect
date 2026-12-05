/**
 * The few things Connect asks Windows itself, kept in one place so every other module keeps its
 * one platform branch small. Nothing here builds a shell string: PowerShell gets a fixed script
 * and its data on standard input or in its environment, and every other tool gets its arguments
 * as a list. Documented in docs/platforms/windows.md.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const system32 = (): string => join(process.env.SystemRoot ?? "C:\\Windows", "System32");
const powerShell = (): string => join(system32(), "WindowsPowerShell", "v1.0", "powershell.exe");

/** Runs one fixed Windows PowerShell 5.1 script. Data goes in on standard input or as environment values, never in the script. */
const runPowerShell = (script: string, input = "", environment: Record<string, string> = {}): string => {
  const result = spawnSync(powerShell(), ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    input, encoding: "utf8", windowsHide: true, timeout: 30_000, env: { ...process.env, ...environment },
  });
  if (result.error !== undefined || result.status !== 0) throw new Error(`Windows PowerShell could not finish: ${(result.stderr || result.error?.message || "").trim().slice(0, 300)}`);
  return result.stdout.trim();
};

const dpapiScript = (verb: "Protect" | "Unprotect"): string => [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Security",
  "$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())",
  "$entropy = [Text.Encoding]::UTF8.GetBytes('Enclavis Connect credential key v1')",
  `$out = [Security.Cryptography.ProtectedData]::${verb}($bytes, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)`,
  "[Console]::Out.Write([Convert]::ToBase64String($out))",
].join("\n");

/** Seals bytes with DPAPI for the current Windows user: only this user, signed in on this machine, can open them again. */
export const dpapiProtect = (bytes: Buffer): Buffer => Buffer.from(runPowerShell(dpapiScript("Protect"), bytes.toString("base64")), "base64");
export const dpapiUnprotect = (bytes: Buffer): Buffer => Buffer.from(runPowerShell(dpapiScript("Unprotect"), bytes.toString("base64")), "base64");

/** What Windows says a drive is: Fixed, Removable, Network, CDRom, Ram, NoRootDirectory or Unknown. */
const driveTypes = new Map<string, string>();
export const windowsDriveType = (letter: string): string => {
  if (!/^[A-Za-z]$/.test(letter)) throw new Error("not a drive letter");
  const known = driveTypes.get(letter.toUpperCase());
  if (known !== undefined) return known;
  const type = runPowerShell("[Console]::Out.Write(([IO.DriveInfo]::new($env:CONNECT_DRIVE + ':\\')).DriveType.ToString())", "", { CONNECT_DRIVE: letter });
  driveTypes.set(letter.toUpperCase(), type);
  return type;
};

let currentSid: string | undefined;
/** The security identifier of the user this process runs as. */
export const currentUserSid = (): string => {
  if (currentSid !== undefined) return currentSid;
  const result = spawnSync(join(system32(), "whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true, timeout: 10_000 });
  const sid = /"(S-1-[0-9-]+)"/.exec(result.stdout ?? "")?.[1];
  if (sid === undefined) throw new Error("Connect could not read the current Windows user");
  currentSid = sid;
  return sid;
};

/**
 * The Windows form of chmod 0700: the folder stops inheriting from its parent and grants full
 * control to the current user alone, passed down to every file and folder in it.
 */
export const restrictToCurrentUser = (folder: string): void => {
  const result = spawnSync(join(system32(), "icacls.exe"), [folder, "/inheritance:r", "/grant:r", `*${currentUserSid()}:(OI)(CI)F`, "/q"], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
  if (result.error !== undefined || result.status !== 0) throw new Error(`Connect could not limit ${folder} to the current Windows user: ${(result.stdout || result.stderr || "").trim().slice(0, 300)}`);
};

export const pipePrefix = "\\\\.\\pipe\\";
export const isWindowsPipe = (path: string): boolean => path.startsWith(pipePrefix);
const pipeNamePattern = /^\\\\\.\\pipe\\enclavis-connect-[0-9a-f]{32}$/;

/**
 * The owner pipe's name. Pipe names are one namespace for the whole machine and anyone can list
 * them, so the name is random and kept in a file in the data folder, which only this user can
 * read. It is made once and then kept, since agent settings carry it. With no data folder yet
 * there is no daemon either: the answer is a fresh name nobody listens on, so a client never
 * talks to a pipe another user made first.
 */
export const windowsControlPipe = (data: string): string => {
  const file = join(data, "connectd.pipe");
  if (existsSync(data)) {
    try { writeFileSync(file, `${pipePrefix}enclavis-connect-${randomBytes(16).toString("hex")}\n`, { flag: "wx", mode: 0o600 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    try { const name = readFileSync(file, "utf8").trim(); if (pipeNamePattern.test(name)) return name; } catch { /* unreadable: answer a name nobody holds */ }
  }
  return `${pipePrefix}enclavis-connect-${randomBytes(16).toString("hex")}`;
};
