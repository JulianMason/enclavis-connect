/*
 * The accounts a member connected in Enclavis, offered to this Mac by the Enclavis team cloud, a paired device
 * of kind cloud. connections.offer lists them, connections.wants is the cloud's held query for the tokens tool
 * calls need, and connections.lease answers one. Each offered account is a source in Connections,
 * "<serviceName>: <account>, from Enclavis". A Google account has its API's tools (Gmail, Calendar, Drive, Sheets
 * or Docs); any account is reached through code mode's catalogue.fetch. Its calls carry a leased token, only under
 * its apiBases (credentials/cloud-lease.ts).
 */
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { apiOf } from "../../catalogue/webhook-registration.js";
import { CLOUD_ACCOUNT_PREFIX, cloudConnectionOf, cloudLabel, dropCloudLeases, setCloudOffers, settleCloudLease, takeCloudWants, type CloudOffer } from "../credentials/cloud-lease.js";
import { nextAuthorityRevision } from "../persistence/authority-revision.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { disconnectToolConnection, insertStagedToolConnection, listToolConnections, replaceCatalogueTools, settleStagedToolConnection } from "../persistence/tool-connection-store.js";
import { createGoogleDiscoveryProtocolAdapter } from "../protocols/google-discovery.js";
import type { CommandResponse } from "./connection-commands.js";

type Input = Readonly<Record<string, unknown>>;
const answer = (status: number, value: unknown): CommandResponse => ({ status, body: JSON.stringify(value) });
const invalid = (message: string): CommandResponse => answer(400, { error: "invalid_input", message });
const only = (input: Input, keys: readonly string[]): boolean => Object.keys(input).every((key) => keys.includes(key));
const text = (value: unknown, maximum: number): value is string => typeof value === "string" && value.length >= 1 && value.length <= maximum;
const connectionId = (value: unknown): value is string => typeof value === "string" && /^conn_[A-Za-z0-9_-]{1,100}$/.test(value);
const scopes = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 40 && value.every((scope) => text(scope, 512));
// An https origin with an optional path, or plain http to this computer, as the egress allows.
const apiBase = (value: unknown): boolean => {
  if (!text(value, 2048)) return false;
  try { const url = new URL(value); return (url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) && url.username === "" && url.password === "" && url.search === "" && url.hash === ""; } catch { return false; }
};
const secretHeaders = new Set(["authorization", "proxy-authorization", "cookie", "host"]);
const headers = (value: unknown): boolean => value === undefined || (typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length <= 8
  && Object.entries(value).every(([name, each]) => /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/.test(name) && !secretHeaders.has(name.toLowerCase()) && typeof each === "string" && /^[\x20-\x7e]{1,512}$/.test(each)));
const plan = (): { planId: string; planDigest: string } => { const planId = `enclavis-offer:${randomUUID()}`; return { planId, planDigest: createHash("sha256").update(planId).digest("hex") }; };

const offeredRows = (database: DatabaseSync) => listToolConnections(database).filter((row) => cloudConnectionOf(row.accountLabel) !== undefined);

/** Ends the offered sources the snapshot no longer holds, each as Connections ends a source. */
const endMissing = (database: DatabaseSync, keep: ReadonlySet<string>): boolean => {
  const gone = offeredRows(database).filter((row) => !keep.has(cloudConnectionOf(row.accountLabel)!));
  const at = new Date().toISOString();
  for (const row of gone) {
    database.exec("BEGIN IMMEDIATE");
    try { replaceCatalogueTools(database, row.connectionId, [], at); disconnectToolConnection(database, { connectionId: row.connectionId, revision: nextAuthorityRevision(database), ...plan() }, at); database.exec("COMMIT"); } catch (error) { database.exec("ROLLBACK"); throw error; }
  }
  return gone.length > 0;
};

