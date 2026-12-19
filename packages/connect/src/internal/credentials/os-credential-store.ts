import { createHash, randomBytes } from "node:crypto";
import { execFile, type ExecFileException } from "node:child_process";
import { userInfo } from "node:os";
import { resolve } from "node:path";

import { KeychainUnavailableError, requireUsableKeychain } from "./keychain-state.js";
import { connectEnvironment, defaultDataDirectory } from "../lifecycle/connect-environment.js";

/**
 * The one local credential namespace.
 *
 * The daemon is the only reader and the only writer. Desktop, the CLI, agents,
 * prompts and logs never receive upstream credential material.
 *
 * The secret never appears in an argument vector. A write is one
 * `add-generic-password` line read by `security -i` from its standard input,
 * with the value hex encoded by `-X`.
 *
 * No `security` command runs unless the keychain exists and is unlocked, so
 * none of them can raise a system dialog; see keychain-state.ts.
 */
const securityExecutable = "/usr/bin/security";
// Only the owner's real data directory uses the installed app's service. Any other data directory
// (a test or scratch daemon) gets its own service unless one is named, so it never writes there.
// The IPC-only credential helper must start even when macOS cannot resolve the user.
// Cache only a successful lookup. Never guess the owner's namespace during an outage.
let serviceName = process.env.ENCLAVIS_CONNECT_KEYCHAIN_SERVICE?.trim();
export const credentialServiceName = (): string => {
  if (serviceName) return serviceName;
  const dataDirectory = resolve(connectEnvironment.dataDirectory() ?? defaultDataDirectory());
  serviceName = dataDirectory === resolve(userInfo().homedir, "Library", "Application Support", "Enclavis Connect")
    ? "com.enclavis.connect"
    : `com.enclavis.connect.data-${createHash("sha256").update(dataDirectory).digest("hex").slice(0, 16)}`;
  return serviceName;
};
const commandTimeoutMs = 10_000;
// Material is kept in chunks of at most this many bytes. The format dates from
// the `security -w` prompt, which kept only 128 bytes; items stored then still read.
const securityPromptChunkBytes = 96;
const maximumCredentialChunks = 128;
const chunkManifestPrefix = "enclavis-keychain-chunks-v1";

/**
 * One credential namespace, with separate opaque locators for each lifecycle.
 * OAuth's short-lived PKCE/state material and its long-lived grant material
 * never share a locator with an API key or with each other.
 */
export type CredentialKind = "api_key" | "oauth_operation" | "oauth_grant" | "onepassword_service" | "attachment_credential" | "account_session" | "oauth_client" | "webhook_secret" | "telemetry_headers" | "control_api_key" | "reach_key" | "lan_tls_key" | "logins_passphrase" | "logins_browser_key" | "login_digest_key" | "team_list_token";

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
  account: createHash("sha256").update([credentialServiceName(), kind, connectionId, String(generation)].join(" ")).digest("hex"),
});

interface CommandOutcome { readonly code: number; readonly stdout: string; readonly stderr: string }

const isExitStatus = (value: ExecFileException["code"]): value is number => Number.isInteger(value);

const settleCommand = (error: ExecFileException | null, stdout: string, stderr: string, resolve: (outcome: CommandOutcome) => void, reject: (reason: Error) => void): void => {
  if (error?.code === "ENOENT") { reject(new Error("the macOS credential store command is unavailable")); return; }
  if (error?.killed === true) { reject(new Error("the macOS credential store command timed out")); return; }
  resolve({ code: error === null ? 0 : isExitStatus(error.code) ? error.code : 1, stdout, stderr });
};

const spawnSecurity = (args: readonly string[], input?: string, maxBuffer = 1024 * 1024, timeout = commandTimeoutMs): Promise<CommandOutcome> => new Promise((resolve, reject) => {
  const child = execFile(securityExecutable, [...args], { timeout, maxBuffer, encoding: "utf8" }, (error, stdout, stderr) => {
    settleCommand(error, stdout, stderr, resolve, reject);
  });
  child.stdin?.on("error", () => undefined);
  child.stdin?.end(input);
});

/** Runs one `security` command, naming the keychain file last when one is given. */
const runSecurity = async (args: readonly string[], keychain?: string, maxBuffer?: number, timeout?: number): Promise<CommandOutcome> => {
  await requireUsableKeychain(keychain);
  return spawnSecurity(keychain === undefined ? args : [...args, keychain], undefined, maxBuffer, timeout);
};

