import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentAccess } from "../../agent-access/index.js";
import type { OwnerConfirmationV1 } from "../../contracts/types.js";
import { createAgentAdapters } from "../agents/adapters/index.js";
import { createAgentImports } from "../agents/agent-imports.js";
import { createBrowserSetup } from "../browser/browser-setup.js";
import { createLogins } from "../logins/logins-setup.js";
import { createAppUpdater } from "../update/app-updater.js";
import { createLocalAgentAccess } from "../../agent-access/local-owner.js";
import { inProject, type Catalogue } from "../../catalogue/index.js";
import { createLocalCatalogue } from "../../catalogue/local-owner.js";
import { createModelDelivery } from "../../catalogue/model-delivery.js";
import { startScheduleRunner } from "../../catalogue/schedules.js";
import { startCatalogueFeed } from "../../packages/catalogue-feed.js";
import { relabelBuiltTools } from "../persistence/built-tool-store.js";
import { startFollowingHarnessSettings } from "../trust/trust-inherit.js";
import { startWatchingHarnessHooks } from "../agents/harness-tool-gate.js";
import { TRUST, trustAmount } from "../trust/trust-settings.js";
import { startEventSender } from "../../catalogue/event-hooks.js";
import { startTelemetryExport, telemetryStatus } from "../upstream/otlp-export.js";
import { connectEnvironment, environmentInUse } from "../lifecycle/connect-environment.js";
import { controlApiStatus } from "../control/control-api-port.js";
import { createLocalConnections } from "../../connections/local-owner.js";
import { warmModelCredentials } from "../../connections/model-catalogue-maintenance.js";
import { createPlanUsageReader } from "../agents/plan-usage-read.js";
import type { Connections } from "../../connections/index.js";
import { removeStaleControlSocket, startControlServer, type ControlServer } from "../control/control-server.js";
import { controlSocketPath } from "../control/control-client.js";
import { dataDirectory, openOwnerDatabase, type OwnerDatabase } from "../persistence/owner-database.js";
import { createMacLink } from "../reach/mac-link.js";
import { createHandover } from "../reach/sign-in-handover.js";
import { createGuestHandover } from "../reach/handover-take.js";
import { createMemberKeys } from "../reach/member-keys.js";
import { createRunnerBridge, setUpMissingRunner } from "../reach/runner-bridge.js";
import { runnerBehind } from "../reach/runner-install.js";
import { keepRunnerModelDoor, runnerModelDoorEnvironment } from "../reach/runner-model-door.js";
import { createPhoneDoor } from "../reach/phone-door.js";
import { createPhonePresence } from "../reach/phone-presence.js";
import { createOpenCodeServe } from "../agents/opencode-serve.js";
import { createSharedSets } from "../reach/shared-sets.js";
import { createTeam, type Team } from "../reach/team.js";
import { createTeamSso, type TeamSso } from "../reach/team-sso.js";
import { compactOwnerDatabase } from "../persistence/owner-database-compaction.js";
import { enclavisWebLinks } from "../persistence/paired-device-store.js";
import { connectPaused, heldLabel } from "../persistence/connect-hold-store.js";
import { createProductProjection, type ProductProjection } from "../projection/product-projection.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { acquireOwnerLock, type OwnerLock } from "../lifecycle/owner-lock.js";
import { boundServiceLogs, checkPendingReset, connectAgentAddressFile, connectOAuthCallbackAddressFile, ensureOwnedDataDirectory } from "../lifecycle/data-directory.js";
import { startBrowserServer, type BrowserServer } from "../control/browser-server.js";
import { askForRoom } from "../control/browser-access.js";
import { holdCredentials } from "../credentials/held-credentials.js";
import { borrowHarnessSignIns, withHarnessSignIns } from "../credentials/harness-sign-ins.js";
import { stopClaudeSignIn, withHarnessModels } from "../agents/claude-sign-in.js";
import { computerName, withComputerName } from "../host/computer-name.js";
import { createOsCredentialStore } from "../credentials/os-credential-store.js";
import { createFileCredentialStore } from "../credentials/file-credential-store.js";
import { inspectCredentialStore, watchCredentialStore } from "../credentials/store-status.js";
import { createOnePasswordCredentialProvider } from "../credentials/onepassword-provider.js";
import { createOAuthOperations } from "../credentials/oauth-operations.js";
import { createHttpOAuthExchange } from "../credentials/oauth-http-exchange.js";
import { startOAuthCallbackServer, type OAuthCallbackServer } from "../credentials/oauth-callback-server.js";
import { createCanaryWitness } from "../agents/canary-witness.js";
import { createGrantRegister, type GrantRegister } from "../agents/grants.js";
import { projectRunCleanup } from "../agents/project-work.js";
import { protectExistingLinks } from "../agents/shared-session.js";
import { startMemoryRunner } from "../agents/memory-runner.js";
import { startSourceFetch } from "../control/source-fetch.js";
import { startRepairDoctor } from "../../agent-access/repair-doctor.js";
import { startModelEndpoint } from "../agents/model-endpoint.js";
import { answerInsideExecute } from "../agents/mcp-resource.js";
import { HARNESS_HOLD_MS, waitForOwner } from "../agents/approval-wait.js";
import { agentOfAttachment, answerAsAgent } from "../agents/agent-approval.js";
import type { ModelEndpoint } from "../agents/model-endpoint-primitives.js";
import { createHttpToolCallChannel } from "../upstream/mcp-client.js";
import { createMcpProtocolAdapter, createProtocolRegistry } from "../protocols/registry.js";
import { createOpenApiProtocolAdapter } from "../protocols/openapi.js";
import { createGraphqlProtocolAdapter } from "../protocols/graphql.js";
import { createGoogleDiscoveryProtocolAdapter } from "../protocols/google-discovery.js";
import { createCustomManifestProtocolAdapter } from "../protocols/custom-manifest.js";
import { createGovernedWebsiteProtocolAdapter } from "../protocols/website.js";
import { billEarlierGoAttemptsAsPlan, recoverInvocationsAfterRestart } from "../persistence/invocation-store.js";
import { createArtifactStore } from "../artifacts/local-owner.js";
import type { Packages } from "../../packages/index.js";
import { createLocalPackages } from "../../packages/local-owner.js";
import type { Toolkits } from "../../toolkits/index.js";
import { createLocalToolkits } from "../../toolkits/local-owner.js";
import { createHerdrHost, type HerdrHost } from "../host/herdr-host.js";
import { createWorkspaces } from "../host/herdr-workspaces.js";
import { createPackageExecutionHost, type PackageExecutionHostV1 } from "../host/package-execution-host-v1.js";
import { createExecutableIntegrationCredentialBridge } from "../executable-integrations/credential-bridge.js";
import { createCredentialEgress } from "../upstream/credential-egress.js";
import { createExecutableIntegrationProtocolAdapter } from "../protocols/executable-integration.js";
import type { ExecutableIntegrationRegistration } from "../executable-integrations/registration.js";
import type { DatabaseSync } from "node:sqlite";
import { findPackageInstallationTrust, findPackageRevision, listPackageInstallations, listPackageRevisionFiles } from "../persistence/package-store.js";
import { findToolConnectionByPlan, listStagedToolConnections, listToolConnections, listUnpurgedToolConnections, markExecutableIntegrationsUnavailable, toolPredatesSetup } from "../persistence/tool-connection-store.js";
import { installedAcquisitionBinaryDirectory } from "../../agent-access/acquisition-installer.js";
import { createProductState, type ProductState } from "../control/product-state.js";
import { createProductControlQuery } from "../control/product-control.js";
import { createLocalChannelDelivery } from "../../channels/local-owner.js";
import type { ChannelDelivery } from "../../channels/index.js";
import { connectBuild, connectVersion, createRuntimeIdentity } from "../host/runtime-identity.js";
import { readConnectionSecret } from "../credentials/connection-secret.js";
import { createEmptyCatalogue } from "../../catalogue/empty-owner.js";
import { createFederatedCatalogue } from "../../catalogue/federated-owner.js";
import { createFederatedConnections } from "../../connections/federated-owner.js";
import { createLocalAuthorityAdapter } from "../adapters/local-authority-adapter.js";
import { startEnclavisAccountSession } from "../adapters/enclavis/account-session.js";
import { DEFAULT_ENCLAVIS_DEPLOYMENT, enclavisSignInOrigin, normalizeEnclavisDeployment } from "../adapters/enclavis/deployment.js";
import { createEnclavisAuthorityAdapter, type EnclavisAuthorityAdapter } from "../adapters/enclavis/enclavis-authority-adapter.js";
import { roomWakeCertified, roomWakeWorks, runHostedRoomWake, runRoomWake, stopRoomWakeOrphan } from "../../agent-access/channel-wake.js";
import { connectProductControlCompatibilityV1 } from "@enclavis/connect-sdk";
import type { RemoteAuthorityRegistrationV1 } from "@enclavis/connect-sdk/contracts";
import { findLiveAttachment, liveAttachments } from "../persistence/attachment-store.js";
import { createToolsFolderSync } from "../agents/tools-folder-sync.js";
import { attachmentUsable } from "../persistence/attachment-repair-store.js";
import { currentToolkit } from "../../toolkits/local-owner.js";
import { projectInvocationUsage } from "../projection/usage-projection.js";
import { queryUsage } from "../projection/usage-query.js";
import { recoverAttachSkills } from "../control/attach-skills.js";
import { projectToolCallLog } from "../projection/tool-call-log.js";
import { enclavisChatAgentId } from "../agents/enclavis-chat-caller.js";
import { createHostLifetime } from "./host-lifetime.js";
import { createBackgroundClock } from "../background-clock.js";
import { startModelPriceFeed } from "../upstream/model-price-feed.js";
import { startHarnessUpdates } from "../agents/harness-updates.js";
import { createReports, type ReportsV1 } from "../reports/reports.js";
import { noteFault, watchForCrashes } from "../reports/report-faults.js";

