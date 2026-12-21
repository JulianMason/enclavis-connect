import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";

import { HARNESS_SIGN_IN_POLICY } from "../../contracts/harness-sign-in-policy.js";
import { OAUTH_SUBSCRIPTIONS } from "../../contracts/oauth-subscriptions.js";
import type { ConnectionSnapshotV1, HarnessSignInProblemV1, HarnessSignInV1 } from "../../contracts/types.js";
import { connectEnvironment } from "../lifecycle/connect-environment.js";
import { requireUsableKeychain } from "./keychain-state.js";
import { credentialLocator, type CredentialLocator, type CredentialStore } from "./os-credential-store.js";

/*
 * Plan sign ins a harness on this Mac already holds. Connect keeps a reference to the harness's own
 * store, never the token, and reads the current access token each time it calls. It never renews:
 * the harness renews its own sign in, so the refresh token the harness holds is never spent here.
 * Detection reads files only. The Keychain is read only for a source the person chose to use.
 */

type Token = { readonly accessToken: string; readonly expiresAt?: number; readonly accountId?: string; readonly planLabel?: string };
type Json = Record<string, unknown>;
interface Source {
  readonly harness: string;
  readonly plan: keyof typeof OAUTH_SUBSCRIPTIONS;
  readonly files: () => readonly string[];
  readonly token: (json: Json) => Token | undefined;
  /** The Keychain item the harness keeps instead of a file, and the token-free file that says it is signed in. */
  readonly keychain?: () => { readonly service: string; readonly account: string; readonly signedIn: string };
}

const object = (value: unknown): Json | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : undefined;
const text = (value: unknown): string | undefined => typeof value === "string" && value.length > 0 && value.length <= 16_384 ? value : undefined;
const claims = (jwt: unknown): Json | undefined => { try { return object(JSON.parse(Buffer.from(String(jwt).split(".")[1] ?? "", "base64url").toString("utf8"))); } catch { return undefined; } };
const jwtExpiry = (jwt: string): number | undefined => { const exp = claims(jwt)?.exp; return typeof exp === "number" && exp > 0 ? exp * 1000 : undefined; };
const home = (variable: string, ...fallback: string[]): string => process.env[variable]?.trim() || join(homedir(), ...fallback);
const piToken = (entry: unknown): Token | undefined => {
  const value = object(entry);
  const accessToken = value?.type === "oauth" ? text(value.access) : undefined;
  return accessToken === undefined ? undefined : { accessToken, ...(typeof value!.expires === "number" ? { expiresAt: value!.expires } : {}), ...(text(value!.accountId) ? { accountId: text(value!.accountId) } : {}) };
};

