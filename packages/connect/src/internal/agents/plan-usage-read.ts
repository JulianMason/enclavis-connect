import type { DatabaseSync } from "node:sqlite";
import type { ProviderLimitV1 } from "../../contracts/usage-types.js";
import { readConnectionCredential } from "../credentials/connection-secret.js";
import type { OAuthOperations } from "../credentials/oauth-operations.js";
import { isOAuthAccountLabel } from "../credentials/oauth-audience.js";
import type { CredentialStore } from "../credentials/os-credential-store.js";
import { listModelConnections, type ModelConnectionRow } from "../persistence/model-connection-store.js";
import { readProviderLimits, recordProviderLimits } from "../persistence/provider-limit-store.js";
import { mayCarryCredential, sendOutbound } from "../upstream/http-request.js";
import { carriesSecret } from "./egress-guard.js";
import { planReadGapMs, planReadOf, planUsageFrom, type PlanRead } from "./provider-limits.js";
import { isWireText, parseWireObject } from "./wire-value.js";

type PlanReadParts = { readonly database: DatabaseSync; readonly credentials: CredentialStore; readonly oauth?: OAuthOperations; readonly now?: () => number };

/**
 * Reads plan use from each signed in plan whose provider offers a read, the way
 * the provider's own client does, with the connection's own sign in and proxy.
 * A read that fails leaves the last reading in place; the screen shows its age.
 */
export const createPlanUsageReader = ({ database, credentials, oauth, now = Date.now }: PlanReadParts): (() => Promise<readonly ProviderLimitV1[]>) => {
  const asked = new Map<string, number>();
  const proxyOf = (row: ModelConnectionRow) => row.outboundProxy === undefined ? {} : { proxy: row.outboundProxy };

  const readOne = async (row: ModelConnectionRow, read: PlanRead): Promise<void> => {
    if (isOAuthAccountLabel(row.accountLabel) && row.credentialLocator !== undefined) {
      if (oauth === undefined) return;
      const maintained = await oauth.maintain({ connectionId: row.connectionId, grantLocator: { kind: "oauth_grant", account: row.credentialLocator }, ...proxyOf(row) });
      if (maintained.status === "unavailable") return;
    }
    const { secret, accountId } = await readConnectionCredential(credentials, row, read.signedIn === true);
    if (secret === undefined || ![read.url, read.account?.url ?? read.url].every(mayCarryCredential)) return;
    // The same headers the provider's own client sends on this read, and no others.
    const headers: Record<string, string> = { accept: "application/json", ...read.headers, authorization: `Bearer ${secret}` };
    if (read.signInAccount !== undefined && accountId !== undefined) headers[read.signInAccount] = accountId;
    if (read.project === true && accountId === undefined) return;
    const get = async (url: string): Promise<string | undefined> => {
      const answer = await sendOutbound({ url, ...(read.project === true ? { method: "POST", body: JSON.stringify({ project: accountId }) } : { method: "GET" }), headers, timeoutMs: 10_000, overallTimeoutMs: 20_000, maximumBytes: 256 * 1024, ...proxyOf(row) });
      return answer.status === 200 && !carriesSecret(answer.body, secret) ? answer.body : undefined;
    };
    if (read.account !== undefined) {
      const body = await get(read.account.url);
      const account = body === undefined ? undefined : parseWireObject(JSON.parse(body))?.[read.account.field];
      if (!isWireText(account) || !/^[A-Za-z0-9._:-]{1,256}$/.test(account)) return;
      headers[read.account.header] = account;
    }
    const body = await get(read.url);
    const readAt = now();
    const reading = body === undefined ? undefined : planUsageFrom(read, body, readAt);
    if (reading !== undefined) recordProviderLimits(database, row.connectionId, row.generation, new Date(readAt).toISOString(), reading.windows, "read", reading.plan);
  };

  return async () => {
    await Promise.all(listModelConnections(database).map(async (row) => {
      const read = planReadOf(row);
      const key = `${row.connectionId}:${row.generation}`;
      if (read === undefined || !row.enabled || row.lifecycleState !== "connected" || now() - (asked.get(key) ?? -Infinity) < planReadGapMs) return;
      asked.set(key, now());
      try { await readOne(row, read); }
      catch (error) { console.error(JSON.stringify({ event: "plan_usage_read_failed", reason: error instanceof Error ? error.name : "unknown" })); }
    }));
    return readProviderLimits(database);
  };
};
