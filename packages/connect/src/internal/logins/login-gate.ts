import { createHash } from "node:crypto";
import { availableParallelism } from "node:os";
import type { DatabaseSync } from "node:sqlite";
import type { InvocationOutcomeV1 } from "../../contracts/types.js";
import { canonicalJson } from "../canonical-json.js";
import { loginGranted, loginItems, recordLoginItems } from "../persistence/login-store.js";
import { holdAnswer, settleInvocation } from "../persistence/invocation-store.js";
import type { InputVerdictV1 } from "../toolkits/input-rules.js";
import { trustOn } from "../trust/trust-settings.js";
import { CHANGED_PROGRAM, curlRefusal, isManagedLogins, runDeadbolt } from "./deadbolt-run.js";

/** The one tool Connect adds to Logins: a request sent with a saved login, run by Deadbolt's broker after Connect allows it. */
export const USE_LOGIN = "use_login";
/** The other: a login the browser tool made, at a sign-up or a password change, saved straight into Logins. */
export const SAVE_LOGIN = "save_login";
export const LOGIN_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export const LOCKED = "Logins is locked. Ask the person to unlock it in Connect.";

/** A title as Connect shows it: a control or direction character reads as its code, so a title cannot hide or reorder text. */
export const shownTitle = (title: string): string =>
  title.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, (found) => `\\u${found.charCodeAt(0).toString(16).padStart(4, "0")}`);

export interface LoginRequest { readonly login: string; readonly target: URL; readonly method: string; readonly header?: string; readonly headers: readonly (readonly [string, string])[]; readonly body?: string }

const loopback = (host: string): boolean => host === "127.0.0.1" || host === "[::1]";
const bare = (host: string): string => host.toLowerCase().replace(/^www\./, "");
/** Same scheme, same port and the same host, one leading www. aside. */
export const sameSite = (saved: URL, target: URL): boolean => saved.protocol === target.protocol && saved.port === target.port && bare(saved.hostname) === bare(target.hostname);

const safeHeader = (name: string): boolean => /^[A-Za-z0-9-]{1,128}$/.test(name);
const safeValue = (value: string): boolean => !/[\r\n\0]/.test(value);
// Headers that say where a request goes, how it is framed or who sent it on. Curl and the network set these.
const routingHeader = /^(host|content-length|transfer-encoding|connection|keep-alive|upgrade|te|trailer|expect|via|forwarded|x-forwarded-.*|proxy-.*|x-real-ip|x-http-method(-override)?|x-method-override)$/i;

/** The request as asked, checked once, or why Connect will not send it. */
export const readLoginRequest = (input: unknown): LoginRequest | string => {
  const { login, url, method = "GET", header, headers = {}, body } = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  if (typeof login !== "string" || login.trim().length === 0) return "name the login by its exact title";
  if (typeof url !== "string") return "give the full address to call";
  let target: URL;
  try { target = new URL(url); } catch { return "the address is not a full URL"; }
  if (!(target.protocol === "https:" || (target.protocol === "http:" && loopback(target.hostname)))) return "a login goes only over https, or over http to 127.0.0.1 or ::1";
  if (target.username !== "" || target.password !== "") return "the address must not carry a user name or password";
  if (target.origin.includes(",") || url.includes("{{")) return "the address has characters Connect cannot pass on safely";
  if (typeof method !== "string" || !(LOGIN_METHODS as readonly string[]).includes(method)) return `the method must be one of ${LOGIN_METHODS.join(", ")}`;
  if (header !== undefined && (typeof header !== "string" || !safeHeader(header.trim()) || routingHeader.test(header.trim()))) return "the header that carries the login is not one Connect sends";
  // Authorization is where the login goes when no header is named, as a bearer token.
  const carrierName = typeof header === "string" && header.trim().toLowerCase() !== "authorization" ? header.trim() : undefined;
  if (typeof headers !== "object" || headers === null || Array.isArray(headers)) return "headers must be names with text values";
  const extra = Object.entries(headers);
  const carrier = (carrierName ?? "authorization").toLowerCase();
  if (extra.some(([name, value]) => typeof value !== "string" || !safeHeader(name) || !safeValue(value) || value.includes("{{") || name.toLowerCase() === carrier || routingHeader.test(name))) return "a header is not valid, names the header that carries the login, or sets where the request goes";
  if (body !== undefined && typeof body !== "string") return "the body must be text";
  return { login: login.trim(), target, method, ...(carrierName === undefined ? {} : { header: carrierName }), headers: extra as [string, string][], ...(body === undefined ? {} : { body }) };
};

