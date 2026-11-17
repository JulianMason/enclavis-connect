import { createHash } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  encodeExecutableIntegrationEnvelope,
  type AuthorizationAssistanceRequestV1,
  type AuthorizationAssistanceResponseV1,
  type CredentialLeaseDenialCodeV1,
  type CredentialLeaseDenialV1,
  type CredentialLeaseGrantV1,
  type CredentialLeaseRequestV1,
  type EgressResultV1,
  type OperationErrorV1,
} from "@enclavis/connect-sdk/contracts";
import type { OAuthOperations } from "../credentials/oauth-operations.js";
import type { ContractJsonObjectV1, ContractJsonV1, ResourceAddressV1 } from "../../contracts/types.js";
import { credentialLocator, type CredentialStore } from "../credentials/os-credential-store.js";
import { isOAuthAccountLabel } from "../credentials/oauth-audience.js";
import { isOnePasswordAccountLabel, type OnePasswordCredentialProvider } from "../credentials/onepassword-provider.js";
import { frozenInvocation } from "../persistence/invocation-store.js";
import { fieldExposure, type CredentialEgress } from "../upstream/credential-egress.js";
import { listToolConnections, type ToolConnectionRow } from "../persistence/tool-connection-store.js";
import type { ExecutableIntegrationBridgeContextV1, ExecutableIntegrationBridgeSessionV1, ExecutableIntegrationBridgeV1 } from "./registration.js";

/**
 * This is the only private path from an executable Package to a Connection
 * credential. It turns a child request into either a single-use in-memory
 * grant or a safe denial. A sealed field is granted as a stand in that only
 * `egress` turns back into the secret, so package code never holds it.
 * No response, lease or secret is written to SQLite.
 */
export interface ExecutableIntegrationCredentialBridgeOptions {
  readonly database: DatabaseSync;
  readonly credentials: CredentialStore;
  readonly onePassword?: OnePasswordCredentialProvider;
  readonly oauth?: OAuthOperations;
  readonly egress: CredentialEgress;
  readonly now?: () => Date;
}

interface LeaseValueMap { readonly [name: string]: string }
type SqliteRecord = Readonly<Record<string, SQLOutputValue>>;

const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const maximumLeaseTtlMs = 86_400_000;
const maximumConsumedNoncesPerSession = 4096;
const maximumNonceLength = 256;
const isText = <Value>(value: Value): value is Value & string => Object.prototype.toString.call(value) === "[object String]";
const isNumber = <Value>(value: Value): value is Value & number => Object.prototype.toString.call(value) === "[object Number]" && Number.isFinite(Number(value));
const isSqliteScalar = <Value>(value: Value): value is Value & SQLOutputValue => value === null || isText(value) || isNumber(value);
const safeText = <Value>(value: Value | undefined): value is Value & string => value !== undefined && isText(value);
const safeRecord = <Value>(value: Value): value is Value & SqliteRecord =>
  value !== null && Object.prototype.toString.call(value) === "[object Object]"
  && Object.values(Object(value)).every(isSqliteScalar);

const isJsonObject = <Value>(value: Value): value is Value & ContractJsonObjectV1 =>
  value !== null && Object.prototype.toString.call(value) === "[object Object]" && !Array.isArray(value);
const isJsonNumber = <Value>(value: Value | undefined): value is Value & number => value !== undefined && isNumber(value);
const isSafeSecret = <Value>(value: Value | undefined): value is Value & string => isText(value) && value.length > 0 && !value.includes("\n") && !value.includes("\r");
const resourceAddressFromJson = (value: ContractJsonV1): ResourceAddressV1 | undefined => {
  if (!isJsonObject(value)) return undefined;
  const schema = value.schema;
  const authorityId = value.authorityId;
  const connectionId = value.connectionId;
  const connectionGeneration = value.connectionGeneration;
  const resourceKind = value.resourceKind;
  const operationKey = value.operationKey;
  if (!isText(schema) || schema !== "ResourceAddressV1" || !isText(authorityId) || authorityId !== "local"
    || !isText(connectionId) || connectionId.length === 0 || !isJsonNumber(connectionGeneration)
    || !Number.isSafeInteger(connectionGeneration) || connectionGeneration < 1 || !isText(resourceKind)
    || resourceKind !== "tool" || !isText(operationKey) || operationKey.length === 0) return undefined;
  return { schema: "ResourceAddressV1", authorityId: "local", connectionId, connectionGeneration, resourceKind: "tool", operationKey };
};