/** One word of a `security -i` line. Its parser reads quotes and backslashes, so neither may appear. */
const interactiveWord = (value: string): string => {
  if (/["\\\r\n]/.test(value)) throw new Error("the macOS credential store cannot name this value on its command line");
  return `"${value}"`;
};

const writeSecurityPassword = async (locator: CredentialLocator, secret: string, keychain?: string): Promise<CommandOutcome> => {
  const words = ["add-generic-password", "-a", interactiveWord(locator.account), "-s", interactiveWord(credentialServiceName()), "-U", "-X", Buffer.from(secret, "utf8").toString("hex")];
  if (keychain !== undefined) words.push(interactiveWord(keychain));
  await requireUsableKeychain(keychain);
  return spawnSecurity(["-i"], `${words.join(" ")}\n`);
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
export const itemPresent = async (service: string, account: string, keychain?: string): Promise<boolean> => {
  const outcome = await runSecurity(["find-generic-password", "-a", account, "-s", service], keychain);
  if (outcome.code === 0) return true;
  if (outcome.code === 44) return false;
  throw new Error("the macOS credential store could not say whether the credential is stored");
};

/**
 * The keychain store. Connect itself names no keychain and uses the default
 * one. Only a test names a keychain file of its own, so it never writes to the
 * login keychain.
 */
export const createOsCredentialStore = (options: { readonly keychain?: string } = {}): CredentialStore => {
  const { keychain } = options;
  const writeOne = async (locator: CredentialLocator, secret: string): Promise<void> => {
    const written = await writeSecurityPassword(locator, secret, keychain);
    if (written.code !== 0) throw new Error("the macOS credential store refused to store the credential");
    const stored = await runSecurity(["find-generic-password", "-a", locator.account, "-s", credentialServiceName(), "-w"], keychain);
    if (stored.code === 0 && storedValue(stored.stdout) === secret) return;
    const removed = await runSecurity(["delete-generic-password", "-a", locator.account, "-s", credentialServiceName()], keychain);
    if (removed.code !== 0 && removed.code !== 44) throw new Error("the macOS credential store did not retain the credential and refused to remove the unusable item");
    throw new Error("the macOS credential store did not retain the credential");
  };
  // A read the keychain cannot answer without a dialog reads as nothing stored,
  // exactly as a refused read always has; the store status says why.
  const readOne = async (locator: CredentialLocator): Promise<string | undefined> => {
    const outcome = await runSecurity(["find-generic-password", "-a", locator.account, "-s", credentialServiceName(), "-w"], keychain).catch((error: unknown) => {
      if (error instanceof KeychainUnavailableError) return undefined;
      throw error;
    });
    if (outcome === undefined || outcome.code !== 0) return undefined;
    return storedValue(outcome.stdout);
  };
  const removeOne = async (locator: CredentialLocator): Promise<void> => {
    const outcome = await runSecurity(["delete-generic-password", "-a", locator.account, "-s", credentialServiceName()], keychain);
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
  present: async (locator) => itemPresent(credentialServiceName(), locator.account, keychain),
  remove: async (locator) => {
    const stored = await readOne(locator);
    const manifest = stored === undefined ? undefined : decodeManifest(stored);
    if (manifest !== undefined) await removeChunks(locator, manifest);
    await removeOne(locator);
  },
  };
};


const quotedAttribute = (record: string, name: string): string | undefined =>
  new RegExp(`^\\s+"${name}"<blob>="(.*)"$`, "m").exec(record)?.[1];

/**
 * Lists the account name of every item under this service. It reads item
 * attributes only, so it never asks for keychain access and never sees a value.
 */
export const listCredentialAccounts = async (): Promise<readonly string[]> => {
  const outcome = await runSecurity(["dump-keychain"], undefined, 256 * 1024 * 1024, 60_000);
  if (outcome.code !== 0) throw new Error("the macOS credential store could not list its items");
  const accounts: string[] = [];
  for (const record of outcome.stdout.split(/^keychain: /m)) {
    if (!/^class: "genp"$/m.test(record) || quotedAttribute(record, "svce") !== credentialServiceName()) continue;
    accounts.push(quotedAttribute(record, "acct") ?? "");
  }
  return accounts;
};

/** The chunk version a base item names, without returning anything it stores. */
export const credentialChunkVersion = async (account: string): Promise<{ readonly version: string; readonly count: number } | undefined> => {
  const outcome = await runSecurity(["find-generic-password", "-a", account, "-s", credentialServiceName(), "-w"]);
  const manifest = outcome.code === 0 ? decodeManifest(storedValue(outcome.stdout)) : undefined;
  return manifest === undefined ? undefined : { version: manifest.version, count: manifest.count };
};

export const removeCredentialAccount = async (account: string): Promise<void> => {
  const outcome = await runSecurity(["delete-generic-password", "-a", account, "-s", credentialServiceName()]);
  if (outcome.code !== 0 && outcome.code !== 44) throw new Error("the macOS credential store refused to remove an item");
};
