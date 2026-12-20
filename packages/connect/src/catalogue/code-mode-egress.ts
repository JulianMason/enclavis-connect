import { AsyncLocalStorage } from "node:async_hooks";
import type { DatabaseSync } from "node:sqlite";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import { cloudAddressRefusal, cloudBearer, cloudConnectionOf, cloudHeaders, cloudHosts } from "../internal/credentials/cloud-lease.js";
import { needsConnectionSecret, readConnectionSecret } from "../internal/credentials/connection-secret.js";
import { noteKeyUse } from "../internal/credentials/key-uses.js";
import { keyAddressRefusal, keyConnectionOf, keyHosts, keyParts, keyPlacement, keyTermsOf, keyValue, placeKey } from "../internal/credentials/enclavis-keys.js";
import { connectionSecretField, listCatalogueToolsForConnection, listToolConnections, type ToolConnectionRow } from "../internal/persistence/tool-connection-store.js";
import type { CredentialEgress, EgressScope } from "../internal/upstream/credential-egress.js";
import { notReady } from "./local-owner-parts.js";

const refusal = (message: string): Error => Object.assign(new Error(message), { name: "ConnectRefusal" });
const asRecord = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Readonly<Record<string, unknown>> : undefined;
/** A run that drew an Enclavis lease names that account on its own ledger row, so Activity says whose account it used. */
const noteCloudUse = (database: DatabaseSync, runId: string, connectionId: string): void => {
  database.prepare(`UPDATE invocations SET policy_context = json_set(policy_context, '$.cloudUses', json(json_insert(coalesce(json_extract(policy_context, '$.cloudUses'), '[]'), '$[#]', ?1)))
    WHERE invocation_id = ?2 AND json_valid(policy_context) AND length(policy_context) < 3900 AND NOT EXISTS (SELECT 1 FROM json_each(policy_context, '$.cloudUses') WHERE value = ?1)`).run(connectionId, runId);
};
/** Marks the call whose send read a key or leased token, so the use is noted with how the call went. */
const placing = new AsyncLocalStorage<{ placed: boolean }>();
const hostOf = (address: unknown): string[] => {
  try { return typeof address === "string" ? [new URL(address).host] : []; } catch { return []; }
};

/** A key the member handed over from Enclavis: its service, apiBases and how the service wants it sent. */
const keyTerms = (connection: ToolConnectionRow) => keyConnectionOf(connection.accountLabel) !== undefined ? keyTermsOf(connection.server) : undefined;

/** The hosts a tool connection declares: its own address and the servers its operations call. An offered one, or a key from Enclavis, has only its apiBases. */
export const declaredHosts = (database: DatabaseSync, connection: ToolConnectionRow): readonly string[] => cloudConnectionOf(connection.accountLabel) !== undefined ? cloudHosts(cloudConnectionOf(connection.accountLabel)!) : keyTerms(connection) !== undefined ? keyHosts(keyTerms(connection)!) : [...new Set([
  ...hostOf(connection.source),
  ...listCatalogueToolsForConnection(database, connection.connectionId, connection.generation).flatMap((tool) => {
    try { return hostOf(asRecord(JSON.parse(tool.deliveryRecipe ?? "null"))?.server); } catch { return []; }
  }),
])];

/**
 * `catalogue.credentials` and `catalogue.fetch` for one code mode run. The
 * program gets stand ins, never a secret, and every call goes through the
 * egress owner bound to this run. `gate` is the caller's harness, Toolkit and
 * removal check for the connection, asked again at send time.
 */