/** Any other account: a source with no tools of its own, which code mode reaches with catalogue.fetch. */
const addService = (database: DatabaseSync, offer: CloudOffer): boolean => {
  const id = randomUUID(), at = new Date().toISOString();
  database.exec("BEGIN IMMEDIATE");
  try {
    insertStagedToolConnection(database, { connectionId: id, protocol: "custom", source: offer.apiBases[0]!, label: cloudLabel(offer.serviceName, offer.account), enabled: true, generation: 1, revision: nextAuthorityRevision(database), lifecycleState: "staging", credentialKind: "none", credentialLocator: undefined, accountLabel: `${CLOUD_ACCOUNT_PREFIX}${offer.connectionId}`, ...plan() }, at);
    settleStagedToolConnection(database, id, at);
    database.exec("COMMIT");
  } catch (error) { database.exec("ROLLBACK"); throw error; }
  return true;
};

/** Each Nango Google integration key's Discovery document, served from the host its rootUrl names. */
const googleDiscovery = (service: string): string | undefined => new Map([
  ["google", `${apiOf("gmail").base}/$discovery/rest?version=v1`],
  ["google-mail", `${apiOf("gmail").base}/$discovery/rest?version=v1`],
  ["google-calendar", `${apiOf("google").base}/discovery/v1/apis/calendar/v3/rest`],
  ["google-drive", `${apiOf("google").base}/discovery/v1/apis/drive/v3/rest`],
  ["google-sheet", "https://sheets.googleapis.com/$discovery/rest?version=v4"],
  ["google-docs", "https://docs.googleapis.com/$discovery/rest?version=v1"],
]).get(service);

/** A new Google account's tools for its API, read from Google's Discovery document, as one settled tool source. */
const addGoogle = async (database: DatabaseSync, offer: CloudOffer, source: string): Promise<boolean> => {
  const found = await createGoogleDiscoveryProtocolAdapter().discoverTools(source, undefined);
  if (found === undefined || found.tools.length === 0 || offeredRows(database).some((row) => cloudConnectionOf(row.accountLabel) === offer.connectionId)) return false;
  const id = randomUUID(), at = new Date().toISOString();
  database.exec("BEGIN IMMEDIATE");
  try {
    insertStagedToolConnection(database, { connectionId: id, protocol: "discovery", source, label: cloudLabel(offer.serviceName, offer.account), enabled: true, generation: 1, revision: nextAuthorityRevision(database), lifecycleState: "staging", credentialKind: "none", credentialLocator: undefined, accountLabel: `${CLOUD_ACCOUNT_PREFIX}${offer.connectionId}`, ...plan() }, at);
    replaceCatalogueTools(database, id, found.tools.map((tool) => ({ connectionId: id, connectionGeneration: 1, operationKey: tool.operationKey, label: tool.label, description: tool.description, inputSchema: tool.inputSchema, deliveryRecipe: tool.deliveryRecipe })), at);
    settleStagedToolConnection(database, id, at);
    database.exec("COMMIT");
  } catch (error) { database.exec("ROLLBACK"); throw error; }
  return true;
};

// One offer at a time, so two snapshots read from Google at once cannot both add the same account.
let offering: Promise<unknown> = Promise.resolve();