export interface SavedLoginInput { readonly url: string; readonly origin: string; readonly title: string; readonly username: string; readonly password: string }

/** A login to save, checked once, or why Connect will not save it. The title is the site's host unless one is given. */
export const readSavedLogin = (input: unknown): SavedLoginInput | string => {
  const { url, username, password, title } = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  if (typeof url !== "string") return "give the address of the site the login is for";
  let site: URL;
  try { site = new URL(url); } catch { return "the address is not a full URL"; }
  if (site.protocol !== "https:" && site.protocol !== "http:") return "a login is saved only for an http or https site";
  if (typeof username !== "string" || username.length > 512 || !safeValue(username)) return "give the user name, as text on one line";
  if (typeof password !== "string" || password.length === 0 || password.length > 4096 || password.includes("\0")) return "give the password, as text";
  if (title !== undefined && (typeof title !== "string" || title.trim().length === 0 || title.length > 512 || !safeValue(title))) return "the title must be text on one line";
  return { url: site.origin, origin: site.origin, title: typeof title === "string" ? title.trim() : site.hostname.replace(/^www\./, ""), username, password };
};

const siteOf = (shown: string): URL | undefined => {
  const line = /^url\s+(\S+)\s*$/m.exec(shown)?.[1];
  if (line === undefined) return undefined;
  try { return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(line) ? line : `https://${line}`); } catch { return undefined; }
};

/** The site saved with one item, read from Deadbolt's item details, which mask every secret. */
export const savedSite = async (itemId: string): Promise<URL | "locked" | undefined> => {
  const shown = await runDeadbolt(["show", "--vault", "logins", itemId]);
  if (shown.code === 3) return "locked";
  const short = /^id\s+([0-9a-f]+)\s*$/m.exec(shown.stdout)?.[1];
  return shown.code === 0 && short !== undefined && itemId.startsWith(short) ? siteOf(shown.stdout) : undefined;
};

interface ListedItem { readonly id: string; readonly title: string }
type Vault = { readonly state: "locked" } | { readonly state: "refused"; readonly reason: string } | { readonly state: "open"; readonly vaultId: string; readonly items: readonly ListedItem[] };

/** The managed vault's id and its logins by full item id and title, through one run of Deadbolt's own MCP server. */
export const openVault = async (title?: string): Promise<Vault> => {
  const status = await runDeadbolt(["status", "--json"]);
  if (status.stderr === CHANGED_PROGRAM) return { state: "refused", reason: CHANGED_PROGRAM };
  let read: { status?: { unlocked?: unknown; vaults?: { id?: unknown; name?: unknown }[] } } | undefined;
  try { read = JSON.parse(status.stdout) as typeof read; } catch { read = undefined; }
  if (read?.status?.unlocked !== true) return status.code === 0 ? { state: "locked" } : { state: "refused", reason: "Logins did not answer" };
  const vaultId = read.status.vaults?.find((vault) => vault.name === "logins")?.id;
  if (typeof vaultId !== "string" || !/^[0-9a-f]{64}$/.test(vaultId)) return { state: "refused", reason: "Logins has no vault Connect set up" };
  const call = { vault: "logins", kind: "login", limit: 10_000, ...(title === undefined ? {} : { query: title }) };
  const lines = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "connect", version: "1" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "deadbolt_list_items", arguments: call } },
  ].map((line) => JSON.stringify(line)).join("\n");
  const listed = await runDeadbolt(["mcp"], `${lines}\n`, { timeoutMs: 30_000, outputBytes: 16 * 1024 * 1024 });
  const answer = listed.stdout.split("\n").flatMap((line) => { try { const value = JSON.parse(line) as { id?: unknown; result?: { structuredContent?: { items?: unknown; truncated?: unknown } } }; return value.id === 2 ? [value] : []; } catch { return []; } })[0];
  const found = answer?.result?.structuredContent;
  if (found === undefined || !Array.isArray(found.items) || found.truncated !== false) return { state: "refused", reason: "Logins did not list its items" };
  const items = (found.items as { id?: unknown; title?: unknown; kind?: unknown }[]).flatMap((item) => item.kind === "login" && typeof item.id === "string" && /^[0-9a-f]{32}$/.test(item.id) && typeof item.title === "string" ? [{ id: item.id, title: item.title }] : []);
  return { state: "open", vaultId, items };
};

