import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { BackgroundClock } from "../internal/background-clock.js";
import { EMPTY_CONNECTIONS } from "../contracts/empty.js";
import { validateOwnerConfirmation } from "../contracts/validation.js";
import type { Connections } from "./index.js";
import type {
  ConnectionCommandV1,
  ConnectionPlanV1,
  RejectedConnectionPlanV1,
  ConnectionQueryV1,
  ConnectionResultV1,
  ConnectionSnapshotV1,
  PendingConnectionAuthorizationV1,
  OAuthSubscriptionProfile,
  OwnerConfirmationV1,
  RedactedConnectionCommandV1,
  ResultRejectReasonV1,
} from "../contracts/types.js";
import { credentialLocator, type CredentialStore } from "../internal/credentials/os-credential-store.js";
import type { OAuthOperations } from "../internal/credentials/oauth-operations.js";
import { isClientCredentialsAccountLabel, isOAuthAccountLabel, oauthAccountLabel } from "../internal/credentials/oauth-audience.js";
import { readConnectionCredential } from "../internal/credentials/connection-secret.js";
import { normalizeOAuthSubscriptionProfile, planOf } from "../internal/credentials/oauth-profile.js";
import {
  deleteStagedModelConnection,
  findModelConnectionByPlan,
  listStagedModelConnections,
  connectionChecks,
  listCatalogueModelsForConnection,
  modelDetail,
  modelSummary,
  selectModelConnection,
  readModelTargetEligibility,
  fenceModelTarget,
  type ModelTargetEligibilityOwnerV1,
} from "../internal/persistence/model-connection-store.js";
import {
  deleteStagedToolConnection,
  findToolConnectionByPlan,
  listCatalogueToolsForConnection,
  toolSourceDetail,
  toolSourceSummary,
} from "../internal/persistence/tool-connection-store.js";
import { nextAuthorityRevision } from "../internal/persistence/authority-revision.js";
import { createHttpUpstreamProbe, type UpstreamProbe } from "../internal/upstream/model-probe.js";
import { createHttpToolSourceProbe, type ToolSourceProbe } from "../internal/upstream/mcp-client.js";
import { createMcpProtocolAdapter, createProtocolRegistry, type ProtocolRegistry } from "../internal/protocols/registry.js";
import { createOpenApiProtocolAdapter } from "../internal/protocols/openapi.js";
import { createGraphqlProtocolAdapter } from "../internal/protocols/graphql.js";
import { createGoogleDiscoveryProtocolAdapter } from "../internal/protocols/google-discovery.js";
import { createCustomManifestProtocolAdapter } from "../internal/protocols/custom-manifest.js";
import { createGovernedWebsiteProtocolAdapter } from "../internal/protocols/website.js";
import { recheckConnection, startConnectionMaintenance } from "./model-catalogue-maintenance.js";
import type { ArtifactStore } from "../internal/artifacts/local-owner.js";
import { changeConnectionProxy, changeConnectionRules, changeConnectionServer, editConnectionInPlace, withSavedClients } from "./connection-edit.js";
import {
  authorityDigest,
  authorityRevision,
  connectionWrite,
  disconnectWrite,
  readAuthorityState,
  type AuthorityState,
  type ConnectionDraft,
  type DisconnectDraft,
} from "./connection-writes.js";
import { recoverOAuthPlan } from "./oauth-plan-recovery.js";
import { findSignIn, resolveDetectedSignIn, suppliedClient } from "../internal/credentials/oauth-discovery.js";
import { createCredentialRecovery, purgeTarget } from "./credential-recovery.js";
import { buildConnectionPlan, holdsSubscription, type PlannedChange } from "./connection-plan-builder.js";
import type { ExecutableIntegrationPackageBindingV1, ExecutableIntegrationRegistrationMap } from "../internal/executable-integrations/registration.js";
import { markExecutableIntegrationsUnavailable } from "../internal/persistence/tool-connection-store.js";
import { createExpiringMap } from "../internal/expiring-map.js";
import { createPlanSupersede } from "../internal/plan-supersede.js";
import { createPlanLifecycle } from "../internal/plan-lifecycle.js";
import { findModelRouteByPlan, insertModelRouteGeneration, type ModelRouteGenerationRow, nextModelRouteGeneration, writeDefaultModelRoute } from "../internal/persistence/model-route-store.js";

/** Private hand-off from PackageExecutionHost to Connections. */
export interface ExecutableIntegrationConnectionLifecycleV1 { readonly retire: (binding: ExecutableIntegrationPackageBindingV1) => void }
export const createExecutableIntegrationConnectionLifecycle = ({ database, now = () => new Date() }: { readonly database: DatabaseSync; readonly now?: () => Date }): ExecutableIntegrationConnectionLifecycleV1 => ({
  retire: (binding) => markExecutableIntegrationsUnavailable(database, binding, now().toISOString()),
});
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const planTimeToLiveMs = 5 * 60 * 1000;
const oauthPlanTimeToLiveMs = 10 * 60 * 1000;
const confirmationSkewMs = 60 * 1000;
const sweepIntervalMs = 30 * 1000;
/**
 * Elapsed time that no clock change can move.
 *
 * A plan's five minutes must be five real minutes. Wall-clock time is kept for
 * what the owner is shown, because that is the only place a human-readable
 * instant means anything.
 */
const elapsedMs = (): number => Number(process.hrtime.bigint() / 1_000_000n);

/**
 * A prepared change that has not been confirmed yet.
 *
 * The pending credential lives in daemon memory, not on disk. An API key paste
 * is one short interaction bounded by the plan's own five-minute life, so there
 * is nothing a restart could usefully resume. Writing it to the credential store
 * first would only create material that outlives the plan when the daemon dies
 * between prepare and apply. A sweep drops the plan, and the key with it, as
 * soon as that life ends, whether or not anyone calls again.
 */
