import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { credentialLocator, type CredentialStore } from "./os-credential-store.js";

const codesignExecutable = "/usr/bin/codesign";
const timeoutMs = 10_000;
const maximumReferenceLength = 256;
const maximumOutputBytes = 64 * 1024;
const labelPrefix = "onepassword:v1:";

export interface OnePasswordReference {
  readonly reference: string;
  readonly executablePath: string;
  /** The service token is accepted only for this approved operation, then kept in Keychain. */
  readonly serviceAccountToken?: string;
}

export interface OnePasswordCredentialProvider {
  pin(reference: OnePasswordReference): Promise<string | undefined>;
  resolve(connection: { readonly connectionId: string; readonly generation: number; readonly credentialLocator: string | undefined; readonly accountLabel: string | undefined }): Promise<string | undefined>;
  remove(connection: { readonly connectionId: string; readonly generation: number; readonly accountLabel: string | undefined }): Promise<void>;
}

const hash = (value: Buffer | string): string => createHash("sha256").update(value).digest("hex");
const base64url = (value: string): string => Buffer.from(value, "utf8").toString("base64url");
const unbase64url = (value: string): string | undefined => {
  try { return Buffer.from(value, "base64url").toString("utf8"); } catch { return undefined; }
};

/** A secret reference is metadata, not a secret. Keep it deliberately small and closed. */
export const isOnePasswordReference = (value: string): boolean => {
  if (value.length === 0 || value.length > maximumReferenceLength) return false;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return false; }
  const fields = parsed.pathname.split("/").filter(Boolean);
  return parsed.protocol === "op:" && parsed.username === "" && parsed.password === "" && parsed.port === "" && parsed.search === "" && parsed.hash === "" && parsed.hostname.length > 0 && fields.length === 2;
};

const command = (file: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> =>
  new Promise((resolve) => execFile(file, [...args], { cwd: "/", env, timeout: timeoutMs, maxBuffer: maximumOutputBytes, encoding: "utf8" }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : 1, stdout, stderr })));

const label = (path: string, identity: string, mode: "desktop" | "service_account"): string | undefined => {
  const result = `${labelPrefix}${mode}:${base64url(path)}:${identity}`;
  return result.length <= 128 ? result : undefined;
};

const parsedLabel = (value: string | undefined): { readonly mode: "desktop" | "service_account"; readonly path: string; readonly identity: string } | undefined => {
  if (value === undefined || !value.startsWith(labelPrefix)) return undefined;
  const match = /^onepassword:v1:(desktop|service_account):([A-Za-z0-9_-]+):([a-f0-9]{64})$/.exec(value);
  if (match === null) return undefined;
  const path = unbase64url(match[2]);
  if (path === undefined || !isAbsolute(path) || basename(path) !== "op") return undefined;
  // SAFETY: the closed regular expression capture permits only these two modes.
  return { mode: match[1] as "desktop" | "service_account", path, identity: match[3] };
};

/**
 * A single-purpose, structured 1Password CLI bridge.  It accepts only `op
 * read <reference>`, binds a specific absolute executable and never asks a
 * shell to interpret either field.  The CLI's stdout is the short-lived lease.
 */
export const createOnePasswordCredentialProvider = (credentials: CredentialStore): OnePasswordCredentialProvider => {
  const identityFor = async (path: string): Promise<{ readonly path: string; readonly identity: string } | undefined> => {
    if (!isAbsolute(path) || basename(path) !== "op") return undefined;
    try {
      // Homebrew's stable `/opt/homebrew/bin/op` is normally a symlink into
      // its versioned Cellar directory. Resolve it once, then pin and execute
      // that absolute binary; accepting the symlink itself would let a later
      // retarget silently change what reads the owner's item.
      const resolved = await realpath(path);
      if (basename(resolved) !== "op") return undefined;
      const [bytes, signature] = await Promise.all([readFile(resolved), command(codesignExecutable, ["-dv", "--verbose=2", resolved], { PATH: "/usr/bin:/bin" })]);
      if (signature.code !== 0) return undefined;
      return { path: resolved, identity: hash(Buffer.concat([bytes, Buffer.from(signature.stdout), Buffer.from(signature.stderr)])) };
    } catch { return undefined; }
  };
  return {
    pin: async (reference) => {
      if (!isOnePasswordReference(reference.reference)) return undefined;
      const executable = await identityFor(reference.executablePath);
      if (executable === undefined) return undefined;
      return label(executable.path, executable.identity, reference.serviceAccountToken === undefined ? "desktop" : "service_account");
    },
    resolve: async (connection) => {
      if (connection.credentialLocator === undefined || !isOnePasswordReference(connection.credentialLocator)) return undefined;
      const pinned = parsedLabel(connection.accountLabel);
      if (pinned === undefined) return undefined;
      const current = await identityFor(pinned.path);
      if (current === undefined || current.identity !== pinned.identity) return undefined;
      const token = pinned.mode === "service_account" ? await credentials.read(credentialLocator(connection.connectionId, "onepassword_service", connection.generation)) : undefined;
      if (pinned.mode === "service_account" && (token === undefined || token.length === 0)) return undefined;
      const result = await command(pinned.path, ["read", connection.credentialLocator], pinned.mode === "service_account" ? { PATH: "/usr/bin:/bin", OP_SERVICE_ACCOUNT_TOKEN: token } : { PATH: "/usr/bin:/bin" });
      if (result.code !== 0) return undefined;
      const secret = result.stdout.endsWith("\n") ? result.stdout.slice(0, -1) : result.stdout;
      return secret.length > 0 && !secret.includes("\n") && !secret.includes("\r") ? secret : undefined;
    },
    remove: async (connection) => {
      const pinned = parsedLabel(connection.accountLabel);
      if (pinned?.mode === "service_account") await credentials.remove(credentialLocator(connection.connectionId, "onepassword_service", connection.generation));
    },
  };
};

export const isOnePasswordAccountLabel = (value: string | undefined): boolean => parsedLabel(value) !== undefined;
