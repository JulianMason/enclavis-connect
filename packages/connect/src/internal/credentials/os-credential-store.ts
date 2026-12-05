import { createHash, randomBytes } from "node:crypto";
import { execFile, type ExecFileException } from "node:child_process";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";

import { KeychainUnavailableError, requireUsableKeychain } from "./keychain-state.js";
import { connectEnvironment } from "../lifecycle/connect-environment.js";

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
 *
 * No `security` command runs unless the default keychain exists and is
 * unlocked, so none of them can raise a system dialog; see keychain-state.ts.
 */
const securityExecutable = "/usr/bin/security";
const expectExecutable = "/usr/bin/expect";
// Only the owner's real data directory uses the installed app's service. Any other data directory
// (a test or scratch daemon) gets its own service unless one is named, so it never writes there.
const dataDirectory = resolve(connectEnvironment.dataDirectory() ?? join(homedir(), "Library", "Application Support", "Enclavis Connect"));
const serviceName = process.env.ENCLAVIS_CONNECT_KEYCHAIN_SERVICE?.trim()
  || (dataDirectory === resolve(userInfo().homedir, "Library", "Application Support", "Enclavis Connect") ? "com.enclavis.connect" : `com.enclavis.connect.data-${createHash("sha256").update(dataDirectory).digest("hex").slice(0, 16)}`);
const commandTimeoutMs = 10_000;
// `security -w`'s interactive reader silently keeps only its first 128 bytes.
// Leave deliberate headroom below that limit: this is an OS-command transport
// limit, not a limit on the credential material Connect can safely custody.
const securityPromptChunkBytes = 96;
const maximumCredentialChunks = 128;
const chunkManifestPrefix = "enclavis-keychain-chunks-v1";

/**
 * One credential namespace, with separate opaque locators for each lifecycle.
 * OAuth's short-lived PKCE/state material and its long-lived grant material
 * never share a locator with an API key or with each other.
 */
export type CredentialKind = "api_key" | "oauth_operation" | "oauth_grant" | "onepassword_service" | "attachment_credential" | "account_session" | "oauth_client" | "webhook_secret" | "telemetry_headers" | "control_api_key" | "reach_key";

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

const runSecurity = async (args: readonly string[], maxBuffer = 1024 * 1024, timeout = commandTimeoutMs): Promise<CommandOutcome> => {
  await requireUsableKeychain();
  return new Promise((resolve, reject) => {
    const child = execFile(securityExecutable, [...args], { timeout, maxBuffer, encoding: "utf8" }, (error, stdout, stderr) => {
      settleCommand(error, stdout, stderr, resolve, reject);
    });
    child.stdin?.end();
  });
};

/**
 * `security` deliberately refuses a pipe for `-w`: it reads the password from
 * a terminal and asks for the same value twice. A pseudo-terminal lets us keep
 * the password off argv while preserving the OS command's normal verification.
 */
const writeSecurityPassword = async (locator: CredentialLocator, secret: string): Promise<CommandOutcome> => {
  await requireUsableKeychain();
  return new Promise((resolve, reject) => {
    const child = execFile(expectExecutable, ["-c", passwordPromptProgram], {
      timeout: commandTimeoutMs,
      maxBuffer: 1024 * 1024,
      encoding: "utf8",
      env: {
        ...process.env,
        ENCLAVIS_CONNECT_KEYCHAIN_ACCOUNT: locator.account,
        ENCLAVIS_CONNECT_KEYCHAIN_SERVICE: serviceName,
      },
    }, (error, stdout, stderr) => {
      settleCommand(error, stdout, stderr, resolve, reject);
    });
    const input = child.stdin;
    if (input !== null) {
      input.on("error", () => undefined);
      input.end(secret);
    }
  });
};

/**
 * Removes the one line terminator `security` prints after the value.
 *
 * Trimming would alter the credential itself: a key that legitimately ends in a
 * space would read back short, fail its own verification, and be deleted.
 */
const storedValue = (stdout: string): string => (stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout);

