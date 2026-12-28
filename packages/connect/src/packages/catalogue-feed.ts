import { createHash, createPublicKey, verify } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isSea } from "node:sea";
import type { PackageSourceCandidateDescriptorV1 } from "../contracts/types.js";
import type { BackgroundClock } from "../internal/background-clock.js";
import { dataDirectory } from "../internal/persistence/owner-database.js";
import { writePrivateFile } from "../internal/persistence/private-file.js";
import { sendOutbound } from "../internal/upstream/http-request.js";

/**
 * The signed catalogue feed Enclavis serves (connect-hosted-services.v1, F1).
 * Connect checks each document against a key it carries, keeps the last good
 * one on disk, and never takes a lower sequence. A scratch daemon run from
 * source may add one more key with ENCLAVIS_CONNECT_SCRATCH_FEED_KEY; the
 * release build is a single executable, where isSea() is true, so it ignores it.
 */
type Entry = PackageSourceCandidateDescriptorV1["record"];
export interface CatalogueFeedV1 { readonly sequence: number; readonly expiresAt: string; readonly entries: readonly Entry[]; readonly revoked: ReadonlyMap<string, string> }
type Held = { readonly feed: CatalogueFeedV1; readonly envelope: string; readonly etag?: string };
export type FeedOutcome = "accepted" | "unchanged" | "invalid_envelope" | "unknown_key" | "bad_signature" | "invalid_payload" | "expired" | "rollback";

const PINNED = [{ keyId: "a8f9461e3244ea84", publicKey: "e5lCIItEsxJJxOVM93UuwQs6Ol6-aVXQYU31dYpiWE0" }] as const;
const PREFIX = Buffer.from("enclavis-connect-catalogue-feed.v1\n");
const keyIdOf = (raw: Buffer): string => createHash("sha256").update(raw).digest("hex").slice(0, 16);
const b64url = (text: unknown): Buffer | undefined => {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]*$/.test(text)) return undefined;
  const raw = Buffer.from(text, "base64url");
  return raw.toString("base64url") === text ? raw : undefined;
};
for (const pin of PINNED) if (keyIdOf(b64url(pin.publicKey) ?? Buffer.alloc(0)) !== pin.keyId) throw new Error("the pinned catalogue feed key does not match its key id");

const pins = (): ReadonlyMap<string, Buffer> => {
  const keys = new Map<string, Buffer>(PINNED.map((pin) => [pin.keyId, b64url(pin.publicKey)!] as const));
  const scratch = !isSea() ? b64url(process.env.ENCLAVIS_CONNECT_SCRATCH_FEED_KEY) : undefined;
  if (scratch?.length === 32) keys.set(keyIdOf(scratch), scratch);
  return keys;
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const only = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key));
const text = (value: unknown, maximum: number): boolean => typeof value === "string" && value.length >= 1 && value.length <= maximum;
const like = (value: unknown, pattern: RegExp): boolean => typeof value === "string" && pattern.test(value);
const absentOr = (value: unknown, pattern: RegExp): boolean => value === undefined || like(value, pattern);
const CAPABILITY = /^[a-z0-9_]{1,32}:[a-z0-9][a-z0-9._-]{0,127}$/;
const CODE = /^[a-z0-9_]{1,64}$/;
const HTTPS = /^https:\/\/\S{1,2040}$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
const ENTRY_KEYS = ["capability_id", "category", "preset_id", "protocol", "name", "summary", "source", "icon", "oauth_audience", "status", "reason", "source_locator", "source_digest", "attribution"];

const validEntry = (value: unknown): value is Entry => isObject(value) && only(value, ENTRY_KEYS)
  && like(value.capability_id, CAPABILITY) && like(value.category, /^(microsoft_graph|google_discovery|openapi|mcp|graphql|composio)$/)
  && like(value.preset_id, /^[a-z0-9][a-z0-9._-]{0,127}$/) && like(value.protocol, /^(openapi|discovery|mcp|graphql)$/)
  && text(value.name, 80) && text(value.summary, 300) && absentOr(value.source, HTTPS) && absentOr(value.icon, HTTPS)
  && absentOr(value.oauth_audience, /^[a-z0-9][a-z0-9_-]{0,63}$/) && like(value.status, /^(setup_required|ready|unsupported)$/)
  && absentOr(value.reason, CODE) && text(value.source_locator, 300) && like(value.source_digest, /^[0-9a-f]{64}$/)
  && isObject(value.attribution) && only(value.attribution, ["repository", "commit", "license_path", "evidence_ref"])
  && like(value.attribution.repository, HTTPS) && like(value.attribution.commit, /^[0-9a-f]{40}$/)
  && text(value.attribution.license_path, 200) && like(value.attribution.evidence_ref, HTTPS);

const parse = (body: string): unknown => { try { return JSON.parse(body); } catch { return undefined; } };

