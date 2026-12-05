/**
 * The few things Connect asks Windows itself, kept in one place so every other module keeps its
 * one platform branch small. Nothing here builds a shell string: PowerShell gets a fixed script
 * and its data on standard input or in its environment, and every other tool gets its arguments
 * as a list. Documented in docs/platforms/windows.md.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const system32 = (): string => join(process.env.SystemRoot ?? "C:\\Windows", "System32");
const powerShell = (): string => join(system32(), "WindowsPowerShell", "v1.0", "powershell.exe");

/** Runs one fixed Windows PowerShell 5.1 script. Data goes in on standard input or as environment values, never in the script. */
const runPowerShell = (script: string, input = "", environment: Record<string, string> = {}): string => {
  const result = spawnSync(powerShell(), ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    // A PSModulePath inherited from PowerShell 7 points Windows PowerShell 5.1 at modules it cannot load.
    input, encoding: "utf8", windowsHide: true, timeout: 30_000, env: { ...process.env, PSModulePath: undefined, ...environment },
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

const pipePrefix = "\\\\.\\pipe\\";
const pipeNamePattern = /^\\\\\.\\pipe\\enclavis-connect-[0-9a-f]{32}$/;

/**
 * On Windows the control socket path names a small file in the data folder, which only this user
 * can read, and the file names the pipe. Pipe names are one namespace for the whole machine and
 * anyone can list them, so the name is random and made fresh each time the daemon starts. Agent
 * settings carry the file's path, as they carry the socket's path on macOS.
 */
export const openControlPipe = (file: string): string => {
  const name = `${pipePrefix}enclavis-connect-${randomBytes(16).toString("hex")}`;
  writeFileSync(file, `${name}\n`, { flag: "wx", mode: 0o600 });
  return name;
};

/** The pipe a control socket file names. A file that is missing or names anything else is answered as itself, which no client can connect to. */
export const controlPipeOf = (file: string): string => {
  if (file.startsWith(pipePrefix)) return file;
  try { const name = readFileSync(file, "utf8").trim(); if (pipeNamePattern.test(name)) return name; } catch { /* no daemon: nothing to connect to */ }
  return file;
};
