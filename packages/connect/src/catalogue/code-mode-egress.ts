import type { DatabaseSync } from "node:sqlite";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import { cloudAddressRefusal, cloudBearer, cloudConnectionOf, cloudHeaders, cloudHosts } from "../internal/credentials/cloud-lease.js";
import { needsConnectionSecret, readConnectionSecret } from "../internal/credentials/connection-secret.js";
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
const hostOf = (address: unknown): string[] => {
  try { return typeof address === "string" ? [new URL(address).host] : []; } catch { return []; }
};

/** The hosts a tool connection declares: its own address and the servers its operations call. An offered one has only its apiBases. */
export const declaredHosts = (database: DatabaseSync, connection: ToolConnectionRow): readonly string[] => cloudConnectionOf(connection.accountLabel) !== undefined ? cloudHosts(cloudConnectionOf(connection.accountLabel)!) : [...new Set([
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
  return {
    credentials: async (input: unknown): Promise<unknown> => {
      const connection = await current(asRecord(input)?.connectionId);
      signal?.throwIfAborted();
      const cloud = cloudConnectionOf(connection.accountLabel);
      if (!needsConnectionSecret(connection) && cloud === undefined) return { connectionId: connection.connectionId, fields: [] };
      const name = cloud === undefined ? connectionSecretField(connection) : "access_token";
      const read = async (): Promise<string | undefined> => {
        const still = listToolConnections(database).find((row) => row.connectionId === connection.connectionId && row.generation === connection.generation && row.lifecycleState === "connected");
        if (still === undefined || gate(still) !== undefined) return undefined;
        if (cloud === undefined) return readConnectionSecret(credentials, still);
        // fetch checked the address against the offer's apiBases before the egress asks for this.
        const bearer = await cloudBearer(cloud, still.label);
        if ("refused" in bearer) throw refusal(bearer.refused);
        noteCloudUse(database, runId, still.connectionId);
        return bearer.secret;
      };
      const value = egress.mint({ runId, connectionId: connection.connectionId, generation: connection.generation, field: name }, read);
      return { connectionId: connection.connectionId, fields: [{ name, exposure: "sealed", value }] };
    },
    fetch: async (input: unknown, beforeSend?: () => void): Promise<unknown> => {
      const record = asRecord(input);
      const connection = await current(record?.connectionId);
      signal?.throwIfAborted();
      const headers = asRecord(record?.headers) ?? {};
      if (typeof record?.url !== "string" || (record.method !== undefined && typeof record.method !== "string") || (record.body !== undefined && typeof record.body !== "string") || !Object.values(headers).every((value) => typeof value === "string")) {
        throw new Error("fetch needs { connectionId, url, method?, headers?: { name: text }, body?: text }");
      }
      const cloud = cloudConnectionOf(connection.accountLabel);
      const outside = cloud === undefined ? undefined : cloudAddressRefusal(cloud, connection.label, record.url);
      if (outside !== undefined) throw refusal(outside);
      const sent = cloud === undefined ? headers : { ...headers, ...cloudHeaders(cloud) };
      const currentSource = (): boolean => {
        if (signal?.aborted || withdrawn?.() || !database.isOpen) return false;
        const still = listToolConnections(database).find(row => row.connectionId === connection.connectionId && row.generation === connection.generation && row.lifecycleState === "connected");
        return still !== undefined && gate(still) === undefined;
      };
      const answer = await egress.send(
        { runId, signal, withdrawn: () => !currentSource(), beforeSend: () => {
          if (!currentSource()) throw refusal("This call can no longer use that connection.");
          beforeSend?.();
        }, connectionId: connection.connectionId, generation: connection.generation, ...(limit?.(connection, declaredHosts(database, connection)) ?? { hosts: declaredHosts(database, connection), readOnly: true }), budgetMs: deadlineAtMs - Date.now() },
        { method: typeof record.method === "string" ? record.method : "GET", url: record.url, headers: Object.fromEntries(Object.entries(sent).map(([name, value]) => [name.toLowerCase(), String(value)])), ...(typeof record.body === "string" ? { body: record.body } : {}) },
      );
      if (!answer.ok) throw refusal(answer.message);
      return { status: answer.status, headers: answer.headers, body: answer.body };
    },
  };
};
