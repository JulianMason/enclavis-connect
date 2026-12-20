/*
 * connection.key.store, connection.key.forget and connection.key.list: keys a member typed into Enclavis, handed to
 * this Mac over the member's own browser link (a paired device of kind phone). Store and list come only from that
 * link; the team cloud (kind cloud) may only forget, because forgetting only lowers access. No ask: the member is
 * typing their own key. Activity says what was added or removed, never a value (credentials/enclavis-keys.ts).
 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { cloudConnectionOf, dropToken, offeredService } from "../credentials/cloud-lease.js";
import { basicSecret, KEY_ACCOUNT_PREFIX, keyAuth, keyConnectionOf, keyLabel, keyTermsOf, refreshKeys, refreshLocator, type KeyTerms } from "../credentials/enclavis-keys.js";
import { credentialLocator, type CredentialStore } from "../credentials/os-credential-store.js";
import { nextAuthorityRevision } from "../persistence/authority-revision.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { clearToolConnectionCredential, insertStagedToolConnection, listToolConnections, settleStagedToolConnection } from "../persistence/tool-connection-store.js";
import { answer, apiBase, connectionId, endSource, invalid, offeredRows, only, plan, text, type Input } from "./cloud-connections.js";
import type { CommandResponse } from "./connection-commands.js";

const keyActions = new Set(["connection.key.store", "connection.key.forget", "connection.key.list"]);
const service = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);

const keyRows = (database: DatabaseSync) => listToolConnections(database).filter((row) => row.lifecycleState !== "disconnected" && keyConnectionOf(row.accountLabel) !== undefined);
const note = (database: DatabaseSync, from: "browser" | "cloud", done: "added" | "removed", name: string): void => {
  database.prepare("INSERT INTO trust_changes (scope, key, value_json, origin, note, at) VALUES (?, 'key_change', ?, 'person', ?, ?)")
    .run(from, JSON.stringify(done), `${done === "added" ? "Added" : "Removed"} ${name} key from Enclavis`, new Date().toISOString());
};

/** Removes one API key row and its secret. */
const endKey = async (database: DatabaseSync, credentials: CredentialStore, row: ReturnType<typeof keyRows>[number]): Promise<void> => {
  await credentials.remove(credentialLocator(row.connectionId, "api_key", row.generation));
  endSource(database, row.connectionId);
  clearToolConnectionCredential(database, row.connectionId, new Date().toISOString());
};

const store = async (database: DatabaseSync, credentials: CredentialStore, input: Input): Promise<CommandResponse> => {
  const { credentialKind, secret, apiBases, auth } = input;
  const bases = Array.isArray(apiBases) && apiBases.length >= 1 && apiBases.length <= 8 && apiBases.every(apiBase);
  const apiKey = credentialKind === "api_key" && bases && keyAuth(auth) && text(secret, 8192) && (auth.place !== "basic" || basicSecret(secret) !== undefined);
  const oauth = credentialKind === "oauth" && (apiBases === undefined || bases) && auth === undefined && text(secret, 8192);
  if (!only(input, ["connectionId", "service", "credentialKind", "secret", "apiBases", "auth"]) || !connectionId(input.connectionId) || !service(input.service) || (!apiKey && !oauth)) {
    return invalid("Send connectionId conn_…, a service key, credentialKind api_key or oauth, the secret, 1 to 8 https apiBases, and for api_key an auth: { place: \"header\", name, prefix }, { place: \"query\", name } or { place: \"basic\" } with the secret as JSON {username, password}.");
  }
  const cloudId = input.connectionId as string, name = input.service as string;
  if (oauth) {
    await credentials.put(refreshLocator(cloudId), secret as string);
    refreshKeys.set(cloudId, name);
    dropToken(cloudId);
  } else {
    const terms = JSON.stringify({ service: name, apiBases: apiBases as string[], auth: auth as KeyTerms["auth"] } satisfies KeyTerms);
    if (terms.length > 2048) return invalid("The apiBases and auth together must fit in 2048 characters.");
    // A key stored again for the same connection replaces the old one.
    for (const row of keyRows(database).filter((each) => keyConnectionOf(each.accountLabel) === cloudId)) await endKey(database, credentials, row);
    const id = randomUUID(), at = new Date().toISOString();
    const locator = credentialLocator(id, "api_key", 1);
    await credentials.put(locator, secret as string);
    database.exec("BEGIN IMMEDIATE");
    try {
      insertStagedToolConnection(database, { connectionId: id, protocol: "custom", source: (apiBases as string[])[0]!, label: keyLabel(name), enabled: true, generation: 1, revision: nextAuthorityRevision(database), lifecycleState: "staging", credentialKind: "api_key", credentialLocator: locator.account, accountLabel: `${KEY_ACCOUNT_PREFIX}${cloudId}`, ...plan() }, at);
      database.prepare("UPDATE tool_connections SET server = ? WHERE connection_id = ?").run(terms, id);
      settleStagedToolConnection(database, id, at);
      database.exec("COMMIT");
    } catch (error) { database.exec("ROLLBACK"); await credentials.remove(locator); throw error; }
    projectionChanged(database);
  }
  note(database, "browser", "added", name);
  return answer(200, { stored: cloudId });
};