const denial = (
  request: CredentialLeaseRequestV1,
  code: CredentialLeaseDenialCodeV1,
): CredentialLeaseDenialV1 => ({
  protocol_version: request.protocol_version,
  host_session_id: request.host_session_id,
  request_id: request.request_id,
  kind: "credential_lease_denial",
  request_digest: digest(encodeExecutableIntegrationEnvelope(request)),
  code,
});

const authorizationFailure = (
  request: AuthorizationAssistanceRequestV1,
  message: string,
): OperationErrorV1 => ({
  protocol_version: request.protocol_version,
  host_session_id: request.host_session_id,
  request_id: request.request_id,
  kind: "error",
  code: "unauthorized",
  message,
});

const authorizationSuccess = (
  request: AuthorizationAssistanceRequestV1,
  authorizationUrl: string,
  stateDigest: string,
): AuthorizationAssistanceResponseV1 => ({
  protocol_version: request.protocol_version,
  host_session_id: request.host_session_id,
  request_id: request.request_id,
  kind: "authorization_assistance_result",
  authorization_url: authorizationUrl,
  state_digest: stateDigest,
});

const invocationIsCurrent = (database: DatabaseSync, invocationId: string, connectionId: string, generation: number): boolean => {
  const frozen = frozenInvocation(database, invocationId);
  if (frozen === undefined) return false;
  // SAFETY: this fixed-column SQLite projection is narrowed by safeRecord before use.
  const row = database.prepare("SELECT lifecycle_state, resource_address FROM invocations WHERE invocation_id = ?").get(invocationId) as unknown;
  if (!safeRecord(row)) return false;
  const lifecycle = row.lifecycle_state;
  const resourceAddress = row.resource_address;
  if (!safeText(lifecycle) || lifecycle !== "dispatching" || !safeText(resourceAddress)) return false;
  try {
    // SAFETY: resourceAddressFromJson performs the closed ResourceAddressV1 check before the value influences authorization.
    const parsed = JSON.parse(resourceAddress) as ContractJsonV1;
    const address = resourceAddressFromJson(parsed);
    if (address === undefined) return false;
    return frozen.resource_address === resourceAddress
      && address.connectionId === connectionId
      && address.connectionGeneration === generation;
  } catch {
    return false;
  }
};

const exactConnection = (database: DatabaseSync, context: ExecutableIntegrationBridgeContextV1, request: Pick<CredentialLeaseRequestV1, "connection_id" | "connection_generation">): ToolConnectionRow | undefined => {
  const row = listToolConnections(database).find((candidate) => candidate.connectionId === request.connection_id && candidate.generation === request.connection_generation);
  if (row === undefined || row.protocol !== "executable" || !row.enabled || row.lifecycleState !== "connected") return undefined;
  if (row.packageId !== context.packageId || row.packageRevision !== context.packageRevision || row.trustGrantDigest !== context.trustGrantDigest) return undefined;
  return row;
};

const orderedUnique = (values: readonly string[]): boolean => values.length > 0
  && new Set(values).size === values.length
  && values.every((value, index) => value.length > 0 && (index === 0 || values[index - 1] < value));