interface ChunkManifest {
  readonly version: string;
  readonly count: number;
  readonly digest: string;
}

const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const chunkLocator = (locator: CredentialLocator, version: string, index: number): CredentialLocator => ({
  kind: locator.kind,
  account: `${locator.account}.${version}.${index}`,
});

const encodeManifest = (manifest: ChunkManifest): string =>
  [chunkManifestPrefix, manifest.version, String(manifest.count), manifest.digest].join(":");

const decodeManifest = (value: string): ChunkManifest | undefined => {
  const match = new RegExp(`^${chunkManifestPrefix}:([a-f0-9]{24}):([1-9][0-9]{0,2}):([a-f0-9]{64})$`).exec(value);
  if (match === null) return undefined;
  const count = Number(match[2]);
  if (!Number.isSafeInteger(count) || count > maximumCredentialChunks) return undefined;
  return { version: match[1], count, digest: match[3] };
};

/** Splits by UTF-8 bytes, because `security` limits the prompt buffer in bytes. */
const splitForSecurityPrompt = (secret: string): readonly string[] => {
  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  for (const character of secret) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (currentBytes !== 0 && currentBytes + characterBytes > securityPromptChunkBytes) {
      chunks.push(current);
      current = "";
      currentBytes = 0;
    }
    current += character;
    currentBytes += characterBytes;
  }
  if (current.length !== 0) chunks.push(current);
  return chunks;
};

/**
 * Whether an item is kept under this service and account, Connect's or another
 * program's. It reads item attributes only, so it never asks for keychain
 * access and never sees a value.
 */
export const itemPresent = async (service: string, account: string): Promise<boolean> => {
  const outcome = await runSecurity(["find-generic-password", "-a", account, "-s", service]);
  if (outcome.code === 0) return true;
  if (outcome.code === 44) return false;
  throw new Error("the macOS credential store could not say whether the credential is stored");
};