interface PendingPlan {
  readonly planId: string;
  readonly planDigest: string;
  readonly deadlineMs: number;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly command: RedactedConnectionCommandV1;
  readonly expectedSourceDigest: string;
  /**
   * The authority revision the plan was made against.
   *
   * The digest describes the live rows, and those can return to what they were:
   * connect something and end it again and the digest is what it was before,
   * while the revision has moved on twice. Holding the revision as well means a
   * plan is applied to the state it was shown, not merely to one that looks
   * like it.
   */
  readonly expectedRevision: number;
  readonly change: PlannedChange;
  /** Rebuilt after a restart from the staged sign in, so it can only finish that sign in. */
  readonly resumed?: true;
}
/** A staged sign in that can no longer finish, held only so the owner can cancel it. */
interface StagedSignIn { readonly planId: string; readonly planDigest: string; readonly deadlineMs: number; readonly expiresAtMs: number; readonly staged: true }
export interface LocalConnectionsOptions {
  readonly database: DatabaseSync;
  readonly credentials: CredentialStore;
  /** Private durable OAuth recovery; adapters never receive this owner. */
  readonly oauth?: OAuthOperations;
  /** Dedicated loopback callback address, never the authenticated Desktop UI origin. */
  readonly oauthRedirectUri?: string;
  /** Connect's client metadata document address, the client id for a server that reads one. Its redirect is the IPv4 loopback literal. */
  readonly oauthClientMetadataUrl?: string;
  readonly prepareOAuthCallback?: (profile: OAuthSubscriptionProfile) => Promise<void>;
  readonly releaseOAuthCallback?: (profile: OAuthSubscriptionProfile) => Promise<void>;
  readonly probe?: UpstreamProbe;
  readonly toolProbe?: ToolSourceProbe;
  /** Internal protocol adapters; Connections remains the only lifecycle owner. */
  readonly protocolRegistry?: ProtocolRegistry;
  /** Registrations supplied by the supervised Package host. */
  readonly executableIntegrations?: ExecutableIntegrationRegistrationMap;
  /** Throws when the open database is no longer the file at the configured path. */
  readonly verifyDatabaseIdentity?: () => void;
  /** Private cadence for full source revalidation on the host's clock; production uses five minutes. */
  readonly sourceRefresh?: { readonly clock: BackgroundClock; readonly everyMs: number };
  /** Immutable local owner for MCP App resources discovered from a source. */
  readonly artifacts?: ArtifactStore;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

const rejectedPlan = (planId: string, reason: "unsupported_in_c0" | "invalid_command" | "conflict" | "already_connected" | "sign_in_unavailable"): RejectedConnectionPlanV1 => ({ schema: "ConnectionPlanV1", planId, status: "rejected", reason });
const rejectedResult = (planId: string, reason: ResultRejectReasonV1, detail?: string): ConnectionResultV1 => ({ schema: "ConnectionResultV1", planId, status: "rejected", reason, ...(detail === undefined ? {} : { detail }) });

const snapshotWithPending = (snapshot: ConnectionSnapshotV1, pendingAuthorizations: readonly PendingConnectionAuthorizationV1[]): ConnectionSnapshotV1 => pendingAuthorizations.length === 0 ? snapshot : { ...snapshot, pendingAuthorizations };
const snapshotOf = (database: DatabaseSync, state: AuthorityState, pendingAuthorizations: readonly PendingConnectionAuthorizationV1[] = []): ConnectionSnapshotV1 => state.models.length === 0 && state.toolSources.length === 0 ? snapshotWithPending(EMPTY_CONNECTIONS, pendingAuthorizations) : (() => {
  const checks = connectionChecks(database);
  const models = state.models.map((row) => modelSummary(row, modelDetail(row, listCatalogueModelsForConnection(database, row.connectionId, row.generation), checks.get(row.connectionId))));
  const toolSources = state.toolSources.map((row) => toolSourceSummary(row, toolSourceDetail(row, listCatalogueToolsForConnection(database, row.connectionId, row.generation), checks.get(row.connectionId))));
  const common = { schema: "ConnectionSnapshotV1" as const, authorityId: "local" as const, models, toolSources, generation: authorityRevision(state) };
  const snapshot = state.toolSources.some((source) => source.lifecycleState === "verification_required") ? { ...common, status: "degraded" as const, degradation: "source_unavailable" as const } : { ...common, status: "ready" as const };
  return snapshotWithPending(snapshot, pendingAuthorizations);
})();

export const createLocalConnections = ({
  database,
  credentials,
  oauth,
  oauthRedirectUri,
  oauthClientMetadataUrl,
  prepareOAuthCallback,
  releaseOAuthCallback,
  probe = createHttpUpstreamProbe(),
  toolProbe = createHttpToolSourceProbe(),
  protocolRegistry = createProtocolRegistry({ mcp: createMcpProtocolAdapter(toolProbe), openapi: createOpenApiProtocolAdapter(), graphql: createGraphqlProtocolAdapter(), discovery: createGoogleDiscoveryProtocolAdapter(), custom: createCustomManifestProtocolAdapter(), website: createGovernedWebsiteProtocolAdapter() }),
  executableIntegrations,
  verifyDatabaseIdentity = () => undefined,
  sourceRefresh,
  artifacts,
  now = () => new Date(),
  newId = randomUUID,
}: LocalConnectionsOptions): Connections & { readonly modelTargetEligibility: ModelTargetEligibilityOwnerV1 } => {
  // The sign in each reauthorize plan or add started or took up, so its outcome answers the plan, even once closed. An add asks here because
  // the pass that clears a failed sign in's staging row runs before its next commit. Kept a while and only so many, like the answers of closed plans.
  const reauthorizations = createExpiringMap<string>(30 * 60_000, 512);
  const signInAdds = createExpiringMap<{ readonly operationId: string; readonly ownClient: boolean }>(30 * 60_000, 512);
  const failedSignIn = async (planId: string): Promise<ConnectionResultV1 | undefined> => { const add = signInAdds.get(planId); const outcome = add === undefined ? undefined : await oauth?.status(add.operationId); const refused = add?.ownClient === true && outcome?.status === "failed" && outcome.reason === "exchange_failed"; if (outcome?.status !== "failed" || !refused && outcome.detail === undefined) return undefined; signInAdds.delete(planId); return rejectedResult(planId, refused ? "credential_rejected" : "apply_failed", outcome.detail); };
  const maintenanceParts = { database, credentials, oauth, probe, protocols: protocolRegistry, artifacts, now };
  if (sourceRefresh !== undefined) startConnectionMaintenance(sourceRefresh.clock, maintenanceParts, sourceRefresh.everyMs);
  const oauthRedirectFor = (profile: OAuthSubscriptionProfile): string => profile === "codex_subscription" ? "http://localhost:1455/auth/callback" : profile === "claude_subscription" ? "http://localhost:54545/callback" : oauthRedirectUri ?? "";

  const currentState = (): AuthorityState => readAuthorityState(database);

  /**
   * A plan dies on whichever clock reaches its end first.
   *
   * The monotonic deadline is the one an owner cannot move: rolling the wall
   * clock back cannot revive a plan, and the key it holds still leaves memory on
   * time. The wall clock is kept beside it so a machine that slept, or one whose
   * time jumped forward, expires a plan early rather than late.
   */
  const expired = (plan: { readonly deadlineMs: number; readonly expiresAtMs: number }, atMs: number, wallMs: number): boolean =>
    plan.deadlineMs <= atMs || plan.expiresAtMs <= wallMs;

  // The records a change leaves answer first, so a lost response is answered with the accepted outcome across a restart.
  const plans = createPlanLifecycle<PendingPlan | StagedSignIn, ConnectionResultV1, OwnerConfirmationV1>({ failed: (planId) => rejectedResult(planId, "apply_failed"), durable: (planId, planDigest) => settledResult(planId, planDigest) });
  const reauthorized = (planId: string, planDigest: string): ConnectionResultV1 => { const state = currentState(); return { schema: "ConnectionResultV1", status: "applied", planId, planDigest, currentGeneration: authorityRevision(state), currentStateDigest: authorityDigest(state) }; };
  // A plan replaced or expired while its sign in ran is answered by that sign in, so one that went through is never told it expired.
  const closeExpired = (planId: string): ConnectionResultV1 => {
    const answer = rejectedResult(planId, "plan_expired");
    plans.close(planId, async (ask) => { const operationId = reauthorizations.get(planId); return operationId !== undefined && oauth !== undefined && (await oauth.status(operationId)).status === "succeeded" ? reauthorized(planId, ask.planDigest) : answer; });
    return answer;
  };
  const dropExpired = (atMs: number, wallMs: number): void => {
    for (const [planId, plan] of plans.plans()) if (expired(plan, atMs, wallMs)) closeExpired(planId);
  };
  // Nothing calling in is what expires a plan. The key a plan holds must leave
  // memory on time even if the owner walks away, so the sweep is its own clock.
  const sweep = setInterval(() => dropExpired(elapsedMs(), now().getTime()), sweepIntervalMs);
  sweep.unref();
  const supersede = createPlanSupersede(plans.isOpen, closeExpired);

  /**
   * One writer at a time.
   *
   * Reading the current state, writing the credential and committing the row
   * must be one operation. Two applies that interleave would each check a state
   * the other then changed, and both would report success.
   */
  let writes: Promise<unknown> = Promise.resolve();
  const serialize = <T>(work: () => Promise<T>): Promise<T> => {
    const run = writes.then(work, work);
    writes = run.then(() => undefined, () => undefined);
    return run;
  };

  const { stagedRows, clearStagedWrites, unpurgedRows, purgeDisconnected, endConnectionsWithoutMaterial } = createCredentialRecovery({ database, credentials, oauth, verifyDatabaseIdentity, now, newId });

  /**
   * Recovery that keeps trying.
   *
   * Debris holds the unique index on its upstream, so a credential store that
   * was locked at start must not leave the owner unable to connect that upstream
   * for the life of the daemon. The presence of a staging row is the trigger,
   * not a once-per-run latch, so debris from a failure during this run is
   * cleared at the next call in the same way as debris from the last run.
   */
  // Whether the database this run opened has been reconciled with the
  // credential store. Once is enough: a file swapped under a running daemon is
  // refused by the identity check rather than read.
  let reconciled = false;
  const ensureRecovered = async (): Promise<void> => {
    // Before the first read, not after it. A decision made from the rows of a
    // file that is no longer the one at the configured path is the wrong
    // decision, however carefully the rest of the pass is guarded.
    verifyDatabaseIdentity();
    if (reconciled && stagedRows().length === 0 && unpurgedRows().length === 0) return;
    await serialize(async () => {
      if (!reconciled) {
        // Reconciliation is startup recovery, not a status-read side effect.
        // Running it beside an active callback mistakes its dispatch fence for
        // a process crash and destroys a grant that this daemon is still
        // writing. Serializing and latching it makes that distinction real.
        await oauth?.reconcile();
        // Latched after the pass, not before. A pass that failed did not happen,
        // and the next call has to run it rather than step over it.
        await endConnectionsWithoutMaterial();
        reconciled = true;
      } else {
        // Authorization expiry is an ordinary lifecycle event, not startup
        // debris. Later owner passes reconcile only overdue authorizations;
        // the startup pass already covers that same transition before it
        // fences interrupted token dispatches.
        await oauth?.reconcileExpiredAuthorizations();
      }
      await clearStagedWrites();
      await purgeDisconnected();
    });
  };

  /** The settled outcome of a plan that is already in the database. */
  const settledResult = (planId: string, planDigest: string): ConnectionResultV1 | undefined => {
    const route = findModelRouteByPlan(database, planId);
    if (route !== undefined) {
      return route.planDigest === planDigest
        ? { schema: "ConnectionResultV1", status: "applied", planId, planDigest, currentGeneration: authorityRevision(currentState()), currentStateDigest: authorityDigest(currentState()) }
        : rejectedResult(planId, "invalid_confirmation");
    }
    const row = findModelConnectionByPlan(database, planId) ?? findToolConnectionByPlan(database, planId);
    if (row === undefined || row.lifecycleState === "staging") return undefined;
    // The durable record answers only for the change the owner confirmed. A row
    // carrying some other digest under this identifier is not this change.
    if (row.planDigest !== planDigest) return rejectedResult(planId, "invalid_confirmation");
    // A disconnect that still names credential material has not finished, and
    // recovery has already tried on the way in. So the answer is that it did
    // not apply, and it stays that answer until the material is gone. Falling
    // through instead would let one plan collect a different reason on each
    // attempt as the pending plan aged out under it.
    if (row.lifecycleState === "disconnected" && row.credentialLocator !== undefined) return rejectedResult(planId, "apply_failed");
    // The generation is the row's own, which is the number the first answer
    // carried, so a repeat is the same answer and not a later one. The digest
    // describes the authority as it is now, because that is what it is for: a
    // change made since is a change the owner should see.
    //
    // One row holds one plan, so a connection that was added and then ended
    // carries the ending. A repeat of the add is told the plan is not this
    // row's, which is true of the row, though the add did once apply.
    return { schema: "ConnectionResultV1", status: "applied", planId, planDigest: row.planDigest, currentGeneration: row.revision, currentStateDigest: authorityDigest(currentState()) };
  };

  const stagedSignIn = (planId: string, planDigest: string) => {
    const model = findModelConnectionByPlan(database, planId);
    const row = model ?? findToolConnectionByPlan(database, planId);
    return row !== undefined && row.lifecycleState === "staging" && row.planDigest === planDigest && isOAuthAccountLabel(row.accountLabel) ? { row, model } : undefined;
  };
  const cancelStagedOAuth = async (planId: string, planDigest: string): Promise<ConnectionResultV1 | undefined> => {
    const staged = stagedSignIn(planId, planDigest);
    if (oauth === undefined || oauth.cancelAuthorization === undefined || staged === undefined) return undefined;
    const { row, model } = staged;
    try {
      const oauthState = await oauth.statusForConnection(row.connectionId);
      await oauth.cancelAuthorization(row.connectionId);
      if (releaseOAuthCallback !== undefined) {
        if ("subscriptionProfile" in oauthState) await releaseOAuthCallback(oauthState.subscriptionProfile);
      }
      if (model !== undefined) deleteStagedModelConnection(database, row.connectionId);
      else deleteStagedToolConnection(database, row.connectionId);
      return rejectedResult(planId, "owner_denied");
    } catch {
      return rejectedResult(planId, "apply_failed");
    }
  };

  /**
   * Creates a connection, in the owner's order.
   *
   * The row names the credential, the credential is written and read back, the
   * upstream is asked with the material as it was stored, and only then does the
   * row say connected. Every step before the last is recoverable.
   */
  const addConnection = async (plan: PendingPlan, change: Extract<PlannedChange, { readonly kind: "add" }>, state: AuthorityState, at: Date): Promise<ConnectionResultV1 | ReturnType<typeof plans.wait>> => {
    const planId = plan.planId;
    const staged = findModelConnectionByPlan(database, planId) ?? findToolConnectionByPlan(database, planId);
    if (staged?.lifecycleState === "staging" && isOAuthAccountLabel(staged.accountLabel) && !isClientCredentialsAccountLabel(staged.accountLabel) && oauth !== undefined) {
      // The staging row stays until the sign in settles or the owner cancels it, so every answer short of that hands the plan back open.
      try {
        const challenge = await oauth.challengeForConnection(staged.connectionId);
        if (challenge !== undefined) {
          try { await prepareOAuthCallback?.(challenge.subscriptionProfile); } catch { return plans.wait(rejectedResult(planId, "apply_failed")); }
          return plans.wait({ schema: "ConnectionResultV1", status: "authorization_pending", planId, planDigest: plan.planDigest, operationId: challenge.operationId, authorizationUrl: challenge.authorizationUrl, expiresAt: challenge.expiresAt, ...(challenge.userCode === undefined ? {} : { userCode: challenge.userCode }) });
        }
        const operation = await oauth.statusForConnection(staged.connectionId);
        if (operation.status !== "succeeded") return plans.wait(rejectedResult(planId, "apply_failed", operation.status === "failed" ? operation.detail : undefined));
        const draft: ConnectionDraft = "provider" in staged
          ? { kind: "add_model", provider: staged.provider, endpoint: staged.endpoint, label: staged.label, modelKey: staged.modelKey, wireProfile: staged.wireProfile }
          : staged.protocol === "executable" && staged.packageId !== undefined && staged.packageRevision !== undefined && staged.trustGrantDigest !== undefined
            ? { kind: "add_tool_source", protocol: "executable", source: staged.source, label: staged.label, packageBinding: { packageId: staged.packageId, packageRevision: staged.packageRevision, trustGrantDigest: staged.trustGrantDigest } }
            : { kind: "add_tool_source", protocol: staged.protocol as Exclude<typeof staged.protocol, "executable">, source: staged.source, label: staged.label };
        const write = connectionWrite(draft, { database, models: probe, protocols: protocolRegistry, artifacts, planId, planDigest: plan.planDigest, connectionId: staged.connectionId, generation: staged.generation, revision: staged.revision, credentialKind: staged.credentialKind, credentialLocator: staged.credentialLocator, accountLabel: staged.accountLabel, ...(draft.kind === "add_model" && "provider" in staged ? { subscriptionProfile: staged.subscriptionProfile, wireProfile: staged.wireProfile } : {}) });
        const credential = await readConnectionCredential(credentials, staged);
        const verified = credential.secret !== undefined && await write.verify(credential.secret, credential.accountId);
        if (verified !== true) return plans.wait(rejectedResult(planId, verified === "credential_rejected" ? verified : "verification_failed"));
        write.settle(at.toISOString());
        const applied = write.appliedState(state);
        return { schema: "ConnectionResultV1", status: "applied", planId, planDigest: plan.planDigest, currentGeneration: authorityRevision(applied), currentStateDigest: authorityDigest(applied) };
      } catch { return plans.wait(rejectedResult(planId, "apply_failed")); }
    }
    // A staging row the last attempt could not clear still holds the unique
    // index on this upstream. Left alone it would turn every later attempt
    // into a constraint failure until the daemon restarts, so the unfinished
    // write is cleared here as well as at the next start.
    const failed = await failedSignIn(planId); if (failed !== undefined) return failed;
    await clearStagedWrites();
    // The row must be able to name the credential that is about to exist. If
    // the file behind this handle is no longer the file at the configured
    // path, nothing durable can name it, so no material is created at all.
    verifyDatabaseIdentity();

    const connectionId = newId();
    const generation = 1;
    const locator = change.credentialKind === "api_key" ? credentialLocator(connectionId, change.oauth === undefined ? "api_key" : "oauth_grant", generation) : undefined;
    const stamp = at.toISOString();
    const subscriptionProfile = change.oauth === undefined || change.oauth.kind === "client_credentials" ? "generic_oauth" as const : normalizeOAuthSubscriptionProfile(change.oauth.subscriptionProfile);
    const accountLabel = change.oauth === undefined ? undefined : oauthAccountLabel(change.oauth.deliveryAudience, change.oauth.kind === "client_credentials");
    if (subscriptionProfile === undefined) return rejectedResult(planId, "apply_failed"); if (change.oauth !== undefined && holdsSubscription(database, currentState(), subscriptionProfile)) return rejectedResult(planId, "generation_conflict");
    const revision = nextAuthorityRevision(database);
    const write = connectionWrite(change.draft, {
      database,
      models: probe,
      protocols: protocolRegistry,
      artifacts,
      planId,
      planDigest: plan.planDigest,
      connectionId,
      generation,
      revision,
      credentialKind: change.credentialKind,
      credentialLocator: locator?.account,
      subscriptionProfile,
      wireProfile: change.draft.kind === "add_model" ? change.draft.wireProfile : undefined,
      ...(accountLabel === undefined ? {} : { accountLabel }),
    });
    // The row names the credential before the credential exists. Everything
    // after this point is recoverable: the staging row is the durable record
    // of what to remove.
    write.stage(stamp);
    if (change.oauth?.kind === "oauth") {
      if (oauth === undefined || oauthRedirectFor(subscriptionProfile).length === 0 || locator === undefined) {
        write.discard();
        return rejectedResult(planId, "apply_failed");
      }
      try {
        if (change.oauth.grant !== "device_code") await prepareOAuthCallback?.(subscriptionProfile);
        const challenge = await oauth.begin({
          connectionId,
          provider: change.oauth.provider,
          subscriptionProfile,
          authorizationEndpoint: change.oauth.authorizationEndpoint,
          tokenEndpoint: change.oauth.tokenEndpoint,
          clientId: change.oauth.clientId,
          clientSecret: change.oauth.clientSecret,
          revocationEndpoint: change.oauth.revocationEndpoint,
          scopes: change.oauth.scopes,
          authorizationParameters: change.oauth.authorizationParameters,
          redirectUri: change.oauth.clientId === oauthClientMetadataUrl ? oauthRedirectFor(subscriptionProfile).replace("://localhost:", "://127.0.0.1:") : oauthRedirectFor(subscriptionProfile),
          grantLocator: locator,
          ...(change.oauth.grant === undefined ? {} : { grant: change.oauth.grant }),
          ...(change.oauth.ownClient === true ? { ownClient: true } : {}), ...("issuer" in change.oauth && change.oauth.issuer !== undefined ? { issuer: change.oauth.issuer, ...(change.oauth.issuerResponse === true ? { issuerResponse: true } : {}) } : {}),
        });
        signInAdds.set(planId, { operationId: challenge.operationId, ownClient: change.oauth.ownClient === true });
        return plans.wait({ schema: "ConnectionResultV1", status: "authorization_pending", planId, planDigest: plan.planDigest, operationId: challenge.operationId, authorizationUrl: challenge.authorizationUrl, expiresAt: challenge.expiresAt, ...(challenge.userCode === undefined ? {} : { userCode: challenge.userCode }) });
      } catch {
        if (releaseOAuthCallback !== undefined) await releaseOAuthCallback(subscriptionProfile).catch(() => undefined);
        try { write.discard(); } catch { /* staging recovery owns a failed cleanup */ }
        return rejectedResult(planId, "apply_failed");
      }
    }
    let failure: ResultRejectReasonV1 | undefined = "verification_failed";
    let detail: string | undefined;
    try {
      if (locator !== undefined && change.secret !== undefined) await credentials.put(locator, change.secret);
      // A machine to machine sign in fetches its first token now; the person who typed the client ID and secret is the consent.
      const client = change.oauth?.kind === "client_credentials" ? change.oauth : undefined;
      const fetched = client !== undefined && oauth !== undefined && locator !== undefined ? await oauth.acquire({ connectionId, grantLocator: locator, tokenEndpoint: client.tokenEndpoint, clientId: client.clientId, clientSecret: client.clientSecret, scopes: client.scopes, ...(client.audience === undefined ? {} : { audience: client.audience }), clientAuthentication: client.clientAuthentication ?? "basic" }) : undefined;
      if (fetched?.status === "unavailable") { failure = "credential_rejected"; detail = fetched.detail; throw new Error("token fetch refused"); }
      // The upstream is asked, with the material as it was stored, before
      // the owner is told their agents can use it.
      const credential = await readConnectionCredential(credentials, { connectionId, generation, credentialKind: change.credentialKind, credentialLocator: locator?.account, accountLabel });
      const verified = (locator === undefined || credential.secret !== undefined) && await write.verify(credential.secret, credential.accountId);
      if (verified === "credential_rejected") failure = verified;
      if (typeof verified === "object") { failure = "source_refused"; detail = verified.refusal; }
      if (verified === true) {
        // A pinned model is the Desktop's one-step "connect and use this
        // model" flow.  Settling it without its route leaves a verified model
        // visible to the owner but impossible for an attached agent to call.
        // Keep the catalogue, connection, and matching route in one durable
        // transaction so recovery sees either the staging row or a callable
        // model.
        database.exec("BEGIN IMMEDIATE");
        try {
          write.settle(stamp);
          if (change.draft.kind === "add_model" && change.draft.modelKey !== undefined) {
            writeDefaultModelRoute(database, {
              connectionId,
              connectionGeneration: generation,
              modelKey: change.draft.modelKey,
              revision,
              planId: plan.planId,
              planDigest: plan.planDigest,
            }, stamp);
          }
          database.exec("COMMIT");
          failure = undefined;
        } catch (error) {
          try { database.exec("ROLLBACK"); } catch { /* no transaction remains to roll back */ }
          throw error;
        }
      }
    } catch {
      // A credential store that refuses the key, or a write that fails, is a
      // settled refusal the owner can retry, never an internal error.
      if (failure !== "credential_rejected") {
        console.error(JSON.stringify({ event: "connection_apply_failed", kind: change.draft.kind }));
        failure = "apply_failed";
      }
    }
    if (failure !== undefined) {
      // A cleanup that itself fails is not discarded: the staging row stays,
      // so the next attempt or start recovers it.
      try {
        if (locator !== undefined) await credentials.remove(locator);
        write.discard();
      } catch { /* the staging row is the durable retry */ }
      return rejectedResult(planId, failure, detail);
    }

    // Nothing that can fail runs after the change is durable. The answer is
    // built from what was just written, so a read that fails now cannot turn
    // a saved change into a reported failure.
    const applied = write.appliedState(state);
    return {
      schema: "ConnectionResultV1",
      status: "applied",
      planId,
      planDigest: plan.planDigest,
      currentGeneration: authorityRevision(applied),
      currentStateDigest: authorityDigest(applied),
    };
  };

  /**
   * Ends a connection.
   *
   * One durable write makes it ineligible and takes away everything it offered,
   * so no crash can leave a connection an agent can still reach. The credential
   * goes after that. The owner is told the change is applied once the material
   * is gone, not once the row was written, because the material is the part of a
   * disconnect that matters.
   */
  const endConnection = async (plan: PendingPlan, draft: DisconnectDraft, state: AuthorityState, at: Date): Promise<ConnectionResultV1> => {
    // Nothing durable is written to a database that is no longer the file at the
    // configured path, for the same reason a connection is not created in one.
    verifyDatabaseIdentity();
    const stamp = at.toISOString();
    const write = disconnectWrite(draft, { database, planId: plan.planId, planDigest: plan.planDigest, revision: nextAuthorityRevision(database) });
    write.end(stamp);
    const target = purgeTarget(draft.row);
    // A row naming material Connect cannot account for is ended and left
    // holding its pointer. The connection is over, and the owner is told the
    // removal did not happen, which is what is true.
    if (!target.ours) return rejectedResult(plan.planId, "apply_failed");
    // Read before the grant goes; the provider is asked after the local removal, so its answer never holds the disconnect.
    const signOut = target.locator?.kind === "oauth_grant" ? await oauth?.revocation?.({ connectionId: draft.row.connectionId, grantLocator: target.locator }).catch(() => undefined) : undefined;
    try {
      if (target.locator !== undefined) await credentials.remove(target.locator);
      write.purged(stamp);
      void signOut?.();
    } catch {
      // The row keeps its locator, so the next call finishes the purge. Saying
      // the disconnect is done while the owner's key is still stored is the one
      // thing this must never do.
      return rejectedResult(plan.planId, "apply_failed");
    }
    // The answer is built from what was just written, so a read that fails now
    // cannot turn a change that happened into a reported failure.
    const applied = write.appliedState(state);
    return {
      schema: "ConnectionResultV1",
      status: "applied",
      planId: plan.planId,
      planDigest: plan.planDigest,
      currentGeneration: authorityRevision(applied),
      currentStateDigest: authorityDigest(applied),
    };
  };

  /** Persists one catalogue choice under the same reviewed connection plan. */
  const selectConnectionModel = async (plan: PendingPlan, change: Extract<PlannedChange, { readonly kind: "select_model" }>, at: Date): Promise<ConnectionResultV1> => {
    verifyDatabaseIdentity();
    // The model and the default route move in one write, under a revision taken inside it, or neither does.
    database.exec("BEGIN IMMEDIATE");
    try {
      const revision = nextAuthorityRevision(database);
      selectModelConnection(database, {
        connectionId: change.connectionId,
        generation: change.generation,
        currentRevision: change.revision,
        revision,
        modelKey: change.modelKey,
        planId: plan.planId,
        planDigest: plan.planDigest,
      }, at.toISOString());
      writeDefaultModelRoute(database, {
        connectionId: change.connectionId,
        connectionGeneration: change.generation,
        modelKey: change.modelKey,
        revision,
        planId: plan.planId,
        planDigest: plan.planDigest,
      }, at.toISOString());
      database.exec("COMMIT");
    } catch (error) {
      try { database.exec("ROLLBACK"); } catch { /* no transaction remains to roll back */ }
      throw error;
    }
    const applied = currentState();
    return {
      schema: "ConnectionResultV1",
      status: "applied",
      planId: plan.planId,
      planDigest: plan.planDigest,
      currentGeneration: authorityRevision(applied),
      currentStateDigest: authorityDigest(applied),
    };
  };

  const configureModelRoute = async (plan: PendingPlan, change: Extract<PlannedChange, { readonly kind: "model_route" }>, state: AuthorityState, at: Date): Promise<ConnectionResultV1> => {
    verifyDatabaseIdentity();
    // A plan from another session may have given this model a route after this plan was made, so the rule is checked again with the write.
    // The revision is taken inside the write, so a refused or failed write stamps nothing.
    database.exec("BEGIN IMMEDIATE");
    let revision: number;
    try {
      if (nextModelRouteGeneration(database, change.routeId, change.modelId) !== change.generation) { database.exec("ROLLBACK"); return rejectedResult(plan.planId, "generation_conflict"); }
      revision = nextAuthorityRevision(database);
      const route: ModelRouteGenerationRow = { schema: "ModelRouteV1", routeId: change.routeId, generation: change.generation, revision, label: change.label, modelId: change.modelId, targets: change.targets, policy: change.policy, lifecycleState: "active", planId: plan.planId, planDigest: plan.planDigest };
      insertModelRouteGeneration(database, route, at.toISOString());
      database.exec("COMMIT");
    } catch (error) {
      try { database.exec("ROLLBACK"); } catch { /* no transaction remains to roll back */ }
      throw error;
    }
    const applied = { ...state, revision };
    return { schema: "ConnectionResultV1", status: "applied", planId: plan.planId, planDigest: plan.planDigest, currentGeneration: authorityRevision(applied), currentStateDigest: authorityDigest(applied) };
  };

  return {
    recheck: (connectionId) => recheckConnection(maintenanceParts, connectionId),
    modelTargetEligibility: { read: (connectionId, generation, at, upstreamModelId) => readModelTargetEligibility(database, connectionId, generation, at, upstreamModelId), fence: (connectionId, generation, reason, until, at, upstreamModelId) => fenceModelTarget(database, connectionId, generation, reason, until, at, upstreamModelId) },
    snapshot: async (_query: ConnectionQueryV1): Promise<ConnectionSnapshotV1> => {
      await ensureRecovered();
      dropExpired(elapsedMs(), now().getTime());
      const pendingAuthorizations: PendingConnectionAuthorizationV1[] = [];
      if (oauth !== undefined) for (const row of listStagedModelConnections(database)) {
        if (!isOAuthAccountLabel(row.accountLabel)) continue;
        const operation = await oauth.statusForConnection(row.connectionId);
        if (operation.status !== "authorization_pending" && operation.status !== "succeeded") continue;
        pendingAuthorizations.push({ schema: "PendingConnectionAuthorizationV1", connectionId: row.connectionId, provider: row.provider, label: row.label, planId: row.planId, planDigest: row.planDigest, state: operation.status === "succeeded" ? "authorized" : "authorization_pending" });
      }
      return await withSavedClients(snapshotOf(database, currentState(), pendingAuthorizations), oauth);
    },

    prepare: async (requested: ConnectionCommandV1, session: string | undefined): Promise<ConnectionPlanV1> => {
      const holdNewest = supersede.claim();
      await ensureRecovered();
      const planId = newId();
      const command = requested.kind === "add_tool_source" && requested.credential.kind === "detect" ? await resolveDetectedSignIn(requested, oauthRedirectFor("generic_oauth"), credentials, oauthClientMetadataUrl, oauth?.ownedClients) : requested;
      if ("cause" in command) return { ...rejectedPlan(planId, "sign_in_unavailable"), ...command };
      // A tool source signs in again the way its address asks today, found as when it was added, and through its own app unless the owner names another.
      const again = command.kind === "reauthorize" && oauthRedirectFor("generic_oauth").length > 0 ? currentState().toolSources.find((row) => row.connectionId === command.connectionId) : undefined;
      const signIn = again === undefined || command.kind !== "reauthorize" ? undefined : await findSignIn(again.protocol, again.source, oauthRedirectFor("generic_oauth"), credentials, oauthClientMetadataUrl, { supplied: suppliedClient(command) ?? (again.credentialLocator === undefined ? undefined : await oauth?.ownClientId({ kind: "oauth_grant", account: again.credentialLocator }).then((clientId) => clientId === undefined ? undefined : { clientId })), owned: oauth?.ownedClients }).catch(() => undefined);
      if (signIn !== undefined && "cause" in signIn) return { ...rejectedPlan(planId, "sign_in_unavailable"), ...signIn };
      const at = now();
      dropExpired(elapsedMs(), at.getTime());
      if (command.kind !== "add_model" && command.kind !== "add_tool_source" && command.kind !== "add_agentcard" && command.kind !== "select_model" && command.kind !== "disconnect" && command.kind !== "reauthorize" && command.kind !== "configure_model_route" && command.kind !== "edit_connection") return rejectedPlan(planId, "unsupported_in_c0");
      // Surrounding whitespace is refused rather than trimmed: the credential
      // store must hand back the exact bytes it was given, and a secret nobody
      // meant to type a space into is more likely a paste accident than a key.
      const credential = command.kind === "edit_connection" ? command.credential ?? { kind: "none" as const } : command.kind === "disconnect" || command.kind === "select_model" || command.kind === "reauthorize" || command.kind === "configure_model_route" ? { kind: "none" as const } : command.credential;
      if ((credential.kind === "api_key" || credential.kind === "agentcard_user_token") && (credential.value.length === 0 || credential.value.trim() !== credential.value)) return rejectedPlan(planId, "invalid_command");
      const secret = credential.kind === "api_key" || credential.kind === "agentcard_user_token" ? credential.value : undefined;

      const normalizedCommand = command.kind === "configure_model_route" && command.routeId === undefined ? { ...command, routeId: newId() } : command;
      const outcome = await buildConnectionPlan({ database, protocolRegistry, executableIntegrations, state: currentState(), command: normalizedCommand, secret, ...(signIn === undefined ? {} : { signIn }) });
      if ("reason" in outcome) return { ...rejectedPlan(planId, outcome.reason), ...outcome };

      const state = currentState();
      const expectedSourceDigest = authorityDigest(state);
      // Browser authorization has the same lifetime as the durable OAuth
      // operation. Normal confirmation plans stay deliberately short.
      const timeToLiveMs = outcome.change.kind === "add" && outcome.change.oauth?.kind === "oauth"
        ? oauthPlanTimeToLiveMs
        : planTimeToLiveMs;
      const expiresAtMs = at.getTime() + timeToLiveMs;
      const expiresAt = new Date(expiresAtMs).toISOString();
      const changeSummary = { redactedChanges: outcome.changes };
      const planDigest = digest(JSON.stringify({ planId, command: outcome.command, expiresAt, expectedGeneration: authorityRevision(state), expectedSourceDigest, changeSummary }));
      plans.open(planId, {
        planId,
        planDigest,
        deadlineMs: elapsedMs() + timeToLiveMs,
        issuedAtMs: at.getTime(),
        expiresAtMs,
        command: outcome.command,
        expectedSourceDigest,
        expectedRevision: authorityRevision(state),
        change: outcome.change,
      });
      const proposed = outcome.command;
      holdNewest(session, "connectionId" in proposed ? [proposed.kind, proposed.connectionId] : proposed.kind === "add_model" ? [proposed.kind, proposed.provider, proposed.endpoint] : proposed.kind === "add_tool_source" ? [proposed.kind, proposed.protocol, proposed.source] : proposed.kind === "add_agentcard" ? [proposed.kind] : [proposed.kind, proposed.modelId], planId);
      return {
        schema: "ConnectionPlanV1",
        planId,
        status: "ready",
        command: outcome.command,
        planDigest,
        expiresAt,
        expectedGeneration: authorityRevision(state),
        expectedSourceDigest,
        changeSummary,
      };
    },

    apply: async (planId: string, confirmation: OwnerConfirmationV1): Promise<ConnectionResultV1> => {
      await ensureRecovered();
      return serialize(async () => {
        // What the owner confirmed is read before anything is looked up, so no
        // durable record can answer for a change that was never approved.
        if (!validateOwnerConfirmation(confirmation) || confirmation.planId !== planId) return rejectedResult(planId, "invalid_confirmation");
        // The database answers next, so a lost response is answered with the
        // accepted outcome across a restart rather than repeated as a second
        // ambiguous effect. A plan that still owns a staged sign in is the
        // exception: that sign in answers, not what its closed plan was told.
        const already = stagedSignIn(planId, confirmation.planDigest) === undefined ? await plans.answered(planId, confirmation) : undefined;
        if (already !== undefined) return already;

        const at = now();
        // A staged sign in outlives a restart. It comes back as a plan that can
        // only finish that sign in, or, once it can no longer finish, as one the
        // owner can only cancel. Denial is the durable recovery action, and it
        // keeps the row until all owned material has been removed.
        if (!plans.isOpen(planId)) {
          const restored = await recoverOAuthPlan(database, oauth, planId, confirmation.planDigest);
          const life = { planId, planDigest: confirmation.planDigest, deadlineMs: elapsedMs() + oauthPlanTimeToLiveMs, expiresAtMs: at.getTime() + oauthPlanTimeToLiveMs };
          if (restored !== undefined) plans.open(planId, { ...life, issuedAtMs: Number.NEGATIVE_INFINITY, resumed: true, command: restored.command, expectedSourceDigest: restored.expectedSourceDigest, expectedRevision: restored.expectedRevision, change: { kind: "add", draft: restored.draft, credentialKind: "api_key", secret: undefined } });
          else if (confirmation.decision === "deny" && stagedSignIn(planId, confirmation.planDigest) !== undefined) plans.open(planId, { ...life, staged: true });
        }
        const open = plans.plan(planId);
        if (open === undefined) return rejectedResult(planId, "invalid_confirmation");
        // The first approved OAuth apply intentionally creates this plan's
        // staging row before opening the system browser. Its second approval
        // settles that same row after the callback; it is not a conflicting
        // authority change.
        const resumed = "staged" in open || open.resumed === true || (open.change.kind === "add" && open.change.oauth?.kind === "oauth"
          && (findModelConnectionByPlan(database, planId) ?? findToolConnectionByPlan(database, planId))?.lifecycleState === "staging");
        if (!resumed && expired(open, elapsedMs(), at.getTime())) { const answer = closeExpired(planId); return await plans.answered(planId, confirmation) ?? answer; }
        // An approval carries the instant it was made. One from before the plan
        // existed, or from after it died, did not come from this interaction. A
        // confirmation that does not match in full leaves the plan open.
        const confirmedAtMs = Date.parse(confirmation.confirmedAt);
        const matches = (held: PendingPlan | StagedSignIn): boolean => confirmation.planDigest === held.planDigest && ("staged" in held ? confirmation.decision === "deny"
          : resumed || (Number.isFinite(confirmedAtMs) && confirmedAtMs >= held.issuedAtMs - confirmationSkewMs && confirmedAtMs <= held.expiresAtMs + confirmationSkewMs));
        // From here every answer is the plan's last and is kept, so the same confirmation is told it again.
        return await plans.take(planId, matches, async (plan) => {
          if (confirmation.decision === "deny") {
            const cancelled = await cancelStagedOAuth(planId, plan.planDigest);
            if (cancelled !== undefined) return "reason" in cancelled && cancelled.reason === "apply_failed" ? plans.wait(cancelled) : cancelled;
            return resumed ? plans.wait(rejectedResult(planId, "invalid_confirmation")) : rejectedResult(planId, "owner_denied");
          }
          if ("staged" in plan) return plans.wait(rejectedResult(planId, "invalid_confirmation"));

          const state = currentState();
          if (!resumed && plan.change.kind !== "reauthorize" && (authorityDigest(state) !== plan.expectedSourceDigest || authorityRevision(state) !== plan.expectedRevision)) return rejectedResult(planId, "generation_conflict");

          if (plan.change.kind === "reauthorize") {
            const change = plan.change;
            const model = state.models.find((row) => row.connectionId === change.connectionId);
            const target = change.oauth === undefined ? model : state.toolSources.find((row) => row.connectionId === change.connectionId);
            if (target === undefined || target.generation !== change.generation || target.revision !== change.revision || model !== undefined && (model.provider !== change.provider || model.subscriptionProfile !== change.profile) || target.credentialLocator !== change.locator) return rejectedResult(planId, "generation_conflict");
            if (oauth === undefined) return rejectedResult(planId, "apply_failed");
            const definition = change.oauth ?? (model === undefined ? undefined : planOf(model));
            if (definition === undefined) return rejectedResult(planId, "apply_failed");
            const existing = await oauth.statusForConnection(change.connectionId);
            // A sign in through the owner's own app ends an older page, as it may carry other app details, and starts its own.
            const older = existing.status === "authorization_pending" && change.oauth?.ownClient === true && reauthorizations.get(planId) !== existing.operationId;
            if (older) await oauth.retire(existing.operationId); else if (existing.status === "authorization_pending") {
              const challenge = await oauth.challengeForConnection(change.connectionId);
              if (challenge === undefined) return rejectedResult(planId, "apply_failed");
              reauthorizations.set(planId, challenge.operationId);
              return plans.wait({ schema: "ConnectionResultV1", status: "authorization_pending", planId, planDigest: plan.planDigest, operationId: challenge.operationId, authorizationUrl: challenge.authorizationUrl, expiresAt: challenge.expiresAt, ...(challenge.userCode === undefined ? {} : { userCode: challenge.userCode }) });
            }
            if (existing.status === "succeeded" && reauthorizations.get(planId) === existing.operationId) {
              reauthorizations.delete(planId);
              // A tool source asks its server again with the new sign in, so its row is right before the owner looks.
              if (change.oauth !== undefined) await recheckConnection(maintenanceParts, change.connectionId).catch(() => undefined);
              return reauthorized(planId, plan.planDigest);
            }
            if (existing.status === "failed" && reauthorizations.get(planId) === existing.operationId && (existing.detail !== undefined || change.oauth?.ownClient === true && existing.reason === "exchange_failed")) { reauthorizations.delete(planId); return rejectedResult(planId, change.oauth?.ownClient === true && existing.reason === "exchange_failed" ? "credential_rejected" : "apply_failed", existing.detail); }
            if (definition.grant !== "device_code") try { await prepareOAuthCallback?.(plan.change.profile); } catch (error) {
              if (error instanceof Error) return rejectedResult(planId, "apply_failed");
              throw error;
            }
            try {
              const challenge = await oauth.begin({ connectionId: plan.change.connectionId, provider: plan.change.provider, subscriptionProfile: plan.change.profile, authorizationEndpoint: definition.authorizationEndpoint, tokenEndpoint: definition.tokenEndpoint, ...("publicClientId" in definition ? { clientId: definition.publicClientId } : { clientId: definition.clientId, clientSecret: definition.clientSecret, revocationEndpoint: definition.revocationEndpoint }), scopes: definition.scopes, authorizationParameters: definition.authorizationParameters, redirectUri: oauthRedirectFor(plan.change.profile), grantLocator: { kind: "oauth_grant", account: plan.change.locator }, ...(definition.grant === undefined ? {} : { grant: definition.grant }), ...(plan.change.oauth?.ownClient === true ? { ownClient: true } : {}), ...(plan.change.oauth?.issuer === undefined ? {} : { issuer: plan.change.oauth.issuer, ...(plan.change.oauth.issuerResponse === true ? { issuerResponse: true } : {}) }) });
              reauthorizations.set(planId, challenge.operationId);
              return plans.wait({ schema: "ConnectionResultV1", status: "authorization_pending", planId, planDigest: plan.planDigest, operationId: challenge.operationId, authorizationUrl: challenge.authorizationUrl, expiresAt: challenge.expiresAt, ...(challenge.userCode === undefined ? {} : { userCode: challenge.userCode }) });
            } catch (error) {
              reauthorizations.delete(planId);
              if (releaseOAuthCallback !== undefined) await releaseOAuthCallback(plan.change.profile).catch(() => undefined);
              if (error instanceof Error) return rejectedResult(planId, "apply_failed");
              throw error;
            }
          }
          if (plan.change.kind === "proxy" || plan.change.kind === "server" || plan.change.kind === "rules") return plan.change.kind === "proxy" ? changeConnectionProxy(maintenanceParts, plan, plan.change, at) : plan.change.kind === "rules" ? changeConnectionRules(database, plan, plan.change, at) : changeConnectionServer(database, plan, plan.change, at);
          if (plan.change.kind === "edit") return editConnectionInPlace({ database, credentials, oauth, probe, protocols: protocolRegistry, artifacts, recheck: (id) => recheckConnection(maintenanceParts, id) }, plan, plan.change, at);
          if (plan.change.kind === "disconnect") return endConnection(plan, plan.change.draft, state, at);
          if (plan.change.kind === "select_model") return selectConnectionModel(plan, plan.change, at);
          if (plan.change.kind === "model_route") return configureModelRoute(plan, plan.change, state, at);
          return addConnection(plan, plan.change, state, at);
        }) ?? rejectedResult(planId, "invalid_confirmation");
      });
    },
  };
};