const leaseFieldMap = async (
  credentials: CredentialStore,
  onePassword: OnePasswordCredentialProvider | undefined,
  connection: ToolConnectionRow,
  fields: readonly string[],
): Promise<LeaseValueMap | undefined> => {
  if (connection.credentialKind !== "api_key" || connection.credentialLocator === undefined) return undefined;
  const oauth = isOAuthAccountLabel(connection.accountLabel);
  if (isOnePasswordAccountLabel(connection.accountLabel)) {
    const value = await onePassword?.resolve(connection);
    if (value === undefined) return undefined;
    const values: Record<string, string> = {};
    for (const field of fields) {
      if (field !== "api_key" && field !== "access_token" && field !== "token") return undefined;
      values[field] = value;
    }
    return values;
  }
  const expectedLocator = credentialLocator(connection.connectionId, oauth ? "oauth_grant" : "api_key", connection.generation);
  if (connection.credentialLocator !== expectedLocator.account) return undefined;
  const stored = await credentials.read(expectedLocator);
  if (stored === undefined) return undefined;
  if (!oauth) {
    const values: Record<string, string> = {};
    for (const field of fields) {
      if (field !== "api_key" && field !== "access_token" && field !== "token") return undefined;
      values[field] = stored;
    }
    return values;
  }
  let parsed: ContractJsonV1;
  try { parsed = JSON.parse(stored); } catch { return undefined; }
  if (!isJsonObject(parsed)) return undefined;
  const values: Record<string, string> = {};
  for (const field of fields) {
    const value = field === "token" || field === "access_token" ? parsed.accessToken : field === "refresh_token" ? parsed.refreshToken : parsed[field];
    if (!isSafeSecret(value)) return undefined;
    values[field] = value;
  }
  return values;
};

const sessionKey = (session: ExecutableIntegrationBridgeSessionV1): string => [session.hostSessionId, session.childProcessIdentityDigest].join("\u0000");
// `consumedNonces` is already partitioned by the exact supervised child
// session. Within that session a nonce is one-use across every invocation and
// Connection; binding it to a mutable request field would reopen replay.
const currentLeaseKey = (request: CredentialLeaseRequestV1): string => request.request_nonce;

const stateDigestFromChallenge = (authorizationUrl: string): string | undefined => {
  try {
    const state = new URL(authorizationUrl).searchParams.get("state");
    return state === null || state.length === 0 ? undefined : digest(state);
  } catch {
    return undefined;
  }
};

const scoped = (values: readonly string[], allowed: readonly string[]): boolean => new Set(values).size === values.length && values.every((value) => allowed.includes(value));

/** A package answer must fit one 256 KiB protocol line with its envelope. */
const maximumEgressBodyBytes = 200 * 1024;