/** Checks 1 to 5 of the contract, in its order. The sequence, check 6, needs the held document. */
export const readCatalogueFeed = (body: string, now = Date.now()): CatalogueFeedV1 | Exclude<FeedOutcome, "accepted" | "unchanged" | "rollback"> => {
  const envelope = parse(body);
  if (!isObject(envelope) || !only(envelope, ["schema", "keyId", "payload", "signature"]) || envelope.schema !== "ConnectCatalogueFeedEnvelopeV1" || !like(envelope.keyId, /^[0-9a-f]{16}$/)) return "invalid_envelope";
  const key = pins().get(envelope.keyId as string);
  if (key === undefined) return "unknown_key";
  const payload = b64url(envelope.payload);
  const signature = b64url(envelope.signature);
  if (payload === undefined || signature?.length !== 64) return "invalid_envelope";
  const publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key.toString("base64url") }, format: "jwk" });
  if (!verify(null, Buffer.concat([PREFIX, payload]), publicKey, signature)) return "bad_signature";
  const feed = parse(payload.toString("utf8"));
  if (!isObject(feed) || !only(feed, ["schema", "sequence", "issuedAt", "expiresAt", "entries", "revoked"]) || feed.schema !== "ConnectCatalogueFeedV1") return "invalid_payload";
  const { sequence, issuedAt, expiresAt, entries, revoked } = feed;
  if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 1 || !like(issuedAt, UTC) || !like(expiresAt, UTC) || Date.parse(expiresAt as string) <= Date.parse(issuedAt as string)) return "invalid_payload";
  if (!Array.isArray(entries) || entries.length > 2000 || !entries.every(validEntry) || !Array.isArray(revoked) || revoked.length > 2000) return "invalid_payload";
  if (!revoked.every((item) => isObject(item) && only(item, ["capability_id", "reason"]) && like(item.capability_id, CAPABILITY) && like(item.reason, CODE))) return "invalid_payload";
  const gone = new Map((revoked as { capability_id: string; reason: string }[]).map((item) => [item.capability_id, item.reason] as const));
  const ids = new Set(entries.map((entry) => entry.capability_id));
  if (ids.size !== entries.length || [...gone.keys()].some((id) => ids.has(id))) return "invalid_payload";
  if (Date.parse(expiresAt as string) <= now) return "expired";
  return { sequence, expiresAt: expiresAt as string, entries, revoked: gone };
};

const folder = (): string => join(dataDirectory(), "hosted");
let held: Held | undefined;
let loaded = false;

/** The last good document, read once from disk. A file that no longer passes checks 1 to 4 is ignored. */
const heldFeed = (): Held | undefined => {
  if (loaded) return held;
  loaded = true;
  try {
    const saved = JSON.parse(readFileSync(join(folder(), "catalogue-feed.json"), "utf8")) as { envelope?: unknown; etag?: unknown };
    if (typeof saved.envelope !== "string") return held;
    const feed = readCatalogueFeed(saved.envelope, 0);
    if (typeof feed !== "string") held = { feed, envelope: saved.envelope, ...(typeof saved.etag === "string" ? { etag: saved.etag } : {}) };
  } catch {}
  return held;
};

/** Takes one document through all six checks and, when it passes, keeps it on disk before it is used. */
export const acceptCatalogueFeed = (body: string, etag?: string): FeedOutcome => {
  const feed = readCatalogueFeed(body);
  if (typeof feed === "string") return feed;
  const current = heldFeed()?.feed.sequence ?? 0;
  if (feed.sequence < current) return "rollback";
  if (feed.sequence === current) return "unchanged";
  mkdirSync(folder(), { recursive: true, mode: 0o700 });
  writePrivateFile(folder(), "catalogue-feed.json", JSON.stringify({ envelope: body, ...(etag === undefined ? {} : { etag }) }), 0o600);
  held = { feed, envelope: body, ...(etag === undefined ? {} : { etag }) };
  return "accepted";
};

/** Entries to offer: none once the held document has expired. Revocations always hold. */
export const catalogueFeed = (now = Date.now()): { readonly sequence: number; readonly entries: readonly Entry[]; readonly revoked: ReadonlyMap<string, string> } | undefined => {
  const feed = heldFeed()?.feed;
  return feed === undefined ? undefined : { sequence: feed.sequence, entries: Date.parse(feed.expiresAt) > now ? feed.entries : [], revoked: feed.revoked };
};

/** Enclavis answers 404 {"status":"none"} while it publishes no feed: that is no feed, not a fault, so it is not logged. Any other 404 is a wrong address. */
const noFeed = (status: number, body: string): boolean => status === 404 && (parse(body) as { status?: unknown } | undefined)?.status === "none";

/** Fetches the feed now and then every 5 minutes. A refusal, 404, 503 or a lost network keeps the last good document. Stop ends a fetch in flight. */
export const startCatalogueFeed = (clock: BackgroundClock, deployment: string): void => {
  const ending = new AbortController();
  let fetching: Promise<void> | undefined;
  const fetchOnce = async (): Promise<void> => {
    const etag = heldFeed()?.etag;
    let outcome: string;
    try {
      const response = await sendOutbound({ url: `${deployment}/v1/connect/catalogue/feed`, method: "GET", headers: { accept: "application/json", ...(etag === undefined ? {} : { "if-none-match": etag }) }, timeoutMs: 15_000, overallTimeoutMs: 30_000, maximumBytes: 2 << 20, stop: ending.signal });
      outcome = response.status === 304 ? "not_modified" : response.status === 200 ? acceptCatalogueFeed(response.body, response.headers.etag) : noFeed(response.status, response.body) ? "none" : `status_${response.status}`;
    } catch {
      if (ending.signal.aborted) return;
      outcome = "unreachable";
    }
    if (outcome === "none") return;
    console.error(JSON.stringify({ event: "catalogue_feed", outcome, sequence: heldFeed()?.feed.sequence ?? 0 }));
  };
  clock.every({ name: "catalogue_feed_failed", everyMs: 5 * 60_000, now: true, run: () => (fetching = fetchOnce()), stop: () => { ending.abort(); return fetching; } });
};
