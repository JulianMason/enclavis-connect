import type { DatabaseSync } from "node:sqlite";
import type { ProviderLimitV1 } from "../../contracts/usage-types.js";
import { readConnectionCredential } from "../credentials/connection-secret.js";
import type { OAuthOperations } from "../credentials/oauth-operations.js";
import { isOAuthAccountLabel } from "../credentials/oauth-audience.js";
import type { CredentialStore } from "../credentials/os-credential-store.js";
import { listModelConnections, type ModelConnectionRow } from "../persistence/model-connection-store.js";
import { readProviderLimits, recordProviderLimits } from "../persistence/provider-limit-store.js";
import { mayCarryCredential, sendOutbound } from "../upstream/http-request.js";
import { codexUserAgent } from "../upstream/model-probe.js";
import { carriesSecret } from "./egress-guard.js";
import { planUsageFrom, planUsageUrl } from "./provider-limits.js";

/** The least time between two plan use reads of one connection, however often the Usage screen asks. */
export const planReadGapMs = 5 * 60_000;

type PlanReadParts = { readonly database: DatabaseSync; readonly credentials: CredentialStore; readonly oauth?: OAuthOperations; readonly now?: () => number };

/**
 * Reads plan use from each signed in plan whose provider offers a read, the way
 * the provider's own client does, with the connection's own sign in and proxy.
 * A read that fails leaves the last reading in place; the screen shows its age.
 */
export const createPlanUsageReader = ({ database, credentials, oauth, now = Date.now }: PlanReadParts): (() => Promise<readonly ProviderLimitV1[]>) => {
  const asked = new Map<string, number>();
  const proxyOf = (row: ModelConnectionRow) => row.outboundProxy === undefined ? {} : { proxy: row.outboundProxy };

  const readOne = async (row: ModelConnectionRow, url: string): Promise<void> => {
    if (isOAuthAccountLabel(row.accountLabel) && row.credentialLocator !== undefined) {
      if (oauth === undefined) return;
      const maintained = await oauth.maintain({ connectionId: row.connectionId, grantLocator: { kind: "oauth_grant", account: row.credentialLocator }, ...proxyOf(row) });
      if (maintained.status === "unavailable") return;
    }
    const { secret, accountId } = await readConnectionCredential(credentials, row);
    if (secret === undefined || !mayCarryCredential(url)) return;
    // The same headers the provider's own client sends on this read, and no others.
    const headers: Record<string, string> = { accept: "application/json", authorization: `Bearer ${secret}` };
    if (row.subscriptionProfile === "codex_subscription") { headers["user-agent"] = codexUserAgent(); if (accountId !== undefined) headers["chatgpt-account-id"] = accountId; }
    const answer = await sendOutbound({ url, method: "GET", headers, timeoutMs: 10_000, overallTimeoutMs: 20_000, maximumBytes: 256 * 1024, ...proxyOf(row) });
    if (answer.status !== 200 || carriesSecret(answer.body, secret)) return;
    const readAt = now();
    const reading = planUsageFrom(row, answer.body, readAt);
    if (reading !== undefined) recordProviderLimits(database, row.connectionId, row.generation, new Date(readAt).toISOString(), reading.windows, "read", reading.plan);
  };

  return async () => {
    await Promise.all(listModelConnections(database).map(async (row) => {
      const url = planUsageUrl(row);
      const key = `${row.connectionId}:${row.generation}`;
      if (url === undefined || !row.enabled || row.lifecycleState !== "connected" || now() - (asked.get(key) ?? -Infinity) < planReadGapMs) return;
      asked.set(key, now());
      try { await readOne(row, url); }
      catch (error) { console.error(JSON.stringify({ event: "plan_usage_read_failed", reason: error instanceof Error ? error.name : "unknown" })); }
    }));
    return readProviderLimits(database);
  };
};
