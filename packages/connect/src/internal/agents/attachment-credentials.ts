import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, basename, join, sep } from "node:path";
import { execPath } from "node:process";
import { connectDataRuntimeRoot } from "../lifecycle/data-directory.js";
import { credentialLocator, type CredentialStore } from "../credentials/os-credential-store.js";
import type { DatabaseSync } from "node:sqlite";

/** One word of a helper command line, quoted for the `sh -c` an agent runs it through. */
export const shellArg = (value: string): string => { if (value.includes("\0")) throw new Error("credential helper argument contains NUL"); return /^[A-Za-z0-9_./:-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`; };
export type AttachmentCredentialDeliveryModeV1 ="auth_command" | "key_helper" | "native_credential_store" | "managed_credential_file";
/** The signed daemon executable is the only binary allowed to service helpers. */
export const packagedHelperCommand = (): string | undefined => {
  const candidate = process.env.ENCLAVIS_CONNECT_SIDECAR ?? execPath;
  if (!isAbsolute(candidate) || !["connectd", "connectd-macos-arm64", "Enclavis Connect"].includes(basename(candidate))) return undefined;
  // Agents keep this path across upgrades, so an installed sidecar is named by
  // the stable link lifecycle install points at it, never its versioned file.
  // Attestation calls this again at each delivery. A sidecar outside the
  // runtime root, or a link that is missing or no longer resolves to the
  // running sidecar, is no helper at all.
  const root = connectDataRuntimeRoot();
  try {
    const sidecar = realpathSync(candidate);
    return sidecar.startsWith(realpathSync(root) + sep) && realpathSync(join(root, "connectd")) === sidecar ? join(root, "connectd") : undefined;
  } catch { return undefined; }
};
export interface AttachmentCredentialLeafV1 {
  readonly schema: "AttachmentCredentialLeafV1";
  readonly mode: AttachmentCredentialDeliveryModeV1;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly target?: string;
  readonly permissions?: number;
  readonly refreshBehavior: "per_request" | "cached";
  readonly removal: "remove_effect" | "revoke_store_entry";
}
export interface AttachmentCredentialBindingV1 {
  readonly schema: "AttachmentCredentialBindingV1";
  readonly attachmentId: string;
  readonly agentId: string;
  readonly generation: number;
  readonly toolkitId: string;
  readonly modelKey?: string;
  readonly toolKey?: "invoke";
}
export interface AttachmentCredentialEffectV1 {
  readonly schema: "AttachmentCredentialEffectV1";
  readonly binding: AttachmentCredentialBindingV1;
  readonly leaf: AttachmentCredentialLeafV1;
  readonly verifierDigest: string;
  readonly managedEffectDigest: string;
}

const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
export const credentialVerifierDigest = digest;
export const issueAttachmentCredential = (): string => randomBytes(32).toString("base64url");
export const attachmentCredentialLocator = (attachmentId: string, generation: number) => ({ kind: "attachment_credential" as const, account: digest(`com.enclavis.connect attachment ${attachmentId} ${generation}`) });
export const attachmentCredentialBindingDigest = (binding: AttachmentCredentialBindingV1): string => digest(JSON.stringify(binding));
export const attachmentCredentialEffectDigest = (leaf: AttachmentCredentialLeafV1, managedBytes: string | undefined): string => digest(JSON.stringify({ leaf, managedBytes: managedBytes === undefined ? "absent" : digest(managedBytes) }));
export const matchesAttachmentCredential = (secret: string, verifierDigest: string): boolean => {
  const actual = Buffer.from(digest(secret), "hex");
  const expected = Buffer.from(verifierDigest, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
};
/**
 * Takes a generation's secrets out of the store once nothing can use them: its
 * pass, and the sign in code builds before the header helper kept for Codex
 * under the same generation. A store that refuses is retried by the next
 * attach, repair or detach of that harness, and by credentials prune.
 */
export const forgetAttachmentSecrets = async (credentials: CredentialStore | undefined, row: { readonly attachmentId: string; readonly generation: number }): Promise<void> => {
  for (const locator of [attachmentCredentialLocator(row.attachmentId, row.generation), credentialLocator(`${row.attachmentId}:mcp-oauth`, "oauth_operation", row.generation)]) {
    try { await credentials?.remove(locator); } catch { console.error(JSON.stringify({ event: "attachment_credential_cleanup_deferred", generation: row.generation })); }
  }
};
export const readAttachmentCredential = async (credentials: CredentialStore, attachmentId: string, generation: number, verifierDigest: string): Promise<string | undefined> => {
  const secret = await credentials.read(attachmentCredentialLocator(attachmentId, generation));
  return secret !== undefined && matchesAttachmentCredential(secret, verifierDigest) ? secret : undefined;
};

export const resolveCurrentAttachmentCredential = async <T extends { attachmentId: string; agentId: string; generation: number; lifecycleState: string; verifierDigest?: string; credentialBindingDigest?: string }>(database: DatabaseSync, credentials: CredentialStore, token: string, rows: readonly T[] | (() => readonly T[]), allowStaging = false): Promise<T | undefined> => {
  const currentRows = (): readonly T[] => typeof rows === "function" ? rows() : rows;
  const eligible = (row: T): boolean => row.lifecycleState === "attached" || (allowStaging && row.lifecycleState === "staging");
  for (const candidate of currentRows().filter((row) => eligible(row) && row.verifierDigest !== undefined)) {
    if (candidate.verifierDigest === undefined || !matchesAttachmentCredential(token, candidate.verifierDigest)) continue;
    const stored = await readAttachmentCredential(credentials, candidate.attachmentId, candidate.generation, candidate.verifierDigest);
    const current = currentRows().find((row) => row.attachmentId === candidate.attachmentId && row.generation === candidate.generation && eligible(row) && row.verifierDigest === candidate.verifierDigest);
    if (stored === token && current !== undefined) return current;
  }
  return undefined;
};