const offer = async (database: DatabaseSync, input: Input): Promise<CommandResponse> => {
  const { connections } = input;
  const shape = (each: unknown): each is CloudOffer => {
    const item = typeof each === "object" && each !== null && !Array.isArray(each) ? each as Input : undefined;
    return item !== undefined && only(item, ["connectionId", "service", "serviceName", "account", "apiBases", "scopes", "headers", "state"]) && connectionId(item.connectionId)
      && typeof item.service === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(item.service) && text(item.serviceName, 80) && text(item.account, 320)
      && Array.isArray(item.apiBases) && item.apiBases.length >= 1 && item.apiBases.length <= 8 && item.apiBases.every(apiBase)
      && scopes(item.scopes) && headers(item.headers) && ["ready", "reauth_needed", "revoked"].includes(String(item.state));
  };
  if (!only(input, ["connections"]) || !Array.isArray(connections) || connections.length > 50 || !connections.every(shape) || new Set(connections.map((each) => each.connectionId)).size !== connections.length) {
    return invalid("Send connections: at most 50, each with connectionId conn_…, a service key, serviceName up to 80 characters, account up to 320, 1 to 8 https apiBases, up to 40 scopes, up to 8 headers that hold no secret, and state ready, reauth_needed or revoked.");
  }
  const run = offering.then(async () => {
    setCloudOffers(connections);
    let changed = endMissing(database, new Set(connections.map((each) => each.connectionId)));
    for (const each of connections) {
      const held = offeredRows(database).find((row) => cloudConnectionOf(row.accountLabel) === each.connectionId);
      // A later offer may rename the service or the account; the row shows the newest name.
      if (held !== undefined && held.label !== cloudLabel(each.serviceName, each.account)) {
        database.prepare("UPDATE tool_connections SET label = ?, updated_at = ? WHERE connection_id = ?").run(cloudLabel(each.serviceName, each.account), new Date().toISOString(), held.connectionId);
        changed = true;
      }
      if (held !== undefined) continue;
      const source = googleDiscovery(each.service);
      changed = (source !== undefined && await addGoogle(database, each, source)) || addService(database, each) || changed;
    }
    if (changed) projectionChanged(database);
  });
  offering = run.catch(() => undefined);
  await run;
  return answer(200, { accepted: connections.length });
};

const lease = (input: Input): CommandResponse => {
  const { wantId, accessToken, expiresAt, refused } = input;
  const base = typeof wantId === "string" && /^w_[A-Za-z0-9_-]{1,100}$/.test(wantId) && connectionId(input.connectionId);
  const granted = base && only(input, ["wantId", "connectionId", "accessToken", "expiresAt", "scopes"]) && text(accessToken, 8192) && typeof expiresAt === "string" && expiresAt.length <= 64
    && Date.parse(expiresAt) > Date.now() && Date.parse(expiresAt) <= Date.now() + 61 * 60_000 && (input.scopes === undefined || scopes(input.scopes));
  const declined = base && only(input, ["wantId", "connectionId", "refused"]) && ["reauth_needed", "revoked", "not_shared", "scope_missing"].includes(String(refused));
  if (!granted && !declined) return invalid("Send wantId, connectionId and either accessToken, expiresAt at most 60 minutes ahead and scopes, or refused.");
  const settled = settleCloudLease(granted
    ? { wantId: wantId as string, connectionId: input.connectionId as string, accessToken: accessToken as string, expiresAt: expiresAt as string }
    : { wantId: wantId as string, connectionId: input.connectionId as string, refused: refused as "reauth_needed" });
  return settled ? answer(200, {}) : answer(404, { error: "unknown_want" });
};

/** The cloud's three connections actions, or undefined for any other, which Brain sync answers. */
export const cloudConnections = async (database: DatabaseSync, raw: string): Promise<CommandResponse | undefined> => {
  let sent: { actionId?: unknown; operation?: unknown; input?: unknown } = {};
  try { sent = JSON.parse(raw) as typeof sent; } catch { return undefined; }
  const input = typeof sent.input === "object" && sent.input !== null && !Array.isArray(sent.input) ? sent.input as Input : undefined;
  if (input === undefined) return undefined;
  if (sent.actionId === "connections.offer" && sent.operation === "commit") return await offer(database, input);
  if (sent.actionId === "connections.wants" && sent.operation === "query") return only(input, []) ? answer(200, { wants: await takeCloudWants() }) : invalid("Send connections.wants with an empty input.");
  if (sent.actionId === "connections.lease" && sent.operation === "commit") return lease(input);
  return undefined;
};

/** The cloud was removed: its tokens go at once, and so do the sources it offered. */
export const forgetCloudConnections = (database: DatabaseSync): void => {
  dropCloudLeases();
  if (endMissing(database, new Set())) projectionChanged(database);
};