/** The refresh tokens Connect holds: stored since it started, or kept for a connection the cloud offers. */
const heldRefresh = async (database: DatabaseSync, credentials: CredentialStore): Promise<Map<string, string>> => {
  const held = new Map(refreshKeys);
  for (const row of offeredRows(database)) {
    const id = cloudConnectionOf(row.accountLabel)!;
    if (!held.has(id) && await credentials.present(refreshLocator(id))) held.set(id, offeredService(id) ?? row.label.split(":")[0]!);
  }
  return held;
};

const forget = async (database: DatabaseSync, credentials: CredentialStore, input: Input, from: "browser" | "cloud"): Promise<CommandResponse> => {
  const ids = input.connectionIds;
  const all = only(input, ["all"]) && input.all === true;
  const some = only(input, ["connectionIds"]) && Array.isArray(ids) && ids.length >= 1 && ids.length <= 50 && ids.every(connectionId);
  if (!all && !some) return invalid("Send connectionIds, 1 to 50 conn_… ids, or all: true.");
  const wanted = (id: string): boolean => all || (ids as string[]).includes(id);
  const removed: string[] = [];
  for (const row of keyRows(database).filter((each) => wanted(keyConnectionOf(each.accountLabel)!))) {
    await endKey(database, credentials, row);
    removed.push(keyTermsOf(row.server)?.service ?? row.label);
  }
  for (const [id, name] of await heldRefresh(database, credentials)) {
    if (!wanted(id)) continue;
    await credentials.remove(refreshLocator(id));
    refreshKeys.delete(id);
    dropToken(id);
    for (const row of offeredRows(database).filter((each) => cloudConnectionOf(each.accountLabel) === id)) endSource(database, row.connectionId);
    removed.push(name);
  }
  if (removed.length > 0) projectionChanged(database);
  for (const name of removed) note(database, from, "removed", name);
  return answer(200, { removed: removed.length });
};

const list = async (database: DatabaseSync, credentials: CredentialStore): Promise<CommandResponse> => {
  const keys = keyRows(database).map((row) => ({ connectionId: keyConnectionOf(row.accountLabel)!, service: keyTermsOf(row.server)?.service ?? row.label, credentialKind: "api_key", status: row.lifecycleState === "connected" ? "ready" : "off" }));
  const offered = new Set(offeredRows(database).map((row) => cloudConnectionOf(row.accountLabel)!));
  for (const [id, name] of await heldRefresh(database, credentials)) keys.push({ connectionId: id, service: name, credentialKind: "oauth", status: offered.has(id) ? "ready" : "waiting_for_offer" });
  return answer(200, { keys });
};

/**
 * A key action from a paired device, or undefined for any other action. Only the member's browser link (kind phone)
 * stores or lists; the team cloud (kind cloud) may only forget.
 */
export const connectionKeys = async (database: DatabaseSync, credentials: CredentialStore | undefined, raw: string, kind: string | undefined): Promise<CommandResponse | undefined> => {
  let sent: { actionId?: unknown; operation?: unknown; input?: unknown } = {};
  try { sent = JSON.parse(raw) as typeof sent; } catch { return undefined; }
  if (typeof sent.actionId !== "string" || !keyActions.has(sent.actionId)) return undefined;
  const forgetting = sent.actionId === "connection.key.forget";
  if (kind !== "phone" && !(kind === "cloud" && forgetting)) return answer(403, { error: "connect_local_only" });
  if (credentials === undefined) return answer(503, { error: "credentials_unavailable", message: "Connect cannot reach its credential store, so it cannot keep keys." });
  const input = typeof sent.input === "object" && sent.input !== null && !Array.isArray(sent.input) ? sent.input as Input : undefined;
  const operation = sent.actionId === "connection.key.list" ? "query" : "commit";
  if (input === undefined || sent.operation !== operation) return invalid(`Send ${sent.actionId} as a ${operation} with an input object.`);
  if (sent.actionId === "connection.key.store") return await store(database, credentials, input);
  if (forgetting) return await forget(database, credentials, input, kind === "cloud" ? "cloud" : "browser");
  return only(input, []) ? await list(database, credentials) : invalid("Send connection.key.list with an empty input.");
};