/* Where each harness keeps its sign in, as its own source or docs say (read 2026-12-07). */
const SOURCES: Readonly<Record<string, Source>> = {
  codex: {
    harness: "Codex", plan: "codex_subscription",
    files: () => [join(home("CODEX_HOME", ".codex"), "auth.json")],
    token: (json) => {
      const tokens = object(json.tokens);
      const accessToken = text(tokens?.access_token);
      if (accessToken === undefined) return undefined;
      const plan = object(claims(tokens!.id_token)?.["https://api.openai.com/auth"])?.chatgpt_plan_type;
      return { accessToken, ...(jwtExpiry(accessToken) === undefined ? {} : { expiresAt: jwtExpiry(accessToken) }), ...(text(tokens!.account_id) ? { accountId: text(tokens!.account_id) } : {}), ...(text(plan) ? { planLabel: text(plan) } : {}) };
    },
  },
  claude: {
    harness: "Claude Code", plan: "claude_subscription",
    files: () => [join(home("CLAUDE_CONFIG_DIR", ".claude"), ".credentials.json")],
    token: (json) => {
      const oauth = object(json.claudeAiOauth);
      const accessToken = text(oauth?.accessToken);
      return accessToken === undefined ? undefined : { accessToken, ...(typeof oauth!.expiresAt === "number" ? { expiresAt: oauth!.expiresAt } : {}), ...(text(oauth!.subscriptionType) ? { planLabel: text(oauth!.subscriptionType) } : {}) };
    },
    keychain: () => {
      const folder = process.env.CLAUDE_CONFIG_DIR?.trim();
      return {
        service: folder ? `Claude Code-credentials-${createHash("sha256").update(resolve(folder)).digest("hex").slice(0, 8)}` : "Claude Code-credentials",
        account: process.env.USER?.trim() || userInfo().username,
        signedIn: folder ? join(folder, ".claude.json") : join(homedir(), ".claude.json"),
      };
    },
  },
  pi_codex: { harness: "Pi", plan: "codex_subscription", files: () => [join(home("PI_CODING_AGENT_DIR", ".pi", "agent"), "auth.json")], token: (json) => piToken(json["openai-codex"]) },
  pi_claude: { harness: "Pi", plan: "claude_subscription", files: () => [join(home("PI_CODING_AGENT_DIR", ".pi", "agent"), "auth.json")], token: (json) => piToken(json.anthropic) },
  kimi: {
    harness: "Kimi CLI", plan: "kimi_code",
    files: () => [join(home("KIMI_SHARE_DIR", ".kimi"), "credentials", "kimi-code.json"), join(home("KIMI_CODE_HOME", ".kimi-code"), "credentials", "kimi-code.json")],
    token: (json) => {
      const accessToken = text(json.access_token);
      return accessToken === undefined ? undefined : { accessToken, ...(typeof json.expires_at === "number" ? { expiresAt: Math.round(json.expires_at * 1000) } : {}) };
    },
  },
};

const parsed = (value: string): Json | undefined => { try { return object(JSON.parse(value)); } catch { return undefined; } };
const readJson = (path: string): Json | undefined => { try { return parsed(readFileSync(path, "utf8")); } catch { return undefined; } };
const fromFiles = (source: Source): Token | undefined => source.files().map(readJson).map((json) => json === undefined ? undefined : source.token(json)).find((token) => token !== undefined);
/* A Keychain item is read only on a Mac desktop, where the person is there to answer macOS. */
const keychainOf = (source: Source) => process.platform === "darwin" && !connectEnvironment.noMacDesktop() ? source.keychain?.() : undefined;

const policyOf = (source: Source) => HARNESS_SIGN_IN_POLICY[OAUTH_SUBSCRIPTIONS[source.plan].provider];
/** Why Connect does not offer a harness's sign in, when the provider policy says not to. */
export const harnessSignInRefused = (key: string): string | undefined => {
  const policy = Object.hasOwn(SOURCES, key) ? policyOf(SOURCES[key]!) : undefined;
  return policy?.offered ? undefined : policy?.warning ?? "Connect does not offer that sign in.";
};

const found = (key: string, source: Source): HarnessSignInV1 | undefined => {
  const plan = OAUTH_SUBSCRIPTIONS[source.plan];
  const policy = policyOf(source);
  if (!policy?.offered) return undefined;
  const token = fromFiles(source);
  const keychain = token === undefined ? keychainOf(source) : undefined;
  if (token === undefined && (keychain === undefined || object(readJson(keychain.signedIn)?.oauthAccount) === undefined)) return undefined;
  return { source: key, harness: source.harness, provider: plan.provider, plan: plan.product, profile: plan.profile, endpoint: plan.modelEndpoint, ticked: policy.ticked, ...(policy.warning === undefined ? {} : { warning: policy.warning }), keychain: token === undefined, ...(token?.planLabel === undefined ? {} : { planLabel: token.planLabel }), ...(token?.expiresAt !== undefined && token.expiresAt <= Date.now() ? { expired: true as const } : {}) };
};

