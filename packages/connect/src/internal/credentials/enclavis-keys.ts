/*
 * Keys a member typed into Enclavis and handed to this Mac over their own browser link (connection.key.store).
 * An API key is a normal tool source: its secret sits in the connection credential store under the row's
 * api_key locator, and code mode's catalogue.fetch sends it the way the service wants (its auth), only under
 * its apiBases. An OAuth refresh token is kept against the cloud's connectionId and goes back to the cloud
 * only inside a want over the sealed link. No value is ever written to a log, Activity, evidence or the ledger.
 */
import { credentialLocator, type CredentialLocator } from "./os-credential-store.js";
import { underBases } from "./cloud-lease.js";
import type { CredentialPlacement } from "../upstream/credential-egress.js";

export type KeyAuth = { readonly place: "header"; readonly name: string; readonly prefix: string } | { readonly place: "query"; readonly name: string } | { readonly place: "basic" };
/** What a key row keeps beside its secret, in the row's server column: never a secret. */
export interface KeyTerms { readonly service: string; readonly apiBases: readonly string[]; readonly auth: KeyAuth }

/** A key row's account label: the cloud's connectionId after this prefix. */
export const KEY_ACCOUNT_PREFIX = "enclavis-key:";
export const keyConnectionOf = (accountLabel: string | undefined): string | undefined => accountLabel?.startsWith(KEY_ACCOUNT_PREFIX) ? accountLabel.slice(KEY_ACCOUNT_PREFIX.length) : undefined;
export const keyLabel = (service: string): string => `${service} key, from Enclavis`;

const headerName = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const notKeyHeaders = new Set(["host", "cookie", "content-length", "content-type", "proxy-authorization"]);
export const keyAuth = (value: unknown): value is KeyAuth => {
  const auth = typeof value === "object" && value !== null && !Array.isArray(value) ? value as Readonly<Record<string, unknown>> : undefined;
  const keys = Object.keys(auth ?? {}).sort().join();
  if (auth?.place === "basic") return keys === "place";
  if (auth?.place === "query") return keys === "name,place" && typeof auth.name === "string" && /^[A-Za-z0-9._~-]{1,64}$/.test(auth.name);
  return auth?.place === "header" && keys === "name,place,prefix" && typeof auth.name === "string" && headerName.test(auth.name) && !notKeyHeaders.has(auth.name.toLowerCase())
    && typeof auth.prefix === "string" && /^[\x20-\x7e]{0,32}$/.test(auth.prefix);
};
/** A basic key's secret: the JSON {username, password}. */
export const basicSecret = (secret: string): { readonly username: string; readonly password: string } | undefined => {
  try {
    const read = JSON.parse(secret) as Readonly<Record<string, unknown>>;
    return Object.keys(read).sort().join() === "password,username" && typeof read.username === "string" && /^[^:\r\n]{1,256}$/.test(read.username) && typeof read.password === "string" && /^[^\r\n]{1,1024}$/.test(read.password) ? { username: read.username, password: read.password } : undefined;
  } catch { return undefined; }
};

export const keyTermsOf = (server: string | undefined): KeyTerms | undefined => {
  try { const read = JSON.parse(server ?? "null") as KeyTerms | null; return read !== null && Array.isArray(read.apiBases) && keyAuth(read.auth) ? read : undefined; } catch { return undefined; }
};
export const keyHosts = (terms: KeyTerms): readonly string[] => [...new Set(terms.apiBases.map((base) => new URL(base).host))];
export const keyAddressRefusal = (terms: KeyTerms, url: string): string | undefined => underBases(terms.apiBases, url) ? undefined : `Enclavis lets the ${terms.service} key reach only ${terms.apiBases.join(", ")}, so Connect did not send this call.`;

/** The one place the stand in may go: the egress swaps it there and nowhere else. */
export const keyPlacement = (auth: KeyAuth): CredentialPlacement => auth.place === "query" ? { in: "query", name: auth.name } : { in: "header", name: auth.place === "basic" ? "authorization" : auth.name.toLowerCase() };
/** The value the stand in stands for: the key, or for basic "username:password". */
export const keyValue = (auth: KeyAuth, stored: string | undefined): string | undefined => {
  if (stored === undefined || auth.place !== "basic") return stored;
  const basic = basicSecret(stored);
  return basic === undefined ? undefined : `${basic.username}:${basic.password}`;
};
/** Puts the stand in where the service wants the key, replacing anything the program put there. */
export const placeKey = (auth: KeyAuth, handle: string, url: string, headers: Readonly<Record<string, string>>): { readonly url: string; readonly headers: Readonly<Record<string, string>> } => {
  if (auth.place === "query") { const target = new URL(url); target.searchParams.set(auth.name, handle); return { url: target.href, headers }; }
  const name = auth.place === "basic" ? "authorization" : auth.name.toLowerCase();
  const kept = Object.fromEntries(Object.entries(headers).filter(([each]) => each.toLowerCase() !== name));
  return { url, headers: { ...kept, [name]: auth.place === "basic" ? `Basic ${Buffer.from(handle, "utf8").toString("base64")}` : `${auth.prefix}${handle}` } };
};

/** Where an OAuth refresh token for one of the cloud's connections is kept, found again when its offer comes. */
export const refreshLocator = (cloudConnectionId: string): CredentialLocator => credentialLocator(cloudConnectionId, "oauth_grant", 1);
/**
 * The refresh tokens stored since Connect started, by the cloud's connectionId, with their service.
 * ponytail: in memory, so after a restart key.list shows only the ones whose offer has come; persist when that matters.
 */
export const refreshKeys = new Map<string, string>();
