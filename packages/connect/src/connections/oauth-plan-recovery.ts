import type { DatabaseSync } from "node:sqlite";
import type { RedactedConnectionCommandV1 } from "../contracts/types.js";
import type { OAuthOperations } from "../internal/credentials/oauth-operations.js";
import { isOAuthAccountLabel, oauthDeliveryAudience } from "../internal/credentials/oauth-audience.js";
import { findModelConnectionByPlan } from "../internal/persistence/model-connection-store.js";
import { findToolConnectionByPlan } from "../internal/persistence/tool-connection-store.js";
import { authorityDigest, authorityRevision, readAuthorityState, type ConnectionDraft } from "./connection-writes.js";

export interface ResumedOAuthPlan {
  readonly command: RedactedConnectionCommandV1;
  readonly draft: ConnectionDraft;
  readonly expectedSourceDigest: string;
  readonly expectedRevision: number;
}

/**
 * Reconstructs the safe half of an already-approved OAuth connection after a
 * daemon restart. The staging row and OAuth operation prove that the first
 * approval happened; this deliberately carries neither an OAuth request nor a
 * secret, so callers can only poll and settle that existing operation.
 */
export const recoverOAuthPlan = async (
  database: DatabaseSync,
  oauth: OAuthOperations | undefined,
  planId: string,
  planDigest: string,
): Promise<ResumedOAuthPlan | undefined> => {
  if (oauth === undefined) return undefined;
  const row = findModelConnectionByPlan(database, planId) ?? findToolConnectionByPlan(database, planId);
  if (row?.lifecycleState !== "staging" || !isOAuthAccountLabel(row.accountLabel) || row.planDigest !== planDigest) return undefined;
  const operation = await oauth.statusForConnection(row.connectionId);
  if (operation.status !== "authorization_pending" && operation.status !== "succeeded") return undefined;
  const state = readAuthorityState(database);
  const draft: ConnectionDraft = "provider" in row
    ? { kind: "add_model", provider: row.provider, endpoint: row.endpoint, label: row.label, modelKey: row.modelKey, wireProfile: row.wireProfile }
    : row.protocol === "executable" && row.packageId !== undefined && row.packageRevision !== undefined && row.trustGrantDigest !== undefined
      ? { kind: "add_tool_source", protocol: "executable", source: row.source, label: row.label, packageBinding: { packageId: row.packageId, packageRevision: row.packageRevision, trustGrantDigest: row.trustGrantDigest } }
      : { kind: "add_tool_source", protocol: row.protocol as Exclude<typeof row.protocol, "executable">, source: row.source, label: row.label };
  const command: RedactedConnectionCommandV1 = "provider" in row
    ? { kind: "add_model", provider: row.provider, endpoint: row.endpoint, label: row.label, modelKey: row.modelKey, wireProfile: row.wireProfile, credential: { kind: "oauth", provider: operation.provider, subscriptionProfile: operation.subscriptionProfile } }
    : row.protocol === "executable" && row.packageId !== undefined && row.packageRevision !== undefined && row.trustGrantDigest !== undefined
      ? { kind: "add_tool_source", protocol: "executable", source: row.source, label: row.label, credential: { kind: "oauth", provider: operation.provider, subscriptionProfile: operation.subscriptionProfile, ...(oauthDeliveryAudience(row.accountLabel) === undefined ? {} : { deliveryAudience: oauthDeliveryAudience(row.accountLabel) }) }, packageBinding: { packageId: row.packageId, packageRevision: row.packageRevision, trustGrantDigest: row.trustGrantDigest } }
      : { kind: "add_tool_source", protocol: row.protocol as Exclude<typeof row.protocol, "executable">, source: row.source, label: row.label, credential: { kind: "oauth", provider: operation.provider, subscriptionProfile: operation.subscriptionProfile, ...(oauthDeliveryAudience(row.accountLabel) === undefined ? {} : { deliveryAudience: oauthDeliveryAudience(row.accountLabel) }) } };
  return { command, draft, expectedSourceDigest: authorityDigest(state), expectedRevision: authorityRevision(state) };
};