// ponytail: a 10 second memo, since the status poll asks often and ~/.claude.json can be large.
let memo: { readonly at: number; readonly list: readonly HarnessSignInV1[] } | undefined;
/** The plan sign ins harnesses on this Mac hold, with no token. Reads files only, never the Keychain. */
export const findHarnessSignIns = (): readonly HarnessSignInV1[] => {
  if (memo === undefined || Date.now() - memo.at > 10_000) memo = { at: Date.now(), list: Object.entries(SOURCES).flatMap(([key, source]) => found(key, source) ?? []) };
  return memo.list;
};
export const harnessSignIn = (key: string): HarnessSignInV1 | undefined => Object.hasOwn(SOURCES, key) ? found(key, SOURCES[key]!) : undefined;
/** A sign in a harness keeps in a file that has run out. Reads the file only, never the Keychain. */
export const harnessSignInExpired = (key: string): boolean => {
  const token = Object.hasOwn(SOURCES, key) ? fromFiles(SOURCES[key]!) : undefined;
  return token?.expiresAt !== undefined && token.expiresAt <= Date.now();
};

/** What Connect stores for a borrowed sign in: where to read it, not the token. */
export const harnessReference = (key: string): string => JSON.stringify({ harnessSignIn: key });
const referenceOf = (stored: string | undefined): string | undefined => {
  if (stored === undefined || !stored.startsWith("{\"harnessSignIn\"")) return undefined;
  const key = parsed(stored)?.harnessSignIn;
  return typeof key === "string" && Object.hasOwn(SOURCES, key) ? key : undefined;
};

const readKeychain = (service: string, account: string): Promise<{ readonly code: number; readonly stdout: string }> => new Promise((done) => {
  execFile("/usr/bin/security", ["find-generic-password", "-s", service, "-a", account, "-w"], { timeout: 15_000, encoding: "utf8" }, (error, stdout) => done({ code: error === null ? 0 : typeof error.code === "number" ? error.code : 1, stdout }));
});

// ponytail: a 10 minute memo, since a cloud computer link asks for its handover digest every 10 seconds.
let keychainMemo: { readonly at: number; readonly text: string | undefined } | undefined;
/**
 * The whole sign in a harness keeps, as its file holds it, or its Keychain item when there is no file. Only the
 * cloud computer handover reads it, so the owner's computer in the cloud holds the same sign in. Codex and Claude Code.
 */
export const harnessSignInText = async (key: "codex" | "claude"): Promise<string | undefined> => {
  const source = SOURCES[key]!;
  try { return readFileSync(source.files()[0]!, "utf8"); } catch { /* no file: the Keychain may hold it */ }
  const item = keychainOf(source);
  if (item === undefined) return undefined;
  if (keychainMemo === undefined || Date.now() - keychainMemo.at > 600_000) {
    const read = await requireUsableKeychain().then(() => readKeychain(item.service, item.account), () => ({ code: -1, stdout: "" }));
    keychainMemo = { at: Date.now(), text: read.code === 0 && parsed(read.stdout.trim()) !== undefined ? read.stdout.trim() : undefined };
  }
  return keychainMemo.text;
};

export type BorrowingCredentialStore = CredentialStore & {
  /** The harness a stored sign in is borrowed from, and what is wrong with it now. Never reads the Keychain. */
  borrowed(locator: CredentialLocator): Promise<{ readonly source: string; readonly harness: string; readonly problem?: HarnessSignInProblemV1 } | undefined>;
};

/**
 * Resolves a stored reference to a grant made from the harness's current token, with no refresh
 * material, token address or revocation address. So Connect calls with it until it runs out, then
 * asks the harness's store again, and removing it never signs the harness out.
 */