export const createOsCredentialStore = (): CredentialStore => {
  const writeOne = async (locator: CredentialLocator, secret: string): Promise<void> => {
    const written = await writeSecurityPassword(locator, secret);
    if (written.code !== 0) throw new Error("the macOS credential store refused to store the credential");
    const stored = await runSecurity(["find-generic-password", "-a", locator.account, "-s", serviceName, "-w"]);
    if (stored.code === 0 && storedValue(stored.stdout) === secret) return;
    const removed = await runSecurity(["delete-generic-password", "-a", locator.account, "-s", serviceName]);
    if (removed.code !== 0 && removed.code !== 44) throw new Error("the macOS credential store did not retain the credential and refused to remove the unusable item");
    throw new Error("the macOS credential store did not retain the credential");
  };
  // A read the keychain cannot answer without a dialog reads as nothing stored,
  // exactly as a refused read always has; the store status says why.
  const readOne = async (locator: CredentialLocator): Promise<string | undefined> => {
    const outcome = await runSecurity(["find-generic-password", "-a", locator.account, "-s", serviceName, "-w"]).catch((error: unknown) => {
      if (error instanceof KeychainUnavailableError) return undefined;
      throw error;
    });
    if (outcome === undefined || outcome.code !== 0) return undefined;
    return storedValue(outcome.stdout);
  };
  const removeOne = async (locator: CredentialLocator): Promise<void> => {
    const outcome = await runSecurity(["delete-generic-password", "-a", locator.account, "-s", serviceName]);
    if (outcome.code !== 0 && outcome.code !== 44) throw new Error("the macOS credential store refused to remove the credential");
  };
  const removeChunks = async (locator: CredentialLocator, manifest: ChunkManifest): Promise<void> => {
    for (let index = 0; index < manifest.count; index += 1) await removeOne(chunkLocator(locator, manifest.version, index));
  };

  return {
  put: async (locator, secret) => {
    if (secret.length === 0) throw new Error("refusing to store empty credential material");
    if (secret.includes("\n") || secret.includes("\r")) throw new Error("refusing to store credential material containing a line break");
    const chunks = splitForSecurityPrompt(secret);
    if (chunks.length === 0 || chunks.length > maximumCredentialChunks) throw new Error("credential material exceeds the macOS credential-store limit");
    const previous = await readOne(locator);
    const previousManifest = previous === undefined ? undefined : decodeManifest(previous);
    const manifest: ChunkManifest = { version: randomBytes(12).toString("hex"), count: chunks.length, digest: digest(secret) };
    // Chunks use an unguessable, one-write version. The old manifest remains
    // readable until every replacement chunk has passed a byte-for-byte readback.
    try {
      for (const [index, chunk] of chunks.entries()) await writeOne(chunkLocator(locator, manifest.version, index), chunk);
      await writeOne(locator, encodeManifest(manifest));
    } catch (error) {
      await removeChunks(locator, manifest);
      throw error;
    }
    if (previousManifest !== undefined) try { await removeChunks(locator, previousManifest); } catch { /* credentials prune removes what is left */ }
  },
  read: async (locator) => {
    // A replacement removes the chunks it superseded, so a read that loses
    // that race reads the new manifest once more.
    for (let attempt = 0; ; attempt += 1) {
      const stored = await readOne(locator);
      if (stored === undefined) return undefined;
      const manifest = decodeManifest(stored);
      // Values written before chunking remain readable; the next replacement
      // migrates them without a separate keychain-wide migration pass.
      if (manifest === undefined) return stored;
      const chunks: string[] = [];
      for (let index = 0; index < manifest.count; index += 1) {
        const chunk = await readOne(chunkLocator(locator, manifest.version, index));
        if (chunk === undefined) break;
        chunks.push(chunk);
      }
      if (chunks.length < manifest.count) {
        if (attempt === 0 && await readOne(locator) !== stored) continue;
        throw new Error("the macOS credential store is missing credential material");
      }
      const secret = chunks.join("");
      if (digest(secret) !== manifest.digest) throw new Error("the macOS credential store returned corrupt credential material");
      return secret;
    }
  },
  present: async (locator) => itemPresent(serviceName, locator.account),
  remove: async (locator) => {
    const stored = await readOne(locator);
    const manifest = stored === undefined ? undefined : decodeManifest(stored);
    if (manifest !== undefined) await removeChunks(locator, manifest);
    await removeOne(locator);
  },
  };
};

export const credentialServiceName = (): string => serviceName;

const quotedAttribute = (record: string, name: string): string | undefined =>
  new RegExp(`^\\s+"${name}"<blob>="(.*)"$`, "m").exec(record)?.[1];

/**
 * Lists the account name of every item under this service. It reads item
 * attributes only, so it never asks for keychain access and never sees a value.
 */
export const listCredentialAccounts = async (): Promise<readonly string[]> => {
  const outcome = await runSecurity(["dump-keychain"], 256 * 1024 * 1024, 60_000);
  if (outcome.code !== 0) throw new Error("the macOS credential store could not list its items");
  const accounts: string[] = [];
  for (const record of outcome.stdout.split(/^keychain: /m)) {
    if (!/^class: "genp"$/m.test(record) || quotedAttribute(record, "svce") !== serviceName) continue;
    accounts.push(quotedAttribute(record, "acct") ?? "");
  }
  return accounts;
};

/** The chunk version a base item names, without returning anything it stores. */
export const credentialChunkVersion = async (account: string): Promise<{ readonly version: string; readonly count: number } | undefined> => {
  const outcome = await runSecurity(["find-generic-password", "-a", account, "-s", serviceName, "-w"]);
  const manifest = outcome.code === 0 ? decodeManifest(storedValue(outcome.stdout)) : undefined;
  return manifest === undefined ? undefined : { version: manifest.version, count: manifest.count };
};

export const removeCredentialAccount = async (account: string): Promise<void> => {
  const outcome = await runSecurity(["delete-generic-password", "-a", account, "-s", serviceName]);
  if (outcome.code !== 0 && outcome.code !== 44) throw new Error("the macOS credential store refused to remove an item");
};
