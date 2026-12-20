/*
 * Keys a member typed into Enclavis and handed to this Mac over their own browser link (connection.key.store).
 * An API key is a normal tool source: its secret sits in the connection credential store under the row's
 * api_key locator, and code mode's catalogue.fetch sends it the way the service wants (its auth), only under
 * its apiBases. An OAuth refresh token is kept against the cloud's connectionId and goes back to the cloud
 * only inside a want over the sealed link. No value is ever written to a log, Activity, evidence or the ledger.
 */
import type { DatabaseSync } from "node:sqlite";
import { credentialLocator, type CredentialLocator, type CredentialStore } from "./os-credential-store.js";
import { dropToken, underBases } from "./cloud-lease.js";
import type { CredentialPlacement } from "../upstream/credential-egress.js";

export type KeyAuth = { readonly place: "header"; readonly name: string; readonly prefix: string } | { readonly place: "query"; readonly name: string } | { readonly place: "basic" };
/** What a key row keeps beside its secret, in the row's server column: never a secret. */
export interface KeyTerms { readonly service: string; readonly serviceName?: string; readonly apiBases: readonly string[]; readonly auth: KeyAuth }
/** The name the member saw in Enclavis, or the service key when none came. */
export const keyName = (terms: Pick<KeyTerms, "service" | "serviceName">): string => terms.serviceName ?? terms.service;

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
export const keyAddressRefusal = (terms: KeyTerms, url: string): string | undefined => underBases(terms.apiBases, url) ? undefined : `Enclavis lets the ${keyName(terms)} key reach only ${terms.apiBases.join(", ")}, so Connect did not send this call.`;

/** The one place the stand in may go: the egress swaps it there and nowhere else. */
export const keyPlacement = (auth: KeyAuth): CredentialPlacement => auth.place === "query" ? { in: "query", name: auth.name } : { in: "header", name: auth.place === "basic" ? "authorization" : auth.name.toLowerCase() };
/** The value the stand in stands for: the key, or for basic "username:password". */
export const keyValue = (auth: KeyAuth, stored: string | undefined): string | undefined => {
  if (stored === undefined || auth.place !== "basic") return stored;
  const basic = basicSecret(stored);
  return basic === undefined ? undefined : `${basic.username}:${basic.password}`;
};
/** For basic, the password alone and the username alone, hidden too in what comes back (values under 8 characters stay). */
export const keyParts = (auth: KeyAuth): ((value: string) => readonly string[]) | undefined => auth.place !== "basic" ? undefined : (value) => [value.slice(value.indexOf(":") + 1), value.slice(0, value.indexOf(":"))];
/** Puts the stand in where the service wants the key, replacing anything the program put there. */
export const placeKey = (auth: KeyAuth, handle: string, url: string, headers: Readonly<Record<string, string>>): { readonly url: string; readonly headers: Readonly<Record<string, string>> } => {
  if (auth.place === "query") { const target = new URL(url); target.searchParams.set(auth.name, handle); return { url: target.href, headers }; }
  const name = auth.place === "basic" ? "authorization" : auth.name.toLowerCase();
  const kept = Object.fromEntries(Object.entries(headers).filter(([each]) => each.toLowerCase() !== name));
  return { url, headers: { ...kept, [name]: auth.place === "basic" ? `Basic ${Buffer.from(handle, "utf8").toString("base64")}` : `${auth.prefix}${handle}` } };
};

/** Says in Activity that a key was added or removed, by the member's web or the team cloud. Never a value. */
export const noteKey = (database: DatabaseSync, from: "browser" | "cloud", done: "added" | "removed", name: string): void => {
  database.prepare("INSERT INTO trust_changes (scope, key, value_json, origin, note, at) VALUES (?, 'key_change', ?, 'person', ?, ?)")
    .run(from, JSON.stringify(done), `${done === "added" ? "Added" : "Removed"} ${name} key from Enclavis`, new Date().toISOString());
};

/** Where an OAuth refresh token for one of the cloud's connections is kept, found again when its offer comes. */
export const refreshLocator = (cloudConnectionId: string): CredentialLocator => credentialLocator(cloudConnectionId, "oauth_grant", 1);
/** The refresh tokens Connect holds, by the cloud's connectionId, with service key and name. It sits beside them in the credential store, so it outlives a restart, and holds no token. */
const refreshIndex = (): CredentialLocator => credentialLocator("enclavis-refresh-tokens", "oauth_grant", 1);
export type HeldRefresh = Readonly<Record<string, { readonly service: string; readonly name: string }>>;
export const heldRefreshTokens = async (credentials: CredentialStore): Promise<HeldRefresh> => JSON.parse(await credentials.read(refreshIndex()) ?? "{}") as HeldRefresh;
// One change to the held tokens at a time, so a rotation cannot bring back a token a removal just deleted.
let editing: Promise<unknown> = Promise.resolve();
const edit = <T>(work: () => Promise<T>): Promise<T> => { const run = editing.then(work); editing = run.catch(() => undefined); return run; };

export const holdRefreshToken = (credentials: CredentialStore, id: string, service: string, name: string, token: string): Promise<void> => edit(async () => {
  await credentials.put(refreshLocator(id), token);
  await credentials.put(refreshIndex(), JSON.stringify({ ...await heldRefreshTokens(credentials), [id]: { service, name } }));
});
/** A rotated token replaces a held one. With none held, Connect keeps none. */
export const rotateRefreshToken = (credentials: CredentialStore, id: string, token: string): Promise<void> => edit(async () => {
  if (Object.hasOwn(await heldRefreshTokens(credentials), id)) await credentials.put(refreshLocator(id), token);
});
/** Deletes the chosen held tokens at once, each with its Activity row, and answers their connectionIds. */
export const dropRefreshTokens = (database: DatabaseSync, credentials: CredentialStore, from: "browser" | "cloud", chosen: (id: string) => boolean): Promise<readonly string[]> => edit(async () => {
  const held = await heldRefreshTokens(credentials);
  const gone = Object.keys(held).filter(chosen);
  for (const id of gone) { await credentials.remove(refreshLocator(id)); dropToken(id); noteKey(database, from, "removed", held[id]!.name); }
  const kept = Object.fromEntries(Object.entries(held).filter(([id]) => !gone.includes(id)));
  if (gone.length > 0) await (Object.keys(kept).length === 0 ? credentials.remove(refreshIndex()) : credentials.put(refreshIndex(), JSON.stringify(kept)));
  return gone;
});