export const createExecutableIntegrationCredentialBridge = ({ database, credentials, onePassword, oauth, egress, now = () => new Date() }: ExecutableIntegrationCredentialBridgeOptions): ExecutableIntegrationBridgeV1 => {
  // Replay state belongs to one supervised child session. It must not be a
  // process-wide quota: a retired child releases its state and a new child
  // starts with a fresh bounded budget.
  const consumedNonces = new Map<string, Map<string, number>>();
  const releaseChildSession = (session: ExecutableIntegrationBridgeSessionV1): void => {
    consumedNonces.delete(sessionKey(session));
  };
  return {
    validateDelivery: async (request, context) => {
      if (request.connectionId.length === 0 || request.invocationId.length === 0
        || !Number.isSafeInteger(request.connectionGeneration) || request.connectionGeneration < 1
        || context.hostSessionId.length === 0 || context.childProcessIdentityDigest.length === 0
        || context.packageId.length === 0 || context.packageRevision < 1
        || !Number.isSafeInteger(context.packageRevision)
        || context.packageRevisionDigest.length !== 64 || context.trustGrantDigest.length !== 64) return false;
      const connection = exactConnection(database, context, { connection_id: request.connectionId, connection_generation: request.connectionGeneration });
      return connection !== undefined && invocationIsCurrent(database, request.invocationId, request.connectionId, request.connectionGeneration);
    },
    credentialLease: async (request, context) => {
      const at = now().getTime();
      if (request.host_session_id !== context.hostSessionId || request.child_process_identity_digest !== context.childProcessIdentityDigest) return denial(request, "child_mismatch");
      if (request.package_revision_digest !== context.packageRevisionDigest || request.trust_grant_digest !== context.trustGrantDigest) return denial(request, "grant_mismatch");
      if (!orderedUnique(request.requested_field_names)) return denial(request, "undeclared_field");
      // There is no raw path: `raw_secret_fields` no longer hands a package the secret. Every sealed field is a stand in.
      if (!request.requested_field_names.every((field) => context.manifest.credential_fields.includes(field))) return denial(request, "undeclared_field");
      if (request.requested_ttl_ms <= 0 || request.requested_ttl_ms > maximumLeaseTtlMs || request.request_nonce.length === 0 || request.request_nonce.length > maximumNonceLength) return denial(request, "policy_denied");
      const connection = exactConnection(database, context, request);
      if (connection === undefined) {
        const candidates = listToolConnections(database).filter((row) => row.connectionId === request.connection_id);
        const candidate = candidates.find((row) => row.generation === request.connection_generation);
        if (candidate === undefined && candidates.length > 0) return denial(request, "stale_generation");
        return candidate === undefined || candidate.protocol !== "executable" || !candidate.enabled || candidate.lifecycleState !== "connected" ? denial(request, "connection_not_ready") : denial(request, "grant_mismatch");
      }
      if (!invocationIsCurrent(database, request.invocation_id, request.connection_id, request.connection_generation)) return denial(request, "policy_denied");
      const childSessionKey = sessionKey(context);
      const sessionNonces = consumedNonces.get(childSessionKey) ?? new Map<string, number>();
      const nonce = currentLeaseKey(request);
      const consumedUntil = sessionNonces.get(nonce);
      if (consumedUntil !== undefined) return denial(request, consumedUntil <= at ? "expired" : "replayed");
      if (sessionNonces.size >= maximumConsumedNoncesPerSession) return denial(request, "policy_denied");
      const remainingMs = context.invocationDeadlineAtMs === undefined ? maximumLeaseTtlMs : Math.floor(context.invocationDeadlineAtMs - at);
      if (remainingMs <= 0) return denial(request, "expired");
      const leaseTtlMs = Math.min(request.requested_ttl_ms, remainingMs);
      sessionNonces.set(nonce, at + leaseTtlMs);
      consumedNonces.set(childSessionKey, sessionNonces);
      const values = await leaseFieldMap(credentials, onePassword, connection, request.requested_field_names);
      // A transient credential-provider miss must not permanently consume the
      // child nonce. The reservation still closes the concurrent duplicate
      // window while the provider read is in flight.
      if (values === undefined) {
        sessionNonces.delete(nonce);
        return denial(request, "policy_denied");
      }
      // Reading a secret crosses an asynchronous ownership boundary. Re-check
      // both durable authority and the invocation immediately before emitting
      // the bytes, so a disable/rotation/cancel that raced the read cannot be
      // answered with a still-valid-looking lease.
      if (exactConnection(database, context, request) === undefined) {
        sessionNonces.delete(nonce);
        return denial(request, "connection_not_ready");
      }
      if (!invocationIsCurrent(database, request.invocation_id, request.connection_id, request.connection_generation)) {
        sessionNonces.delete(nonce);
        return denial(request, "policy_denied");
      }
      const issuedAt = new Date(at).toISOString();
      const expiresAt = new Date(at + leaseTtlMs).toISOString();
      if (request.requested_field_names.some((name) => !isSafeSecret(values[name]))) {
        sessionNonces.delete(nonce);
        return denial(request, "policy_denied");
      }
      // A sealed value is read again at send time, and only while this
      // invocation is still dispatching on this exact Connection.
      const readCurrent = (name: string) => async (): Promise<string | undefined> => exactConnection(database, context, request) === undefined || !invocationIsCurrent(database, request.invocation_id, request.connection_id, request.connection_generation)
        ? undefined : (await leaseFieldMap(credentials, onePassword, connection, [name]))?.[name];
      const fields = request.requested_field_names.map((name) => ({ name, value: fieldExposure(name, context.manifest.plain_fields) === "plain" ? values[name] : egress.mint({ runId: request.invocation_id, connectionId: request.connection_id, generation: request.connection_generation, field: name, expiresAtMs: at + leaseTtlMs }, readCurrent(name)) }));
      return {
        protocol_version: request.protocol_version,
        host_session_id: request.host_session_id,
        request_id: request.request_id,
        kind: "credential_lease_grant",
        request_digest: digest(encodeExecutableIntegrationEnvelope(request)),
        lease_id: digest([childSessionKey, nonce, issuedAt].join("\u0000")),
        child_process_identity_digest: request.child_process_identity_digest,
        invocation_id: request.invocation_id,
        connection_id: request.connection_id,
        connection_generation: request.connection_generation,
        fields,
        issued_at: issuedAt,
        expires_at: expiresAt,
        max_reads: 1,
      } satisfies CredentialLeaseGrantV1;
    },
    authorizationAssistance: async (request, context) => {
      if (request.host_session_id !== context.hostSessionId || context.manifest.oauth_callback === undefined) return authorizationFailure(request, "authorization assistance is not approved for this integration");
      if (context.activeInvocationId === undefined || !invocationIsCurrent(database, context.activeInvocationId, request.connection_id, request.connection_generation)) return authorizationFailure(request, "authorization assistance requires an active Catalogue invocation");
      if (!scoped(request.scopes, context.manifest.oauth_callback.scopes)) return authorizationFailure(request, "requested authorization scope is not approved");
      const connection = exactConnection(database, context, request);
      if (connection === undefined) return authorizationFailure(request, "the bound Connection is not ready");
      if (!oauth) return authorizationFailure(request, "the Connections OAuth lifecycle is unavailable");
      const challenge = await oauth.challengeForConnection(connection.connectionId);
      if (challenge === undefined) return authorizationFailure(request, "authorization is not pending for this Connection");
      const stateDigest = stateDigestFromChallenge(challenge.authorizationUrl);
      if (stateDigest === undefined) return authorizationFailure(request, "the Connections OAuth challenge is invalid");
      return authorizationSuccess(request, challenge.authorizationUrl, stateDigest);
    },
    egress: async (request, context) => {
      const failure = (code: OperationErrorV1["code"], message: string): OperationErrorV1 => ({ protocol_version: request.protocol_version, host_session_id: request.host_session_id, request_id: request.request_id, kind: "error", invocation_id: request.invocation_id, code, message });
      if (request.host_session_id !== context.hostSessionId) return failure("unauthorized", "this request does not belong to the supervised package");
      if (exactConnection(database, context, request) === undefined || !invocationIsCurrent(database, request.invocation_id, request.connection_id, request.connection_generation)) return failure("unauthorized", "the bound Connection or invocation is not current");
      const remainingMs = context.invocationDeadlineAtMs === undefined ? undefined : context.invocationDeadlineAtMs - now().getTime();
      const answer = await egress.send(
        { runId: request.invocation_id, connectionId: request.connection_id, generation: request.connection_generation, hosts: context.manifest.allowed_hosts, ...(remainingMs === undefined ? {} : { budgetMs: remainingMs }) },
        { method: request.method, url: request.url, headers: Object.fromEntries(request.headers.map((header) => [header.name.toLowerCase(), header.value])), ...(request.body === undefined ? {} : { body: request.body }) },
      );
      if (!answer.ok) return failure(answer.code === "egress_failed" ? "failed" : "unauthorized", answer.message);
      if (Buffer.byteLength(answer.body) > maximumEgressBodyBytes) return failure("over_limit", "the answer is larger than a package can receive (200 KiB)");
      return {
        protocol_version: request.protocol_version,
        host_session_id: request.host_session_id,
        request_id: request.request_id,
        kind: "egress_result",
        invocation_id: request.invocation_id,
        status: answer.status,
        headers: Object.entries(answer.headers).filter(([, value]) => value.length <= 4096).slice(0, 256).map(([name, value]) => ({ name, value })),
        body: answer.body,
      } satisfies EgressResultV1;
    },
    releaseChildSession,
  };
};