export const codeModeEgress = ({ database, credentials, egress, runId, deadlineAtMs, gate, limit, recheck, signal, withdrawn }: {
  readonly withdrawn?: () => boolean;
  readonly signal?: AbortSignal;
  readonly database: DatabaseSync;
  readonly credentials: CredentialStore;
  readonly egress: CredentialEgress;
  readonly runId: string;
  readonly deadlineAtMs: number;
  readonly gate: (connection: ToolConnectionRow) => string | undefined;
  /** Narrows hosts, key placements and methods for one connection; code mode itself reads only, on every declared host. */
  readonly limit?: (connection: ToolConnectionRow, hosts: readonly string[]) => Pick<EgressScope, "hosts" | "placements" | "readOnly" | "readOnlyReason">;
  /** Checks a source that stopped answering once, so a send to one that is back goes through. */
  readonly recheck?: (connection: ToolConnectionRow) => Promise<void>;
}) => {
  const current = async (connectionId: unknown): Promise<ToolConnectionRow> => {
    if (typeof connectionId !== "string" || connectionId.length === 0) throw new Error("credentials and fetch need a connectionId");
    const live = () => listToolConnections(database).find((row) => row.connectionId === connectionId && row.lifecycleState === "connected");
    let connection = live();
    const quiet = connection === undefined ? listToolConnections(database).find((row) => row.connectionId === connectionId && row.enabled && row.lifecycleState === "verification_required") : undefined;
    if (quiet !== undefined && recheck !== undefined) { await recheck(quiet); signal?.throwIfAborted(); connection = live(); }
    if (connection === undefined) throw refusal(quiet === undefined ? "This connection is not connected." : notReady(quiet, quiet.revision));
    const refused = gate(connection);
    if (refused !== undefined) throw refusal(refused);
    return connection;
  };
  const credentialsFor = async (input: unknown): Promise<{ readonly connectionId: string; readonly fields: readonly { readonly name: string; readonly exposure: "sealed"; readonly value: string }[] }> => {
    const connection = await current(asRecord(input)?.connectionId);
    signal?.throwIfAborted();
    const cloud = cloudConnectionOf(connection.accountLabel);
    if (!needsConnectionSecret(connection) && cloud === undefined) return { connectionId: connection.connectionId, fields: [] };
    const name = cloud === undefined ? connectionSecretField(connection) : "access_token";
    const read = async (): Promise<string | undefined> => {
      const still = listToolConnections(database).find((row) => row.connectionId === connection.connectionId && row.generation === connection.generation && row.lifecycleState === "connected");
      if (still === undefined || gate(still) !== undefined) return undefined;
      const terms = keyTerms(still);
      const call = placing.getStore();
      if (call !== undefined) call.placed = true;
      if (cloud === undefined) return terms === undefined ? readConnectionSecret(credentials, still) : keyValue(terms.auth, await readConnectionSecret(credentials, still));
      // fetch checked the address against the offer's apiBases before the egress asks for this.
      const bearer = await cloudBearer(cloud, still.label);
      if ("refused" in bearer) throw refusal(bearer.refused);
      noteCloudUse(database, runId, still.connectionId);
      return bearer.secret;
    };
    const value = egress.mint({ runId, connectionId: connection.connectionId, generation: connection.generation, field: name }, read);
    return { connectionId: connection.connectionId, fields: [{ name, exposure: "sealed", value }] };
  };
  return {
    credentials: credentialsFor,
    fetch: async (input: unknown, beforeSend?: () => void): Promise<unknown> => {
      const record = asRecord(input);
      const connection = await current(record?.connectionId);
      signal?.throwIfAborted();
      const headers = asRecord(record?.headers) ?? {};
      if (typeof record?.url !== "string" || (record.method !== undefined && typeof record.method !== "string") || (record.body !== undefined && typeof record.body !== "string") || !Object.values(headers).every((value) => typeof value === "string")) {
        throw new Error("fetch needs { connectionId, url, method?, headers?: { name: text }, body?: text }");
      }
      const cloud = cloudConnectionOf(connection.accountLabel);
      const terms = keyTerms(connection);
      const outside = cloud !== undefined ? cloudAddressRefusal(cloud, connection.label, record.url) : terms !== undefined ? keyAddressRefusal(terms, record.url) : undefined;
      if (outside !== undefined) throw refusal(outside);
      // A key from Enclavis goes where its service wants it, put there by Connect as a stand in the egress swaps.
      const placed = terms === undefined ? { url: record.url, headers } : placeKey(terms.auth, (await credentialsFor({ connectionId: connection.connectionId })).fields[0]!.value, record.url, headers as Readonly<Record<string, string>>);
      const sent = cloud === undefined ? placed.headers : { ...headers, ...cloudHeaders(cloud) };
      const currentSource = (): boolean => {
        if (signal?.aborted || withdrawn?.() || !database.isOpen) return false;
        const still = listToolConnections(database).find(row => row.connectionId === connection.connectionId && row.generation === connection.generation && row.lifecycleState === "connected");
        return still !== undefined && gate(still) === undefined;
      };
      const call = { placed: false };
      const answer = await placing.run(call, () => egress.send(
        { runId, signal, withdrawn: () => !currentSource(), beforeSend: () => {
          if (!currentSource()) throw refusal("This call can no longer use that connection.");
          beforeSend?.();
        }, connectionId: connection.connectionId, generation: connection.generation, ...(limit?.(connection, declaredHosts(database, connection)) ?? { hosts: declaredHosts(database, connection), readOnly: true }), ...(terms === undefined ? {} : { placements: [keyPlacement(terms.auth)], parts: keyParts(terms.auth) }), budgetMs: deadlineAtMs - Date.now() },
        { method: typeof record.method === "string" ? record.method : "GET", url: placed.url, headers: Object.fromEntries(Object.entries(sent).map(([name, value]) => [name.toLowerCase(), String(value)])), ...(typeof record.body === "string" ? { body: record.body } : {}) },
      ));
      // A use is a call that left with the key or token on it, answered or not.
      if (call.placed && database.isOpen && (answer.ok || answer.code === "egress_failed")) {
        noteKeyUse(database, runId, connection, "catalogue.fetch", answer.ok ? String(answer.status) : "no_answer");
      }
      if (!answer.ok) throw refusal(answer.message);
      return { status: answer.status, headers: answer.headers, body: answer.body };
    },
  };
};
