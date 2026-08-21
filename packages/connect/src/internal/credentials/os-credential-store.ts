import { createHash } from "node:crypto";
import { execFile } from "node:child_process";

/**
 * The one local credential namespace.
 *
 * The daemon is the only reader and the only writer. Desktop, the CLI, agents,
 * prompts and logs never receive upstream credential material.
 *
 * The secret never appears in an argument vector. `security` asks for the value
 * twice on standard input when `-w` is the final operand, so `ps` shows only the
 * service and account names. That is the whole reason this adapter shells out
 * the way it does rather than the shorter `-w <value>` form.
 */
const securityExecutable = "/usr/bin/security";
const serviceName = "com.enclavis.connect";
const commandTimeoutMs = 10_000;

/**
 * One credential namespace, with separate opaque locators for each lifecycle.
 * OAuth's short-lived PKCE/state material and its long-lived grant material
 * never share a locator with an API key or with each other.
 */
export type CredentialKind = "api_key" | "oauth_operation" | "oauth_grant";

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
  /**
   * Whether material is stored at this locator.
   *
   * Separate from `read` because the answer has to tell "not there" apart from
   * "cannot say". A caller that read a locked credential store as an empty one
   * would end connections the owner still has.
   */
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

const runSecurity = (args: readonly string[], stdin?: string): Promise<CommandOutcome> =>
  new Promise((resolve, reject) => {
    const child = execFile(securityExecutable, [...args], { timeout: commandTimeoutMs, maxBuffer: 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error && (error as NodeJS.ErrnoException).code === "ENOENT") { reject(new Error("the macOS credential store command is unavailable")); return; }
      if (error && (error as { killed?: boolean }).killed === true) { reject(new Error("the macOS credential store command timed out")); return; }
      const status = (error as unknown as { code?: unknown } | null)?.code;
      resolve({ code: error ? (typeof status === "number" ? status : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
    });
    // `security` can exit before it reads standard input, and writing to a pipe
    // whose reader has gone raises EPIPE asynchronously. Unhandled, that error
    // ends the daemon process. The command's own exit status is the answer, so
    // a broken pipe is absorbed here and the outcome is still resolved below.
    const input = child.stdin;
    if (input !== null) {
      input.on("error", () => undefined);
      input.end(stdin ?? "");
    }
  });

const secretLine = (secret: string): string => [secret, secret, ""].join("\n");

/**
 * Removes the one line terminator `security` prints after the value.
 *
 * Trimming would alter the credential itself: a key that legitimately ends in a
 * space would read back short, fail its own verification, and be deleted.
 */
const storedValue = (stdout: string): string => (stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout);

export const createOsCredentialStore = (): CredentialStore => ({
  put: async (locator, secret) => {
    if (secret.length === 0) throw new Error("refusing to store empty credential material");
    if (secret.includes("\n") || secret.includes("\r")) throw new Error("refusing to store credential material containing a line break");
    // `-U` replaces an existing item; `-w` last makes `security` read the value twice from stdin.
    const written = await runSecurity(["add-generic-password", "-a", locator.account, "-s", serviceName, "-U", "-w"], secretLine(secret));
    if (written.code !== 0) throw new Error("the macOS credential store refused to store the credential");
    // Measured: `security` exits 0 after `passwords don't match` and still
    // creates an item holding empty material. So the write is believed only once
    // the stored bytes read back equal, and a failed read-back removes the item
    // rather than leaving a locator that resolves to the wrong secret.
    const stored = await runSecurity(["find-generic-password", "-a", locator.account, "-s", serviceName, "-w"]);
    if (stored.code !== 0 || storedValue(stored.stdout) !== secret) {
      // A cleanup that fails is reported, not discarded: an item left behind is
      // material the caller must know about, because the caller is the only
      // thing that still knows the locator.
      const removed = await runSecurity(["delete-generic-password", "-a", locator.account, "-s", serviceName]);
      if (removed.code !== 0 && removed.code !== 44) throw new Error("the macOS credential store did not retain the credential and refused to remove the unusable item");
      throw new Error("the macOS credential store did not retain the credential");
    }
  },
  read: async (locator) => {
    const outcome = await runSecurity(["find-generic-password", "-a", locator.account, "-s", serviceName, "-w"]);
    if (outcome.code !== 0) return undefined;
    return storedValue(outcome.stdout);
  },
  present: async (locator) => {
    // Attributes only. The question is whether material is there, not what it
    // is, so the value is never printed. Exit 44 is `item not found`; any other
    // failure is a store that cannot answer, and that is not an answer.
    const outcome = await runSecurity(["find-generic-password", "-a", locator.account, "-s", serviceName]);
    if (outcome.code === 0) return true;
    if (outcome.code === 44) return false;
    throw new Error("the macOS credential store could not say whether the credential is stored");
  },
  remove: async (locator) => {
    const outcome = await runSecurity(["delete-generic-password", "-a", locator.account, "-s", serviceName]);
    // Exit 44 is `item not found`. Removing what is already gone is the intended terminal state.
    if (outcome.code !== 0 && outcome.code !== 44) throw new Error("the macOS credential store refused to remove the credential");
  },
});