export interface ProductionHost {
  readonly connections: Connections;
  readonly catalogue: Catalogue;
  readonly agentAccess: AgentAccess;
  readonly packages: Packages;
  readonly toolkits: Toolkits;
  readonly channels: ChannelDelivery;
  readonly herdr: HerdrHost;
  readonly projection: ProductProjection;
  readonly database: OwnerDatabase;
  readonly control: ControlServer;
  readonly browser: BrowserServer;
  readonly agent: ModelEndpoint;
  readonly grants: GrantRegister;
  readonly productState: ProductState;
  readonly oauthCallback: OAuthCallbackServer;
  readonly enclavis?: EnclavisAuthorityAdapter;
  readonly lock: OwnerLock;
  readonly reports: ReportsV1;
  close(): Promise<void>;
}

/** Startup failed while the Package host still owns a child that needs retryable cleanup. */
export class ProductionStartupCleanupError extends AggregateError {
  readonly startupError: Error;
  readonly retryCleanup: () => Promise<void>;
  constructor(startupError: Error, shutdownError: Error, retryCleanup: () => Promise<void>) {
    super([startupError, shutdownError], "Connect startup failed and Package-host cleanup is still pending");
    this.name = "ProductionStartupCleanupError";
    this.startupError = startupError;
    this.retryCleanup = retryCleanup;
  }
}
export const isProductionStartupCleanupError = (value: Error): value is ProductionStartupCleanupError => value instanceof ProductionStartupCleanupError;