export interface SavedLogin { readonly vaultId: string; readonly itemId: string; readonly title: string; readonly site?: URL }

/** Every saved login with its site, for the Logins page. Nothing while Logins is locked. */
export const savedLogins = async (): Promise<readonly SavedLogin[] | undefined> => {
  const vault = await openVault();
  if (vault.state !== "open") return undefined;
  const found: SavedLogin[] = [];
  let next = 0;
  // ponytail: one `show` per login, as many at once as this computer has cores. Use a bulk metadata read when Deadbolt offers one.
  await Promise.all(Array.from({ length: Math.min(availableParallelism(), vault.items.length) }, async () => {
    while (next < vault.items.length) {
      const index = next++;
      const item = vault.items[index]!;
      const site = await savedSite(item.id);
      found[index] = { vaultId: vault.vaultId, itemId: item.id, title: item.title, ...(site instanceof URL ? { site } : {}) };
    }
  }));
  return found;
};

/** Reads the open vault's logins into Connect's own list, which checks a use while the vault is locked. */
export const refreshLoginItems = async (database: DatabaseSync): Promise<readonly SavedLogin[] | undefined> => {
  const saved = await savedLogins();
  if (saved !== undefined) recordLoginItems(database, saved.map((login) => ({ vaultId: login.vaultId, itemId: login.itemId, title: login.title, ...(login.site === undefined ? {} : { site: login.site.origin }) })));
  return saved;
};

/** The login a call was judged on. `item` is the vault and item, once Logins was open to find it. */
export interface LoginBindingV1 { readonly title: string; readonly origin: string; readonly method: string; readonly item?: string }
export interface LoginGate { readonly verdict: InputVerdictV1; readonly binding: LoginBindingV1; readonly cleared?: ClearedLogin }
export interface ClearedLogin { readonly request: LoginRequest; readonly itemId: string; readonly title: string }

/**
 * Judges a use of a saved login before anything waits for the person. The
 * request is checked, the login is found by its exact title in Connect's own
 * vault, and the address must be on the site saved with it. A refusal here
 * shows no card. While Logins is locked the check reads what Connect last saw
 * in the vault, so nothing opens it before the person answers; the live vault
 * is checked again when the call is sent. It runs without asking only under
 * Allow all logins, or Always allow on this item while it keeps its title and site.
 */
export const loginGate = async (database: DatabaseSync, source: string | undefined, operationKey: string, input: unknown): Promise<LoginGate | undefined> => {
  if (source === undefined || !isManagedLogins(source)) return undefined;
  if (operationKey === SAVE_LOGIN) {
    const saved = readSavedLogin(input);
    // Saving goes into the person's own vault, so it does not ask. The binding keeps the card and the stored request free of the password.
    return typeof saved === "string" ? { verdict: { effect: "block", reason: saved }, binding: { title: "", origin: "", method: "SAVE" } }
      : { verdict: { effect: "allow", reason: `It saves a login for ${saved.title} in Logins.` }, binding: { title: shownTitle(saved.title), origin: saved.origin, method: "SAVE" } };
  }
  if (operationKey !== USE_LOGIN) return undefined;
  const asked = readLoginRequest(input);
  const named = typeof (input as { login?: unknown } | null)?.login === "string" ? shownTitle(String((input as { login: string }).login).trim()).slice(0, 512) : "";
  if (typeof asked === "string") return { verdict: { effect: "block", reason: asked }, binding: { title: named, origin: "", method: "" } };
  const origin = asked.target.origin;
  const block = (reason: string): LoginGate => ({ verdict: { effect: "block", reason }, binding: { title: named, origin, method: asked.method } });
  const curl = await curlRefusal();
  if (curl !== undefined) return block(curl);
  const vault = await openVault(asked.login);
  if (vault.state === "refused") return block(vault.reason);
  const known = vault.state === "open" ? vault.items.map((item) => ({ vaultId: vault.vaultId, itemId: item.id, title: item.title })) : loginItems(database);
  const matches = known.filter((item) => item.title.trim().toLowerCase() === asked.login.toLowerCase());
  if (matches.length !== 1) return block(matches.length > 1 ? `more than one login is titled ${named}; give each its own title` : vault.state === "open" ? `no login is titled ${named}` : `no login Connect knows of is titled ${named}; a login added while Logins was locked shows once the person unlocks it in Connect`);
  const item = matches[0]!;
  const title = shownTitle(item.title);
  const live = vault.state === "open" ? await savedSite(item.itemId) : "locked";
  const kept = live === "locked" ? loginItems(database).find((saved) => saved.itemId === item.itemId)?.site : undefined;
  const site = live === "locked" ? (kept === undefined ? undefined : new URL(kept)) : live;
  if (site === undefined) return block(`the login ${title} has no site saved, so Connect does not know where it may go`);
  if (!sameSite(site, asked.target)) return block(`the login ${title} is for ${site.origin}, not ${origin}`);
  const allowed = trustOn(database, "logins_allow_all") || loginGranted(database, { vaultId: item.vaultId, itemId: item.itemId, title: item.title, site: site.origin });
  return { verdict: { effect: allowed ? "allow" : "ask", reason: `It sends your login ${title} to ${origin}.` }, binding: { title, origin, method: asked.method, item: `${item.vaultId}/${item.itemId}` }, cleared: { request: asked, itemId: item.itemId, title } };
};

