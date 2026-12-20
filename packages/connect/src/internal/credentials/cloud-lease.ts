/*
 * Access tokens the Enclavis team cloud leases for the accounts it offered this Mac. The cloud keeps the
 * OAuth apps, secrets and refresh tokens. Connect asks for a token only when a tool call needs one, and
 * keeps it in memory until its expiresAt minus 60 s. A token is never written to disk, a log, Activity,
 * evidence or the ledger. A new offer without a connection, or the cloud's removal, drops its token at once.
 */
import { randomUUID } from "node:crypto";

export type CloudState = "ready" | "reauth_needed" | "revoked";
export type CloudRefusal = "reauth_needed" | "revoked" | "not_shared" | "scope_missing";
export interface CloudOffer {
  readonly connectionId: string; readonly service: string; readonly serviceName: string; readonly account: string;
  readonly apiBases: readonly string[]; readonly scopes: readonly string[]; readonly headers?: Readonly<Record<string, string>>; readonly state: CloudState;
}
export interface CloudWant { readonly wantId: string; readonly connectionId: string; readonly scopes: readonly string[] }
export type CloudBearer = { readonly secret: string } | { readonly refused: string };

/** A connection the cloud offered, as its tool_connections row marks it. */
export const CLOUD_ACCOUNT_PREFIX = "enclavis:";
export const cloudConnectionOf = (accountLabel: string | undefined): string | undefined => accountLabel?.startsWith(CLOUD_ACCOUNT_PREFIX) ? accountLabel.slice(CLOUD_ACCOUNT_PREFIX.length) : undefined;
export const cloudLabel = (serviceName: string, account: string): string => `${serviceName}: ${account.slice(0, 100)}, from Enclavis`;
const labelParts = (label: string) => /^(.*?): (.*), from Enclavis$/.exec(label);
/** The account a cloud connection's label names, for Activity: "Used <account> from Enclavis". */
export const cloudUse = (label: string): string => `Used ${labelParts(label)?.[2] ?? label} from Enclavis`;

const refusalLine = (refusal: CloudRefusal, { serviceName, account }: Pick<CloudOffer, "serviceName" | "account">): string => ({
  reauth_needed: `Sign in to ${serviceName} again in Enclavis for ${account}.`,
  revoked: `${account} was disconnected in Enclavis. Connect it again in Enclavis.`,
  not_shared: `${account} is not shared with this Mac. Share it in Enclavis.`,
  scope_missing: `${account} has not allowed this in Enclavis. Connect it again in Enclavis and allow it.`,
})[refusal];
const silentLine = (serviceName: string): string => `Enclavis did not answer for ${serviceName}. Open Enclavis and check the account is connected.`;

/** Whether url lies under one of these apiBases: the same origin, and the base's path or below it. */
export const underBases = (apiBases: readonly string[], url: string): boolean => apiBases.some((base) => {
  let target: URL, root: URL;
  try { target = new URL(url); root = new URL(base); } catch { return false; }
  const prefix = root.pathname.replace(/\/+$/, "");
  return target.origin === root.origin && (prefix === "" || target.pathname === prefix || target.pathname.startsWith(`${prefix}/`));
});

const leaseWithinMs = 20_000;
const offers = new Map<string, CloudOffer>();
const tokens = new Map<string, { readonly secret: string; readonly timer: NodeJS.Timeout }>();
const open = new Map<string, { readonly want: CloudWant; readonly offer: CloudOffer; readonly settle: (bearer: CloudBearer) => void }>();
const asking = new Map<string, Promise<CloudBearer>>();
let queued: CloudWant[] = [];
const holders: ((wants: CloudWant[]) => void)[] = [];

/** Drops one connection's held token, so its next call raises a new want. */
export const dropToken = (connectionId: string): void => { clearTimeout(tokens.get(connectionId)?.timer); tokens.delete(connectionId); };

/** The cloud's full snapshot replaces the last one. A connection missing from it, or not ready, loses its token and any wait. */
export const setCloudOffers = (next: readonly CloudOffer[]): void => {
  offers.clear();
  for (const offer of next) offers.set(offer.connectionId, offer);
  for (const connectionId of [...tokens.keys()]) if (offers.get(connectionId)?.state !== "ready") dropToken(connectionId);
  for (const { want, offer, settle } of [...open.values()]) if (!offers.has(want.connectionId)) settle({ refused: refusalLine("revoked", offer) });
  queued = queued.filter((want) => offers.has(want.connectionId));
};

/** The service the cloud's current offer names for a connection. */
export const offeredService = (connectionId: string): string | undefined => offers.get(connectionId)?.service;