/** Builds host candidates only from enabled, current Package rows whose trust, artifact, and immutable file snapshot agree. */
export const listEnabledExecutableIntegrationCandidates = (database: DatabaseSync, includeStagedDesired = false): readonly import("../host/package-execution-host-v1.js").PackageExecutionHostCandidateV1[] => {
  // SAFETY: candidates are constructed below only after trust, artifact, and snapshot identity checks.
  const candidates = [] as import("../host/package-execution-host-v1.js").PackageExecutionHostCandidateV1[];
  for (const installation of listPackageInstallations(database)) {
    const eligibleState = installation.lifecycleState === "enabled" || (includeStagedDesired && (installation.lifecycleState === "staged" || installation.lifecycleState === "applying" || installation.lifecycleState === "updating") && installation.desiredState === "enabled");
    if (!eligibleState || (!includeStagedDesired && installation.currentRevision !== undefined && installation.currentRevision !== installation.revision)) continue;
    const revision = findPackageRevision(database, installation.packageId, installation.revision);
    if (revision === undefined) continue;
    const contribution = revision.manifest.contributions.find((entry) => entry.kind === "executable_integration");
    if (contribution === undefined) continue;
    const trust = findPackageInstallationTrust(database, installation.installationId);
    if (trust === undefined || !("integrationId" in trust.grant) || trust.grant.packageId !== installation.packageId || trust.grant.packageRevision !== installation.revision || revision.rootArtifactId !== trust.grant.rootArtifactId || trust.grant.contentSha256 !== revision.rootSha256) throw new Error(`Enabled executable Package ${installation.packageId}@${installation.revision} has no valid trust binding`);
    const files = listPackageRevisionFiles(database, installation.packageId, installation.revision, contribution.contributionId);
    const admitted = new Map(contribution.admittedFiles.map((file) => [file.path, file]));
    const manifestFile = files.find((file) => file.path === "manifest.json");
    const executableGrant = trust.grant;
    if (!(("integrationId" in executableGrant) && manifestFile !== undefined && manifestFile.sha256 === executableGrant.manifestSha256 && manifestFile.executable === false && manifestFile.size > 0)) throw new Error(`Enabled executable Package ${installation.packageId}@${installation.revision} has no immutable manifest snapshot`);
    if (files.length !== admitted.size + 1 || files.some((file) => {
      if (file.path === "manifest.json") return false;
      const expected = admitted.get(file.path);
      return expected === undefined || expected.sha256 !== file.sha256 || expected.size !== file.size || expected.executable !== file.executable;
    })) throw new Error(`Enabled executable Package ${installation.packageId}@${installation.revision} has an incomplete immutable file snapshot`);
    candidates.push({ installationId: installation.installationId, packageId: installation.packageId, packageRevision: installation.revision, installationGeneration: installation.generation, packageContentDigest: revision.rootSha256, files, trust });
  }
  return candidates;
};

