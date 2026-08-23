import { createHash } from "node:crypto";
import { execFile, type ExecFileException } from "node:child_process";

/**
 * The one local credential namespace.
 *
 * The daemon is the only reader and the only writer. Desktop, the CLI, agents,
 * prompts and logs never receive upstream credential material.
 *
 * The secret never appears in an argument vector. `security` prompts twice for
 * the value when `-w` is its final operand, and insists on a terminal rather
 * than accepting a pipe. The macOS-bundled `expect` utility supplies that
 * private pseudo-terminal; its own source and command line contain only the
 * prompt protocol, never the secret.
 */
const securityExecutable = "/usr/bin/security";
const expectExecutable = "/usr/bin/expect";
const serviceName = "com.enclavis.connect";
const commandTimeoutMs = 10_000;

export type CredentialKind = "api_key";

export interface CredentialLocator {
  readonly kind: CredentialKind;
  /** Opaque, derived from connection id, credential kind and generation. Safe to persist. */
  readonly account: string;
}

export interface CredentialStore {
  /** Writes or replaces the material at this locator. */
  put(locator: CredentialLocator, secret: string): Promise<void>;
  /** Reads the material. Only daemon-internal callers reach this. */
  read(locator: CredentialLocator): Promise<string | undefined>;
  /** Whether material is stored at this locator. */
  present(locator: CredentialLocator): Promise<boolean>;
  /** Removes the material. Absent material is not an error, so disconnect is safely resumable. */
  remove(locator: CredentialLocator): Promise<void>;
}

/**
 * Derives the opaque account identifier. The connection id and generation are
 * hashed rather than printed so the keychain does not become a second, readable
 * index of what the user connected.
 */
export const credentialLocator = (connectionId: string, kind: CredentialKind, generation: number): CredentialLocator => ({
  kind,
  account: createHash("sha256").update([serviceName, kind, connectionId, String(generation)].join(" ")).digest("hex"),
});

interface CommandOutcome { readonly code: number; readonly stdout: string; readonly stderr: string }

const isExitStatus = (value: ExecFileException["code"]): value is number => Number.isInteger(value);

const settleCommand = (error: ExecFileException | null, stdout: string, stderr: string, resolve: (outcome: CommandOutcome) => void, reject: (reason: Error) => void): void => {
  if (error?.code === "ENOENT") { reject(new Error("the macOS credential store command is unavailable")); return; }
  if (error?.killed === true) { reject(new Error("the macOS credential store command timed out")); return; }
  resolve({ code: error === null ? 0 : isExitStatus(error.code) ? error.code : 1, stdout, stderr });
};

const passwordPromptProgram = [
  "log_user 0",
  "set timeout 10",
  "set secret [read stdin]",
  "spawn /usr/bin/security add-generic-password -a $env(ENCLAVIS_CONNECT_KEYCHAIN_ACCOUNT) -s $env(ENCLAVIS_CONNECT_KEYCHAIN_SERVICE) -U -w",
  "expect \"password data for new item:\"",
  "send -- \"$secret\\r\"",
  "expect \"retype password for new item:\"",
  "send -- \"$secret\\r\"",
  "expect eof",
  "set outcome [wait]",
  "exit [lindex $outcome 3]",
].join("\n");

const runSecurity = (args: readonly string[]): Promise<CommandOutcome> =>
  new Promise((resolve, reject) => {
    const child = execFile(securityExecutable, [...args], { timeout: commandTimeoutMs, maxBuffer: 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) => {
      settleCommand(error, stdout, stderr, resolve, reject);
    });
    child.stdin?.end();
  });

/** A pseudo-terminal keeps credential bytes off argv while `security` verifies both entries. */
const writeSecurityPassword = (locator: CredentialLocator, secret: string): Promise<CommandOutcome> =>
  new Promise((resolve, reject) => {
    const child = execFile(expectExecutable, ["-c", passwordPromptProgram], {
      timeout: commandTimeoutMs,
      maxBuffer: 1024 * 1024,
      encoding: "utf8",
      env: { ...process.env, ENCLAVIS_CONNECT_KEYCHAIN_ACCOUNT: locator.account, ENCLAVIS_CONNECT_KEYCHAIN_SERVICE: serviceName },
    }, (error, stdout, stderr) => {
      settleCommand(error, stdout, stderr, resolve, reject);
    });
    if (child.stdin !== null) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(secret);
    }
  });

/** Removes the one line terminator `security` prints after the value. */
const storedValue = (stdout: string): string => (stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout);

export const createOsCredentialStore = (): CredentialStore => ({
  put: async (locator, secret) => {
    if (secret.length === 0) throw new Error("refusing to store empty credential material");
    if (secret.includes("\n") || secret.includes("\r")) throw new Error("refusing to store credential material containing a line break");
    const written = await writeSecurityPassword(locator, secret);
    if (written.code !== 0) throw new Error("the macOS credential store refused to store the credential");
    const stored = await runSecurity(["find-generic-password", "-a", locator.account, "-s", serviceName, "-w"]);
    if (stored.code === 0 && storedValue(stored.stdout) === secret) return;
    const removed = await runSecurity(["delete-generic-password", "-a", locator.account, "-s", serviceName]);
    if (removed.code !== 0 && removed.code !== 44) throw new Error("the macOS credential store did not retain the credential and refused to remove the unusable item");
    throw new Error("the macOS credential store did not retain the credential");
  },
  read: async (locator) => {
    const outcome = await runSecurity(["find-generic-password", "-a", locator.account, "-s", serviceName, "-w"]);
    if (outcome.code !== 0) return undefined;
    return storedValue(outcome.stdout);
  },
  present: async (locator) => {
    const outcome = await runSecurity(["find-generic-password", "-a", locator.account, "-s", serviceName]);
    if (outcome.code === 0) return true;
    if (outcome.code === 44) return false;
    throw new Error("the macOS credential store could not say whether the credential is stored");
  },
  remove: async (locator) => {
    const outcome = await runSecurity(["delete-generic-password", "-a", locator.account, "-s", serviceName]);
    if (outcome.code !== 0 && outcome.code !== 44) throw new Error("the macOS credential store refused to remove the credential");
  },
});