export const borrowHarnessSignIns = (store: CredentialStore): BorrowingCredentialStore => {
  const problems = new Map<string, HarnessSignInProblemV1>();
  const keychainHeld = new Map<string, Token>();
  /* Undefined: a Keychain sign in not read since Connect started, so nothing is known about it yet. */
  const current = async (key: string, keychain: boolean): Promise<Token | HarnessSignInProblemV1 | undefined> => {
    const source = SOURCES[key]!;
    // The policy is read again on every use, so a sign in stored while it was offered stops when it no longer is.
    if (!policyOf(source)?.offered) return "not_offered";
    const token = fromFiles(source);
    if (token !== undefined) return token.expiresAt !== undefined && token.expiresAt <= Date.now() ? "expired" : token;
    const item = keychainOf(source);
    if (item === undefined) return "signed_out";
    const held = keychainHeld.get(key);
    if (held !== undefined && (held.expiresAt === undefined || held.expiresAt > Date.now())) return held;
    if (!keychain) return held === undefined ? problems.get(key) : "expired";
    keychainHeld.delete(key);
    const read = await requireUsableKeychain().then(() => readKeychain(item.service, item.account), () => ({ code: -1, stdout: "" }));
    // 44 is errSecItemNotFound: the harness holds no sign in. Anything else is macOS saying no.
    if (read.code !== 0) return read.code === 44 ? "signed_out" : "keychain_denied";
    const fresh = source.token(parsed(read.stdout.trim()) ?? {});
    if (fresh === undefined) return "signed_out";
    if (fresh.expiresAt !== undefined && fresh.expiresAt <= Date.now()) return "expired";
    keychainHeld.set(key, fresh);
    return fresh;
  };
  const resolveGrant = async (key: string): Promise<string | undefined> => {
    const token = await current(key, true) ?? "signed_out";
    if (typeof token === "string") { problems.set(key, token); return undefined; }
    problems.delete(key);
    return JSON.stringify({ accessToken: token.accessToken, ...(token.expiresAt === undefined ? {} : { expiresAt: new Date(token.expiresAt).toISOString() }), ...(token.accountId === undefined ? {} : { accountId: token.accountId }) });
  };
  return {
    put: (locator, secret) => store.put(locator, secret),
    present: (locator) => store.present(locator),
    remove: (locator) => store.remove(locator),
    read: async (locator) => {
      const stored = await store.read(locator);
      const key = locator.kind === "oauth_grant" ? referenceOf(stored) : undefined;
      return key === undefined ? stored : await resolveGrant(key);
    },
    borrowed: async (locator) => {
      const key = referenceOf(await store.read(locator).catch(() => undefined));
      if (key === undefined) return undefined;
      const now = await current(key, false);
      return { source: key, harness: SOURCES[key]!.harness, ...(typeof now === "string" ? { problem: now } : {}) };
    },
  };
};

/** Adds to a snapshot the harness sign ins no connection uses yet, and marks each borrowed connection. */
export const withHarnessSignIns = <Owner extends { snapshot(query: never): Promise<ConnectionSnapshotV1> }>(owner: Owner, credentials: BorrowingCredentialStore): Owner => ({
  ...owner,
  snapshot: async (query: never) => {
    const snapshot = await owner.snapshot(query);
    const used = new Set<string>();
    const models = await Promise.all(snapshot.models.map(async (model) => {
      if (model.detail?.credentialMethod !== "oauth") return model;
      const borrowed = await credentials.borrowed(credentialLocator(model.connectionId, "oauth_grant", model.generation));
      if (borrowed === undefined) return model;
      used.add(borrowed.source);
      return { ...model, detail: { ...model.detail, borrowedFrom: { harness: borrowed.harness, ...(borrowed.problem === undefined ? {} : { problem: borrowed.problem }) } } };
    }));
    /* One plan sign in per plan: a plan already connected, borrowed or signed in, is not offered again. */
    const harnessSignIns = findHarnessSignIns().filter((item) => !used.has(item.source) && !snapshot.models.some((model) => item.profile === "generic_oauth" ? model.detail?.endpoint === item.endpoint : model.detail?.subscriptionProfile === item.profile));
    return { ...snapshot, models, ...(harnessSignIns.length === 0 ? {} : { harnessSignIns }) } as ConnectionSnapshotV1;
  },
});