export const composeProductionHost = async (): Promise<ProductionHost> => {
  const runtimeIdentity = createRuntimeIdentity(controlSocketPath());
  const daemonStartedAt = new Date().toISOString();
  const daemonVersion = connectVersion();
  const daemonBuild = connectBuild();
  // This is the serving boundary. It must run before the owner lock, database
  // or socket can create anything in a data directory being judged.
  ensureOwnedDataDirectory();
  watchForCrashes();
  const lifetime = createHostLifetime();
  const clock = createBackgroundClock();
  boundServiceLogs();
  let agent: ModelEndpoint | undefined;
  let enclavis: EnclavisAuthorityAdapter | undefined;
  let opened = false;
  try {
    const lock = acquireOwnerLock(dataDirectory());
    lifetime.own("owner lock", () => lock.release());
    checkPendingReset();
    removeStaleControlSocket(controlSocketPath());
    const database = openOwnerDatabase();
    lifetime.own("owner database", () => database.close());
    opened = true;
    await compactOwnerDatabase(database);
    protectExistingLinks(database.database);
    const credentials = borrowHarnessSignIns(holdCredentials(watchCredentialStore(connectEnvironment.noMacDesktop() ? createFileCredentialStore(dataDirectory()) : createOsCredentialStore())));
    const reports = createReports({ database, credentials, clock });
    lifetime.own("reports", () => reports.close());
    const onePassword = createOnePasswordCredentialProvider(credentials);
    const oauth = createOAuthOperations({ database: database.database, credentials, exchange: createHttpOAuthExchange() });
    const oauthCallback = await startOAuthCallbackServer(oauth, oauth.pendingSubscriptionProfiles(), connectOAuthCallbackAddressFile());
    lifetime.own("OAuth callback", () => oauthCallback.close());
    const artifacts = createArtifactStore(database.database, join(dataDirectory(), "artifacts"));
    artifacts.reconcile();
    const executableIntegrations = new Map<string, ExecutableIntegrationRegistration>();
    const egress = createCredentialEgress();
    const credentialBridge = createExecutableIntegrationCredentialBridge({ database: database.database, credentials, onePassword, oauth, egress });
    const createdPackageHost: PackageExecutionHostV1 = createPackageExecutionHost({
      registrations: executableIntegrations,
      credentialBridge,
      source: { listEnabledExecutableIntegrations: () => listEnabledExecutableIntegrationCandidates(database.database), listDesiredExecutableIntegrations: () => listEnabledExecutableIntegrationCandidates(database.database, true) },
      onChildRetired: (binding, _reason) => markExecutableIntegrationsUnavailable(database.database, binding, new Date().toISOString()),
    });
    // Keep the owner lock and database until every owned child has actually
    // terminated. A failed Package-host close is retryable and must not
    // release the serving identity while an executable child remains.
    lifetime.own("Package host", () => createdPackageHost.close(), true);
    const protocolRegistry = createProtocolRegistry({ mcp: createMcpProtocolAdapter(undefined, createHttpToolCallChannel()), openapi: createOpenApiProtocolAdapter(), graphql: createGraphqlProtocolAdapter(), discovery: createGoogleDiscoveryProtocolAdapter(), custom: createCustomManifestProtocolAdapter(), website: createGovernedWebsiteProtocolAdapter(), executable: createExecutableIntegrationProtocolAdapter(executableIntegrations) });
    // Production is the shipped default; only an invalid override leaves hosted access unavailable.
    let hosted: { readonly deployment: string; readonly signInOrigin: string } | undefined;
    try {
      const deployment = normalizeEnclavisDeployment(process.env.ENCLAVIS_CONNECT_DEPLOYMENT?.trim() || DEFAULT_ENCLAVIS_DEPLOYMENT);
      hosted = { deployment, signInOrigin: enclavisSignInOrigin(deployment, process.env.ENCLAVIS_CONNECT_SIGN_IN_ORIGIN) };
    } catch {}
    lifetime.own("Claude Code sign in", stopClaudeSignIn);
    const runner = createRunnerBridge({ paused: () => connectPaused(database.database), changed: () => projectionChanged(database.database), environment: () => agent === undefined ? {} : runnerModelDoorEnvironment(dataDirectory(), agent.origin) });
    const localConnections = withComputerName(runner, withHarnessModels(withHarnessSignIns(createLocalConnections({
      database: database.database,
      credentials,
      executableIntegrations,
      oauth,
      // Generic desktop OAuth uses the loopback root. Microsoft registers
      // `http://localhost` for native clients and ignores the ephemeral port;
      // Google's Desktop client likewise permits the loopback listener it opens.
      // A provider-specific path here would make each user pre-register an
      // implementation detail that buys no security.
      oauthRedirectUri: oauthCallback.origin,
      ...(hosted === undefined ? {} : { oauthClientMetadataUrl: `${hosted.deployment}/v1/connect/oauth/client-metadata.json` }),
      prepareOAuthCallback: oauthCallback.prepareProfile,
      releaseOAuthCallback: oauthCallback.releaseProfile,
      protocolRegistry,
      artifacts,
      verifyDatabaseIdentity: () => database.verifyIdentity(),
      sourceRefresh: { clock, everyMs: 5 * 60 * 1000 },
    }), credentials)));
    const grants = createGrantRegister(undefined, undefined, () => trustAmount(database.database, "pass_lifetime") ?? TRUST.pass_lifetime.value, projectRunCleanup(database.database));
    const stopping = new AbortController();
    let authorityCatalogue: Catalogue | undefined;
    const localCatalogue: Catalogue = createLocalCatalogue({ database: database.database, closing: stopping.signal, credentials, protocolRegistry, artifacts, oauth, egress, projectRuns: grants.projectRuns, authorityCatalogue: () => authorityCatalogue ?? localCatalogue,
      connectTool: async (attachmentId, input, budgetMs, projectId) => await answerInsideExecute(inProject(authorityCatalogue ?? localCatalogue, projectId), artifacts, attachmentId, input, budgetMs, async (outcome, decision) => {
        // A program's resume may carry the model's own answer; it counts only where the owner let this Toolkit's model answer.
        if (decision !== undefined) await answerAsAgent(database.database, authorityCatalogue ?? localCatalogue, outcome, agentOfAttachment(database.database, attachmentId), decision, "model");
        // ponytail: held from this resume, not from the harness request that runs the program; a program slow before its
        // resume can still outlast the harness's call time. Pass the request's own hold down to the program if that shows up.
        return await waitForOwner(database.database, outcome, budgetMs, () => false, undefined, Date.now() + HARNESS_HOLD_MS);
      }) });
    // The owner lease is exclusive and no harness can submit work yet. Snapshot
    // recovery here, but leave its timers disarmed until the other owners are ready.
    const { programs: strandedPrograms, interrupted, resume: resumeCalls } = recoverInvocationsAfterRestart(database.database, new Date().toISOString());
    const localAuthority = createLocalAuthorityAdapter(localConnections, localCatalogue);
    if (hosted !== undefined) {
      const account = await startEnclavisAccountSession(credentials, database.installationIdentity, hosted.deployment, hosted.signInOrigin);
      const adapter = createEnclavisAuthorityAdapter(account, connectProductControlCompatibilityV1.releaseId, computerName, () => projectionChanged(database.database), { installationIdentity: database.installationIdentity, attachmentIds: () => liveAttachments(database.database).map((row) => row.attachmentId) });
      enclavis = adapter;
      lifetime.own("Enclavis account", () => adapter.close());
    }
    const remoteConnections: Connections = enclavis?.connections ?? { snapshot: async () => ({ schema: "ConnectionSnapshotV1", authorityId: "enclavis", status: "empty", models: [], toolSources: [], generation: 0 }), prepare: async () => ({ schema: "ConnectionPlanV1", planId: "enclavis-unavailable", status: "rejected", reason: "not_authorized" }), apply: async () => ({ schema: "ConnectionResultV1", status: "rejected", planId: "enclavis-unavailable", reason: "unsupported_in_c0" }) };
    const connections = createFederatedConnections(localAuthority.connections, remoteConnections);
    const catalogue = createFederatedCatalogue(localAuthority.catalogue, enclavis?.catalogue ?? createEmptyCatalogue());
    authorityCatalogue = catalogue;
    const modelDelivery = createModelDelivery({ database: database.database, artifacts, eligibility: localConnections.modelTargetEligibility });
    // The endpoint reports what arrived; the attachment transition reads that
    // report. Neither of them takes an agent's word for a canary.
    const witness = createCanaryWitness();
    const acquisitionRoot = join(dataDirectory(), "agents");
    const adapters = createAgentAdapters({ acquiredCodexBinDirectory: () => installedAcquisitionBinaryDirectory(database.database, acquisitionRoot, "codex"), acquiredKimiBinDirectory: () => installedAcquisitionBinaryDirectory(database.database, acquisitionRoot, "kimi-code"), acquiredOpenCodeBinDirectory: () => installedAcquisitionBinaryDirectory(database.database, acquisitionRoot, "opencode") });
    const toolkits: Toolkits = createLocalToolkits({ database: database.database });
    const productState = createProductState(database.database);
    const agentAccess = createLocalAgentAccess({
      database: database.database,
      catalogue,
      adapters,
      grants,
      witness,
      modelOrigin: () => agent?.origin ?? "",
      verifyDatabaseIdentity: () => database.verifyIdentity(),
      acquisitionRoot,
      credentials,
      toolkits,
    });
    enclavis?.onAcknowledged((attachmentId) => { void agentAccess.checkAllowedModel?.(attachmentId).catch(() => undefined); });
    const channels: ChannelDelivery = createLocalChannelDelivery({
      database: database.database,
      agents: agentAccess,
      credentialFor: async ({ connectionId, generation }) => {
        const connection = listToolConnections(database.database).find((row) => row.connectionId === connectionId && row.generation === generation && row.lifecycleState === "connected" && row.enabled);
        return connection === undefined ? undefined : readConnectionSecret(credentials, connection);
      },
    });
    lifetime.own("channels", () => channels.close());
    const packages: Packages = createLocalPackages({ database: database.database, agentAccess, artifacts, executionHost: createdPackageHost });
    // Workbench observes the user's running Herdr session and remains fail-closed
    // when its pinned version or protocol is not available.
    const herdr = createHerdrHost({ panes: new Map(adapters.map((adapter) => [adapter.agentId, adapter.pane])), attachmentLeaf: agentAccess.attachmentLeaf?.bind(agentAccess) });
    const workspaces = createWorkspaces({ database: database.database, herdr });
    /* Herdr's OpenCode pane files are part of an OpenCode change, as its plan says: whichever door the owner
       confirms it through, the files go in before the result comes back. Only a Repair of OpenCode writes
       them again over what is there. A change to another harness leaves them alone. Packages keep the plain seam. */
    const ownerAgentAccess: AgentAccess = {
      ...agentAccess,
      apply: (async (planId: string, confirmation: OwnerConfirmationV1) => {
        const command = agentAccess.planCommand?.(planId);
        const result = await agentAccess.apply(planId, confirmation);
        const failed = result.status === "rolled_back" || result.status === "rejected" && ["verification_failed", "apply_failed", "source_refused"].includes(result.reason);
        if (failed && command !== undefined && command.kind !== "detach") noteFault("harness", `harness:${command.agentId}`, Object.assign(new Error("detail" in result && result.detail !== undefined ? result.detail : `The ${command.kind} ended ${result.status} (${result.reason}).`), { name: `Harness_${command.kind}_${result.reason}` }), { reproduce: [`Run ${command.kind} for ${command.agentId} from the Connect window.`] });
        if (command?.agentId === "opencode" && (result.status === "applied" || result.status === "updated")) await herdr.settleOpenCode(command.kind === "repair").catch(() => undefined);
        if (result.status === "detached") enclavis?.stopDetached();
        return result;
      }) as AgentAccess["apply"],
    };
    const usageContext = async () => ({ agents: await agentAccess.snapshot({}), connections: [await localConnections.snapshot({ authorityId: "local" }), await remoteConnections.snapshot({ authorityId: "enclavis" })] });
    const usageSnapshot = async () => { const context = await usageContext(); return projectInvocationUsage(database.database, context); };
    const usageQuery = async (query: import("../../contracts/usage-types.js").UsageQueryV1) => queryUsage(database.database, await usageContext(), query);
    const planLimits = createPlanUsageReader({ database: database.database, credentials, oauth });
    const toolCalls = async (query: import("../../contracts/tool-call-types.js").ToolCallLogQueryV1) => { const context = await usageContext(); return projectToolCallLog(database.database, context.agents, context.connections, query); };
    const productControlQuery = createProductControlQuery({ connections, catalogue, agents: agentAccess, packages, herdr, toolkits, channels, productState, enclavisAccount: () => enclavis?.accountSnapshot() ?? ({ schema: "EnclavisAccountSnapshotV1", state: "unavailable", sessionGeneration: 0, accessTokenRefreshes: 0, reason: "deployment_invalid" }), usage: usageSnapshot });
    const projection = createProductProjection(productControlQuery, {
      startedAt: daemonStartedAt,
      processId: process.pid,
      version: daemonVersion,
      runtimeIdentity: runtimeIdentity.status,
      database: { path: database.path, schemaVersion: database.schemaVersion },
      credentialStore: inspectCredentialStore,
    });
    const registrationsChanged = async (): Promise<void> => {
      if (enclavis === undefined) return;
      const registrations: RemoteAuthorityRegistrationV1[] = liveAttachments(database.database).filter((row) => row.agentId !== enclavisChatAgentId && attachmentUsable(database.database, row)).flatMap((row) => { const toolkit = currentToolkit(database.database, row.toolkitId); return toolkit === undefined ? [] : [{ schema: "RemoteAuthorityRegistrationV1", attachmentId: row.attachmentId, attachmentGeneration: row.generation, installationIdentity: database.installationIdentity, toolkitId: row.toolkitId, toolkitGeneration: toolkit.generation }]; });
      await enclavis.replaceRegistrations(registrations);
    };
    const startedAgent = await startModelEndpoint({
      database: database.database,
      credentials,
      oauth,
      grants,
      catalogue,
      enclavis,
      modelDelivery,
      artifacts,
      witness,
      isAgentCurrent: (agentId) => agentAccess.isAttached(agentId),
      observeExternalMcpHandshake: async (attachmentId, generation, stage) => {
        const settled = await agentAccess.observeExternalMcpHandshake(attachmentId, generation, stage);
        if (settled) await registrationsChanged();
        return settled;
      },
      addressFile: connectAgentAddressFile(),
    });
    agent = startedAgent;
    lifetime.own("harness endpoint", () => startedAgent.close());
    // A paired device dials out through the relay to this Mac; nothing here listens for it.
    // The link carries a member's team action to the team, and the team invites through the link.
    let team: Team | undefined;
    let sso: TeamSso | undefined;
    // A paired phone reaches only the phone door: its own OpenCode paths, and a short list of control actions as from a browser tab.
    let browser: BrowserServer | undefined;
    const phone = createPhoneDoor({ database: database.database, serve: createOpenCodeServe(dataDirectory()), dataDirectory: dataDirectory(), presence: createPhonePresence(database.database, dataDirectory()), control: async (deviceId, raw) => await browser?.phoneAction(raw, deviceId) ?? { status: 503, body: JSON.stringify({ error: "connect_starting" }) } });
    lifetime.own("phone door", () => phone.close());
    const members = createMemberKeys({ database: database.database, credentials, dataDirectory: dataDirectory(), end: (deviceId, code) => macLink.end(deviceId, code), linked: (deviceId) => macLink.linked(deviceId), log: (line) => console.error(JSON.stringify(line)) });
    lifetime.own("member keys", () => members.close());
    const macLink = createMacLink({ database: database.database, credentials, grants, phone, origin: () => startedAgent.origin, team: (deviceId, body) => team!.answer(deviceId, body), signIn: (linkKey, body) => sso!.signIn(linkKey, body), webSockets: connectEnvironment.scratchWebSockets(), runner, members, handover: createHandover(database.database, credentials, toolkits) });
    lifetime.own("reach", () => macLink.close());
    team = createTeam({ database: database.database, link: macLink, connections, grants, resume: (request) => catalogue.resume(request), dataDirectory: dataDirectory() });
    sso = createTeamSso({ database: database.database, credentials, link: macLink });
    const reach = { link: macLink, team, sso, runner, members, sets: createSharedSets({ database: database.database, root: () => macLink.root(), connections, packages, toolkits, dataDirectory: dataDirectory() }), guest: createGuestHandover({ database: database.database, credentials, connections, toolkits, agentAccess, dataDirectory: dataDirectory() }) };
    // The runner's model door is kept before its service is installed, so that install gets the door.
    let doorMoved = false;
    try { doorMoved = keepRunnerModelDoor(database.database, dataDirectory(), startedAgent.origin); } catch (error) { console.error(JSON.stringify({ event: "runner_model_door_failed", message: error instanceof Error ? error.message : String(error) })); }
    // A Connect update can move the runner pin: Connect's own older runner moves to it with no press.
    // A Mac already linked to Enclavis sets up a missing runner at start, as it does when the link is made.
    // A door that moved reinstalls Connect's own ready runner, so its service has the new origin.
    void runnerBehind().then(async (behind) => { if (behind || doorMoved && await runner.state() === "ready") await runner.installOnce(doorMoved); else if (enclavisWebLinks(database.database).length > 0) await setUpMissingRunner(runner); }).catch((error: unknown) => console.error(JSON.stringify({ event: "runner_setup", outcome: "move_failed", message: error instanceof Error ? error.message : String(error) })));
    // Only saves the first call a keychain read, so a stop never waits for it: the exit ends a read in flight.
    void warmModelCredentials(database.database, credentials).catch((error: unknown) => console.error(JSON.stringify({ event: "credential_warm_up_failed", message: error instanceof Error ? error.message : String(error) })));
    // An agent holds this address in its own configuration file. If another
    // program took it while Connect was stopped, the owner is told plainly
    // rather than left with agents that quietly cannot reach Connect.
    if (startedAgent.moved) console.error("Connect is serving harnesses at a new address because the one it used before was taken. Repair each harness.");
    // What the last run of this daemon did not finish is undone before any agent
    // change runs: recovery takes the first place in that queue now and waits
    // there for attached harnesses' version checks, so serving does not wait for
    // them. No owner has to ask for it to happen.
    const agentsRecovered = agentAccess.recover(stopping.signal).catch((error: unknown) => console.error(JSON.stringify({ event: "agent_recovery_failed", message: error instanceof Error ? error.message : String(error) })));
    await channels.recover();
    resumeCalls();
    if (strandedPrograms > 0) console.error(`Connect stopped ${strandedPrograms === 1 ? "one program" : `${strandedPrograms} programs`} left waiting by an older version. Run ${strandedPrograms === 1 ? "it" : "them"} again if still needed.`);
    if (interrupted > 0) console.error(`Connect stopped while ${interrupted === 1 ? "one call was" : `${interrupted} calls were`} running. Check whether ${interrupted === 1 ? "it" : "they"} finished before running ${interrupted === 1 ? "it" : "them"} again.`);
    // Schedules start after the restart settled, so a run never meets a call the restart is still closing.
    relabelBuiltTools(database.database, new Date().toISOString());
    lifetime.own("background jobs", clock.stop);
    clock.every({ name: "service_logs_failed", everyMs: 60 * 60_000, run: boundServiceLogs });
    // A revoked, ended or nearly ended runner delegation is made again within a minute.
    clock.every({ name: "runner_model_door_failed", everyMs: 60_000, run: () => void keepRunnerModelDoor(database.database, dataDirectory(), startedAgent.origin) });
    // Each harness's tools as files, kept to what it may call now.
    clock.every({ name: "tools_folder_failed", everyMs: 3_000, now: true, run: createToolsFolderSync(database.database, localCatalogue) });
    // A schedule's script wakes its harness through the same starts a room and a Channel use, in the script's folder.
    // The room wake form sets the work level itself: read only, or file changes when the person allowed them.
    // Read only also keeps the tool servers to Connect's own.
    // The certified headless form runs only when changes are allowed. Most harnesses there follow their own permission
    // settings. Connect hosts Droid, so each of its asks follows the owner's trust setting or waits for the person.
    startScheduleRunner(clock, database.database, localCatalogue, async (agentId, prompt, key, place) => {
      const cwd = place.folder ?? homedir();
      const signal = AbortSignal.any([stopping.signal, place.signal]);
      const canStart = (): boolean => !signal.aborted && place.canStart();
      if (!canStart()) return "withdrawn";
      if (process.platform === "win32") return { refused: "Connect cannot stop a scheduled harness safely on Windows, so it did not start it." };
      let dispatched = false;
      let started = false;
      const turn = {
        signal, canStart,
        onDispatch: () => { dispatched = true; },
        onStart: (group: number, pid: number) => {
          started = true;
          console.error(JSON.stringify({ event: "schedule_wake_started", runId: place.runId, group, pid }));
        },
      };
      const found = roomWakeCertified(agentId) ? agentAccess.roomWakeInstallation?.(agentId) : undefined;
      if (found !== undefined) {
        const levels = place.writes ? (await roomWakeWorks(agentId, found.binaryPath)).own : [];
        const work = (["edit", "run"] as const).find((level) => levels.includes(level));
        const ran = await runRoomWake({ agentId, executablePath: found.binaryPath, prompt, cwd, work: work ?? "read", own: true, connect: await agentAccess.roomWakeConnect?.(agentId), onlyConnect: work === undefined, timeoutMs: 120_000, onOutput: () => undefined, signal, turn });
        if (started && ran.status === "completed") return "completed";
        if (dispatched) return "interrupted";
        if (!canStart() || ran.status === "stopped") return "withdrawn";
        if (ran.status === "signed_out") return { refused: "It is signed out." };
        return { refused: "Connect could not start it." };
      }
      if (!place.writes) return { refused: "It follows its own permission settings, so Connect cannot keep it to reading and did not start it." };
      const attachment = findLiveAttachment(database.database, agentId);
      const channel = attachment === undefined ? undefined : await agentAccess.channelWake?.({ agentId, attachmentGeneration: attachment.generation, toolkitId: attachment.toolkitId, message: prompt, idempotencyKey: key, cwd, turn });
      if (channel?.status === "completed") return started ? "completed" : "interrupted";
      if (dispatched) return "interrupted";
      if (!canStart() || channel?.reason === "wake_withdrawn") return "withdrawn";
      return { refused: channel === undefined || channel.reason === "agent_channel_wake_not_certified" ? "Connect cannot start it on its own yet." : "Connect could not start it as attached. Repair it in Enclavis Connect." };
    }, stopping.signal);
    if (hosted !== undefined) startCatalogueFeed(clock, hosted.deployment);
    console.error(JSON.stringify({ event: "go_plan_billing_backfill", billed: billEarlierGoAttemptsAsPlan(database.database) }));
    startModelPriceFeed(clock, database.database);
    startHarnessUpdates(clock, { database: database.database, adapters, agentAccess, acquisitionRoot, ready: agentsRecovered });
    startMemoryRunner(clock, database.database, () => startedAgent.origin, grants);
    startSourceFetch(clock, database.database, credentials);
    startRepairDoctor(database.database, adapters, grants, () => startedAgent.origin);
    startEventSender(clock, database.database, credentials);
    await startTelemetryExport(clock, database.database, credentials);
    // Each harness's own setting is followed from the first start on, so a home made before the Trust page gets it too.
    startFollowingHarnessSettings(clock, database.database);
    startWatchingHarnessHooks(clock, database.database);
    // A Package change stopped before any copy was written goes back now. Written copies are looked at after agent recovery has its harnesses' answers.
    const packagesReconciled = packages.reconcile?.(agentsRecovered) ?? agentsRecovered;
    await createdPackageHost.rehydrate();
    const logins = createLogins(connections, credentials, database.database);
    lifetime.own("logins", () => logins.close());
    const imports = { ...createAgentImports({ adapters, connections, packages, detect: agentAccess.detectForImport }), browser: createBrowserSetup(connections, {
      live: () => listToolConnections(database.database),
      byPlan: (planId) => findToolConnectionByPlan(database.database, planId),
      predates: (id, created) => toolPredatesSetup(database.database, id, created),
      held: (id) => heldLabel(database.database, ["connection", "provider"], id) !== undefined,
      pending: () => [...listStagedToolConnections(database.database), ...listUnpurgedToolConnections(database.database)],
    }), logins };
    lifetime.own("browser pairing", () => imports.browser.close());
    const updater = createAppUpdater({ database: database.database, verifyIdentity: database.verifyIdentity, dataDirectory: dataDirectory() });
    const startedBrowser = await startBrowserServer(projection, database, connections, ownerAgentAccess, startedAgent, catalogue, artifacts, packages, toolkits, herdr, productState, runtimeIdentity, enclavis, registrationsChanged, usageQuery, imports, updater, toolCalls, workspaces, credentials, localCatalogue, planLimits, reach);
    browser = startedBrowser;
    lifetime.own("browser server", () => startedBrowser.close());
    enclavis?.startRoomWake({ clock, ask: askForRoom, installationIdentity: database.installationIdentity, root: join(dataDirectory(), "room-wake"),
      run: async (input) => runHostedRoomWake({ ...input, connect: await agentAccess.roomWakeConnect?.(input.agentId) }, grants),
      works: roomWakeWorks, stopOrphan: stopRoomWakeOrphan, deviceName: computerName, paused: () => connectPaused(database.database), removed: (projectId) => heldLabel(database.database, ["folder"], projectId), agents: async () => (await agentAccess.snapshot({})).agents.filter((summary) => summary.installed && roomWakeCertified(summary.agentId)).flatMap((summary) => { const found = agentAccess.roomWakeInstallation?.(summary.agentId); return found === undefined ? [] : [{ agentKey: summary.agentId, displayName: summary.displayName, version: found.binaryVersion, executablePath: found.binaryPath }]; }) });
    enclavis?.startCatalogueServe({ clock, database: database.database, catalogue: localCatalogue, artifacts });
    enclavis?.startWebhooks({ clock, database: database.database, credentials });
    const startedControl = await startControlServer({ localOwner: localCatalogue, projection, database, browser: startedBrowser, connections, agents: ownerAgentAccess, attachmentCredential: agentAccess.readAttachmentCredential.bind(agentAccess), agent: startedAgent, grants, catalogue, packages, toolkits, channels, herdr, workspaces, reach, productState, credentials, agentIds: adapters.map((adapter) => adapter.agentId), enclavis, registrationsChanged, usage: usageQuery, planLimits, toolCalls, health: () => ({ schema: "ConnectHealthV1", status: "running", startedAt: daemonStartedAt, version: daemonVersion, ...daemonBuild, processId: process.pid, environment: environmentInUse({ harnessPort: Number(new URL(startedAgent.origin).port), apiPort: controlApiStatus().port, telemetryFromEnvironment: telemetryStatus().source === "environment" }) }), imports, updater });
    lifetime.own("control server", () => startedControl.close());
    lifetime.own("grants", () => grants.revokeAll());
    // After a stop no further step starts.
    const unlessStopped = <T>(step: () => Promise<T>) => (): Promise<T> | undefined => stopping.signal.aborted ? undefined : step();
    void packagesReconciled
      .catch((error: unknown) => console.error(JSON.stringify({ event: "package_reconcile_failed", message: error instanceof Error ? error.message : String(error) })))
      // A change the look settled can turn on a Package's tool.
      .then(unlessStopped(() => createdPackageHost.rehydrate()))
      .catch(() => undefined)
      // An attach approved before the stop still owes its harness the Skills it named.
      .then(unlessStopped(() => recoverAttachSkills(ownerAgentAccess, packages, database.database)))
      .catch((error: unknown) => console.error(JSON.stringify({ event: "attach_skill_recovery_failed", message: error instanceof Error ? error.message : String(error) })))
      .then(unlessStopped(registrationsChanged))
      .catch(() => undefined);
    // A stop waits only for agent recovery's change to files and rows already begun. The rest is left as a crash
    // would leave it, which the next start finishes: Package copies by their recorded intents, Skills owed by their
    // follow up records, registrations by sending them again. The Package host's own stop joins its rehydrate.
    lifetime.own("start recovery", () => { stopping.abort(); return agentsRecovered; });
    // Owned last so it stops first: no slower part uses up the time the runner revoke has.
    lifetime.own("runner session", () => runner.close());
    lifetime.started();
    /* An OpenCode attached before this start, from an older version or with its pane files taken away, gets them now. */
    void herdr.settleOpenCode().catch(() => undefined);

    return {
      connections,
      catalogue,
      agentAccess,
      packages,
      toolkits,
      channels,
      herdr,
      projection,
      database,
      control: startedControl,
      browser: startedBrowser,
      agent: startedAgent,
      grants,
      productState,
      oauthCallback,
      ...(enclavis === undefined ? {} : { enclavis }),
      lock,
      reports,
      close: () => lifetime.stop(),
    };
  } catch (error) {
    const startupError = error instanceof Error ? error : new Error("Connect startup failed");
    if (opened) noteFault("startup", "daemon", startupError, { reproduce: ["Start Connect."] });
    try { await lifetime.stop(); }
    catch (shutdownError) {
      throw new ProductionStartupCleanupError(startupError, shutdownError instanceof Error ? shutdownError : new Error("Package host shutdown failed"), () => lifetime.stop());
    }
    throw error;
  }
};