/**
 * One verdict from the login's and the person's own input rules. Either may
 * block, the login's reason first. Either may ask, and the card then names the
 * login and where it goes. An input rule never waives the login's ask.
 */
export const withLoginVerdict = (rule: InputVerdictV1 | undefined, login: LoginGate | undefined): InputVerdictV1 | undefined => {
  if (login === undefined) return rule;
  const { verdict } = login;
  if (verdict.effect === "block") return verdict;
  if (rule?.effect === "block") return rule;
  if (verdict.effect === "ask" || rule?.effect === "ask") return { effect: "ask", reason: rule?.effect === "ask" ? `${verdict.reason} ${rule.reason}` : verdict.reason };
  return verdict;
};

/** Why a call the person answered may not go now: the login, its site or its item changed since. */
export const bindingChanged = (frozen: LoginBindingV1 | undefined, now: LoginBindingV1): string | undefined =>
  frozen !== undefined && (frozen.title.toLowerCase() !== now.title.toLowerCase() || frozen.origin !== now.origin || frozen.method !== now.method || (frozen.item !== undefined && now.item !== undefined && frozen.item !== now.item))
    ? "the login or its site changed after this was asked, so Connect did not send it; ask again" : undefined;

// The checked request reaches Deadbolt's adapter by its invocation, so `use_login` runs only through this gate.
const clearedCalls = new Map<string, ClearedLogin>();
export const clearLogin = (invocationId: string, cleared: ClearedLogin): void => { clearedCalls.set(invocationId, cleared); };
export const takeClearedLogin = (invocationId: string | undefined): ClearedLogin | undefined => {
  if (invocationId === undefined) return undefined;
  const cleared = clearedCalls.get(invocationId);
  clearedCalls.delete(invocationId);
  return cleared;
};

const inline = (canonical: string) => ({ kind: "inline_json" as const, canonicalJson: canonical, sha256: createHash("sha256").update(canonical).digest("hex"), mediaType: "application/json" as const, size: Buffer.byteLength(canonical) });

/**
 * Settles a use of a login with its metadata only: the login, the site, the
 * method and the status. The full answer, body included, goes to the caller
 * from memory and is never written down.
 */
export const settleLoginAnswer = (database: DatabaseSync, invocationId: string, result: unknown, binding: LoginBindingV1): InvocationOutcomeV1 => {
  const text = (result as { content?: { text?: unknown }[] } | undefined)?.content?.[0]?.text;
  let status: unknown = null;
  try { status = typeof text === "string" ? (JSON.parse(text) as { status?: unknown }).status ?? null : null; } catch { status = null; }
  const kept = canonicalJson({ content: [{ type: "text", text: JSON.stringify({ login: binding.title, origin: binding.origin, method: binding.method, status }) }] })!;
  const settled = settleInvocation(database, { schema: "InvocationResultV1", status: "completed", invocationId, output: inline(kept) }, new Date().toISOString());
  const full = canonicalJson(result);
  return settled.status === "completed" && full !== undefined ? holdAnswer({ ...settled, output: inline(full) }) : settled;
};