/** The cloud was removed: nothing it offered or leased stays. */
export const dropCloudLeases = (): void => setCloudOffers([]);

/** The wants the cloud's held query takes, at once if a tool call is waiting, else the first within ms, else none. */
export const takeCloudWants = (ms = 40_000): Promise<CloudWant[]> => {
  if (queued.length > 0) { const taken = queued; queued = []; return Promise.resolve(taken); }
  return new Promise((resolve) => {
    const give = (wants: CloudWant[]): void => { clearTimeout(timer); resolve(wants); };
    const timer = setTimeout(() => { holders.splice(holders.indexOf(give), 1); resolve([]); }, ms);
    holders.push(give);
  });
};

/** A lease or a refusal for one want. False when the want is unknown, answered or past its 20 s. */
export const settleCloudLease = (lease: { readonly wantId: string; readonly connectionId: string } & ({ readonly accessToken: string; readonly expiresAt: string } | { readonly refused: CloudRefusal })): boolean => {
  const held = open.get(lease.wantId);
  if (held === undefined || held.want.connectionId !== lease.connectionId) return false;
  if ("refused" in lease) { held.settle({ refused: refusalLine(lease.refused, held.offer) }); return true; }
  const keepMs = Date.parse(lease.expiresAt) - 60_000 - Date.now();
  if (keepMs > 0 && offers.get(lease.connectionId)?.state === "ready") {
    dropToken(lease.connectionId);
    tokens.set(lease.connectionId, { secret: lease.accessToken, timer: setTimeout(() => tokens.delete(lease.connectionId), keepMs).unref() });
  }
  held.settle({ secret: lease.accessToken });
  return true;
};

/**
 * Why a call on a cloud connection may not go to url, or undefined when it may. The bearer and the offered
 * headers go only under the offer's apiBases. Until the cloud's first offer since Connect started, none may.
 */
export const cloudAddressRefusal = (connectionId: string, label: string, url: string): string | undefined => {
  const offer = offers.get(connectionId);
  if (offer === undefined) return silentLine(labelParts(label)?.[1] ?? "this account");
  return underBases(offer.apiBases, url) ? undefined : `Enclavis lets ${offer.account} reach only ${offer.apiBases.join(", ")}, so Connect did not send this call.`;
};

/** The address a Discovery tool's delivery recipe sends to, for the check above. */
export const recipeTarget = (recipe: string | undefined): string | undefined => {
  try { const read = JSON.parse(recipe ?? "null") as { endpoint?: unknown; path?: unknown } | null; return typeof read?.endpoint === "string" && typeof read.path === "string" ? `${read.endpoint}${read.path}` : undefined; } catch { return undefined; }
};

/** The headers the offer says every call under its apiBases carries. */
export const cloudHeaders = (connectionId: string): Readonly<Record<string, string>> => offers.get(connectionId)?.headers ?? {};
/** The hosts of the offer's apiBases. */
export const cloudHosts = (connectionId: string): readonly string[] => offers.get(connectionId)?.apiBases.map((base) => new URL(base).host) ?? [];

/**
 * The bearer for one call on a cloud connection: the held token, or a want the cloud answers within 20 s.
 * Calls that wait on the same connection share one want. The caller checks the address first.
 */
export const cloudBearer = (connectionId: string, label: string): Promise<CloudBearer> => {
  const offer = offers.get(connectionId);
  if (offer === undefined) return Promise.resolve({ refused: silentLine(labelParts(label)?.[1] ?? "this account") });
  if (offer.state !== "ready") return Promise.resolve({ refused: refusalLine(offer.state, offer) });
  const held = tokens.get(connectionId);
  if (held !== undefined) return Promise.resolve({ secret: held.secret });
  const already = asking.get(connectionId);
  if (already !== undefined) return already;
  const want: CloudWant = { wantId: `w_${randomUUID()}`, connectionId, scopes: offer.scopes };
  const answer = new Promise<CloudBearer>((resolve) => {
    const timer = setTimeout(() => settle({ refused: silentLine(offer.serviceName) }), leaseWithinMs);
    const settle = (bearer: CloudBearer): void => { clearTimeout(timer); open.delete(want.wantId); asking.delete(connectionId); queued = queued.filter((each) => each !== want); resolve(bearer); };
    open.set(want.wantId, { want, offer, settle });
  });
  asking.set(connectionId, answer);
  // ponytail: a want goes to one held query; if that link drops first, the call fails at 20 s and the next call asks again.
  const holder = holders.shift();
  if (holder === undefined) queued.push(want); else holder([want]);
  return answer;
};
