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

/** Read only Connect's value, including on accounts with no Run key yet. Return Unicode paths losslessly. */
export const windowsSignIn = (): string | undefined => {
  const encoded = runPowerShell(String.raw`
    $ErrorActionPreference = 'Stop'
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Run')
    if ($key -and $key.GetValueNames() -contains 'Enclavis Connect') {
      if ($key.GetValueKind('Enclavis Connect') -ne 'String') { throw 'Unexpected Connect sign-in value type' }
      $line = [string]$key.GetValue('Enclavis Connect')
      if (!$line) { throw 'Empty Connect sign-in value' }
      [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($line)))
    }`);
  return encoded ? Buffer.from(encoded, "base64").toString("utf8") : undefined;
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

const processScript = [
  "$ErrorActionPreference = 'Stop'",
  "$found = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + [int]$env:CONNECT_PROCESS_ID)",
  "if ($found) { [Console]::Out.Write((ConvertTo-Json -Compress @{ started = $found.CreationDate.ToUniversalTime().ToString('o'); args = [string]$found.CommandLine })) }",
].join("\n");

/** Reads what the process script prints: the start time and whole command line, or nothing for a process that is gone. */
export const windowsProcessOf = (printed: string): { readonly started: string; readonly args: string } | undefined => {
  if (printed.trim() === "") return undefined;
  const found = JSON.parse(printed) as { started?: unknown; args?: unknown };
  return typeof found.started === "string" && found.started !== "" && typeof found.args === "string" && found.args !== "" ? { started: found.started, args: found.args } : undefined;
};

/** When Windows says this process started, and its whole command line. Undefined when it is gone or Windows cannot tell. */
export const windowsProcess = (pid: number): { readonly started: string; readonly args: string } | undefined => {
  try { return windowsProcessOf(runPowerShell(processScript, "", { CONNECT_PROCESS_ID: String(pid) })); } catch { return undefined; }
};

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

/**
 * The Windows form of chmod 0700: the folder's access list becomes one entry, full control for the
 * current user, passed down to every file and folder in it. It is written whole, so nothing the
 * creating process or the parent folder put there stays, the Administrators group included.
 */
export const restrictToCurrentUser = (folder: string): void => {
  try {
    runPowerShell([
      "$ErrorActionPreference = 'Stop'",
      "$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
      "$access = New-Object System.Security.AccessControl.DirectorySecurity",
      "$access.SetSecurityDescriptorSddlForm(\"D:PAI(A;OICI;FA;;;$sid)\", [System.Security.AccessControl.AccessControlSections]::Access)",
      "[IO.Directory]::SetAccessControl($env:CONNECT_FOLDER, $access)",
    ].join("\n"), "", { CONNECT_FOLDER: folder });
  } catch (error) {
    throw new Error(`Connect could not limit ${folder} to the current Windows user: ${(error as Error).message}`);
  }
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
