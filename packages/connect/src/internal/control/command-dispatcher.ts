import type { AgentAccess } from "../../agent-access/index.js";
import { readDebugLog, setDebugLog } from "../agents/model-debug-log.js";
import { addToShell, commandLine, linkCommand, unlinkCommand } from "../cli/command-link.js";
import type { Catalogue } from "../../catalogue/index.js";
import { digest, freshHarnessRefusals } from "../../catalogue/local-owner-parts.js";
import { createApprovalResume } from "../../contracts/validation.js";
import { AGENT_PLANS, MODEL_PROVIDERS } from "../../contracts/model-providers.js";
import { OAUTH_SUBSCRIPTIONS } from "../../contracts/oauth-subscriptions.js";
import type { Connections } from "../../connections/index.js";
import type { Packages } from "../../packages/index.js";
import type { Toolkits } from "../../toolkits/index.js";
import type { ChannelDelivery } from "../../channels/index.js";
import { handleChannelApply, handleChannelPrepare } from "./channel-commands.js";
import { handleAgentApply, handleAgentPrepare, handleSignInDecision } from "./agent-commands.js";
import { handleConnectionApply, handleConnectionPrepare, type CommandResponse } from "./connection-commands.js";
import { handleMcpAppOpen, handleMcpAppRead, type McpAppBridge } from "./mcp-app-commands.js";
import { handlePackageApply, handlePackagePrepare, handlePackageSourceSearch } from "./package-commands.js";
import { handlePackageRecipePrepare } from "./package-recipe-commands.js";
import { handleToolkitApply, handleToolkitPrepare } from "./toolkit-commands.js";
import type { HerdrHost } from "../host/herdr-host.js";
import { handleWorkbenchFolder, handleWorkbenchOpen, handleWorkbenchUpdateApply, handleWorkbenchUpdatePrepare } from "./workbench-commands.js";
import type { Workspaces } from "../host/herdr-workspaces.js";
import { handleWorkspaces } from "./workspace-commands.js";
import { handleReach, type Reach } from "./reach-commands.js";
import { connectActivity } from "./activity.js";
import { handleGovernance } from "./governance-commands.js";
import { handleLogins } from "./logins-commands.js";
import { deviceAsk, handleBrowserAccess } from "./browser-access.js";
import { createSetupAsk } from "./setup-ask.js";
import { createDelegationAsk } from "./delegation-ask.js";
import { createRemoteChangeAsk } from "./remote-change-ask.js";
import { handleReports } from "./report-commands.js";
import { handleHarnessUpdates } from "../agents/harness-updates.js";
import { rememberHarnessAsk } from "../agents/harness-tool-gate.js";
import { readRepairProgress } from "../../agent-access/repair-progress.js";
import type { AgentImports } from "../agents/agent-imports.js";
import { parseWireObject } from "../agents/wire-value.js";
import type { ProductState } from "./product-state.js";
import type { DatabaseSync } from "node:sqlite";
import { awaitProjectionChange, projectionChanged, type ProductChangeAfterV1 } from "../persistence/projection-changes.js";
import { switchModels, type ModelSwitchV1 } from "../persistence/model-switch-store.js";
import { listModelConnections } from "../persistence/model-connection-store.js";
import type { ControlStatusV1 } from "../../contracts/types.js";
import type { ProviderLimitV1, UsageQueryV1, UsageReportV1 } from "../../contracts/usage-types.js";
import { parseUsageQuery } from "./usage-query-input.js";
import type { ToolCallLogQueryV1, ToolCallLogV1 } from "../../contracts/tool-call-types.js";
import { dispatchProductControl } from "./product-control.js";
import { changeControlApi, controlApiStatus, type ControlApiChangeV1 } from "./control-api-port.js";
import { changeLanDashboard, lanDashboardStatus, type LanDashboardChangeV1 } from "./lan-dashboard.js";
import { sendTelemetryTest, setTelemetrySetting, telemetryStatus, type TelemetrySettingV1 } from "../upstream/otlp-export.js";
import { alwaysAllowAdds, noteAnsweredVia, rememberApproval, setAlwaysAllowed } from "../persistence/approval-rule-store.js";
import { trustAmount, trustOn } from "../trust/trust-settings.js";
import { expireApprovals, listPendingInvocationApprovals } from "../persistence/invocation-store.js";
import { needsApprovalCard, withApprovalCards } from "./approval-cards.js";
import { connectPaused } from "../persistence/connect-hold-store.js";
import { readNotices } from "./notice-commands.js";
import { readHostedApprovals } from "./control-status.js";
import { setToolScope, toolScopeWidens } from "../persistence/tool-scope-store.js";
import { renameToolConnection } from "../persistence/tool-connection-store.js";
import { outboundProxyStatus, setOutboundProxySetting, type OutboundProxySettingV1 } from "../upstream/outbound-proxy.js";
import { rememberedPort, rememberPort } from "../agents/loopback-address.js";
import { connectAgentAddressFile } from "../lifecycle/data-directory.js";
import { controlSocketPath } from "./control-client.js";
import type { SurfaceCallerV1, SurfaceSessionAuthority } from "./surface-session-authority.js";
import { withoutWaitingOnEnclavis, type EnclavisAuthorityAdapter } from "../adapters/enclavis/enclavis-authority-adapter.js";
import { hostedImpact } from "../projection/product-projection.js";
import { EnclavisSigningOutError } from "../adapters/enclavis/account-session.js";
import { parseRoomWakeChange } from "../adapters/enclavis/room-wake-project.js";
import type { AppUpdater } from "../update/app-updater.js";
import { startInTerminal } from "../agents/terminal-start.js";
import { claudeSignIn } from "../agents/claude-sign-in.js";
import { createAttachSkills } from "./attach-skills.js";
import { createHeldRemovals, type HeldRemovalRequestV1 } from "./held-removals.js";
import { handleBuiltTools, type WebhookPlace } from "./built-tool-commands.js";
import { handleTrust } from "./trust-commands.js";
import { handleMemory } from "./memory-commands.js";
import { handleSkills } from "./skill-commands.js";
import { handleProjects } from "./project-commands.js";
import { handleHosted } from "./hosted-commands.js";

/** The proxy setting, and the port harnesses reach Connect at from the next start. */
const networkStatus = (database: DatabaseSync | undefined) => {
  const record = rememberedPort(connectAgentAddressFile());
  const connections = database === undefined ? [] : listModelConnections(database).flatMap((row) => row.outboundProxy === undefined ? [] : [{ connectionId: row.connectionId, label: row.label, proxy: row.outboundProxy }]);
  return { ...outboundProxyStatus(), ...(connections.length === 0 ? {} : { connections }), ...(record.kind === "port" ? { harnessPort: record.port } : {}), controlSocket: controlSocketPath() };
};

type CommandSource = "desktop-window" | "desktop-browser";
// Evidence only. Never a caller capability or an input to an approval decision.
export type DesktopDelivery = { attempts: number; binding?: string; refusal?: "phone_off" | "unavailable" };
/** Whose newer plan replaces an older one: each browser page, and the Connect window. A caller with no surface replaces none. */
const supersedeSession = (caller: SurfaceCallerV1 | undefined): string | undefined =>
  caller?.kind === "browser-local-user" ? `browser:${caller.surfaceSessionId}` : caller?.surface === "desktop-window" ? "desktop-window" : undefined;
type DispatcherParts = {
  readonly connections: Connections;
  readonly agents: AgentAccess;
  readonly apps: McpAppBridge;
  readonly catalogue?: Catalogue;
  readonly packages?: Packages;
  readonly toolkits?: Toolkits;
  readonly channels?: ChannelDelivery;
  readonly herdr?: HerdrHost;
  readonly workspaces?: Workspaces;
  readonly reach?: Reach;
  readonly productState?: ProductState;
  readonly status?: () => Promise<ControlStatusV1>;
  readonly usage?: (query: UsageQueryV1) => Promise<UsageReportV1>;
  /** Reads plan use from providers that offer a read, at most once in a while each, and answers every connection's latest limits. */
  readonly planLimits?: () => Promise<readonly ProviderLimitV1[]>;
  readonly toolCalls?: (query: ToolCallLogQueryV1) => Promise<ToolCallLogV1>;
  readonly lifecycle?: (raw: string) => Promise<CommandResponse>;
  readonly presentation?: SurfaceSessionAuthority;
  readonly enclavis?: EnclavisAuthorityAdapter;
  readonly registrationsChanged?: () => Promise<void>;
  readonly imports?: AgentImports;
  readonly updater?: AppUpdater;
  /** The owner database, for the owner's switch on each model. */
  readonly database?: DatabaseSync;
  readonly webhooks?: WebhookPlace;
  /** This Mac's own catalogue, which a trial run calls at its own revision, as a schedule does. */
  readonly localOwner?: Pick<Catalogue, "invoke" | "propose">;
};

const unavailable = (error: string): CommandResponse => ({ status: 503, body: JSON.stringify({ error }) });
const snapshotValidation = (owner: string, status: "ready" | "empty" | "degraded", count?: number) => {
  const prerequisite = { owner, status };
  if (count === undefined) return { diagnostics: status === "degraded" ? [{ code: "owner_degraded", message: `${owner} is degraded` }] : [], prerequisites: [prerequisite] };
  return { diagnostics: status === "degraded" ? [{ code: "owner_degraded", message: `${owner} is degraded` }] : [], prerequisites: [{ ...prerequisite, count }] };
};
const requestedConnectionId = (action: { readonly kind: string; readonly connectionId?: string }): string | undefined => {
  switch (action.kind) {
    case "select_model":
    case "edit_connection":
    case "reauthorize":
    case "enable":
    case "disable":
    case "disconnect":
      return action.connectionId;
    default:
      return undefined;
  }
};

/**
 * The command vocabulary after a caller has authenticated and supplied a
 * bounded JSON body. Browser and Unix transports deliberately share this
 * dispatcher so their capability surface cannot drift.
 */
export const createPostAuthenticationCommandDispatcher = ({ connections, agents, apps, catalogue, packages, toolkits, channels, herdr, workspaces, reach, productState, status, usage, planLimits, toolCalls, lifecycle, presentation, enclavis, registrationsChanged, imports, updater, database, webhooks, localOwner }: DispatcherParts) => {
  const attachSkills = packages === undefined || database === undefined ? undefined : createAttachSkills(agents, packages, database);
  /* A program's set up ask is read as the window reads it, and on the person's Approve committed as the window commits it. */
  const setupAsk = database === undefined ? undefined : createSetupAsk(database, (window) => async (actionId, operation, input) => {
    const answer = await executeEnvelope(JSON.stringify({ schema: "connect.control.v1", actionId, operation, input }), "desktop-window", window ? { kind: "local-control", window: true } : { kind: "local-control" });
    if (answer.status !== 200) throw new Error(`connectd returned HTTP ${answer.status}: ${answer.body.slice(0, 200)}`);
    return JSON.parse(answer.body) as unknown;
  }, attachSkills?.skillsFor ?? (async () => []));
  const delegationAsk = database === undefined ? undefined : createDelegationAsk(database);
  /* A paired device's settings change is named and, on the person's yes, run as the window. */
  const remoteAsk = database === undefined ? undefined : createRemoteChangeAsk(database, (actionId, operation, input) => executeEnvelope(JSON.stringify({ schema: "connect.control.v1", actionId, operation, input }), "desktop-window", { kind: "local-control", window: true }));
  const held = database === undefined ? undefined : createHeldRemovals(database, (envelope) => executeEnvelope(JSON.stringify({ schema: "connect.control.v1", ...envelope }), "desktop-window"));
  /* Every account answer says what Enclavis adds to this Mac, as the status does, so no reader sees those counts drop. Read first, as the status reads it, and without waiting on Enclavis. */
  const accountAnswer = async (adapter: EnclavisAuthorityAdapter, reviewBranch?: string, review?: string): Promise<CommandResponse> => {
    const account = adapter.accountSnapshot();
    const roomWake = reviewBranch && account.roomWake ? { ...account.roomWake, publication: adapter.publication(reviewBranch, review) } : account.roomWake;
    const impact = hostedImpact(await withoutWaitingOnEnclavis(() => connections.snapshot({ authorityId: "enclavis" })));
    return { status: 200, body: JSON.stringify({ ...account, roomWake, hostedImpact: impact }) };
  };
  const execute = async (path: string, raw: string, source: CommandSource, internal: boolean, session: string | undefined, delivery?: DesktopDelivery): Promise<CommandResponse | undefined> => {
    if (!internal && ["/connections/prepare", "/connections/apply", "/connections/recheck", "/packages/inspect-copies", "/package-recipes/prepare", "/agents/prepare", "/agents/apply", "/agents/sign-in", "/agents/claude-sign-in", "/providers/read", "/toolkits/prepare", "/toolkits/apply", "/packages/prepare", "/packages/apply", "/channels/prepare", "/channels/apply", "/agent-imports/preview", "/agent-imports/apply", "/browser/status", "/browser/setup", "/browser/store", "/browser/remove", "/network/apply", "/api/apply", "/lan/query", "/lan/apply", "/telemetry/apply", "/telemetry/test", "/command-line/apply", "/models/switch", "/update/prepare", "/update/apply", "/pause", "/removals/hold", "/removals/undo", "/calls/undo", "/connections/tool-scope", "/connections/debug-log", "/connections/rename", "/approvals/remember", "/approvals/via"].includes(path)) return undefined;
    if (internal && path === "/approvals/options") {
      if (database === undefined || catalogue === undefined) return unavailable("approvals_unavailable");
      const asked = JSON.parse(raw) as { invocationId: string; continuationId: string; authorityId?: "local" | "enclavis"; decision: "approve" | "deny"; remember?: true | "session"; via?: "notification" };
      const hosted = asked.authorityId === "enclavis";
      const remote = hosted ? await readHostedApprovals(catalogue) : [];
      const at = new Date().toISOString();
      if (!hosted && expireApprovals(database, at)) projectionChanged(database);
      // A late answer must never install a rule for a different or expired continuation.
      const matching = (hosted ? remote : listPendingInvocationApprovals(database, true)).filter(item => item.invocationId === asked.invocationId && item.continuationId === asked.continuationId);
      const card = (hosted ? matching : withApprovalCards(database, matching))[0]?.card;
      if (!card || matching.length !== 1) return { status: 409, body: JSON.stringify({ error: "approval_changed" }) };
      if (asked.via && asked.decision === "approve" && (!trustOn(database, "notify_approvals") || !trustOn(database, "approve_from_notification") || (!hosted && needsApprovalCard(database, asked.invocationId)))) return { status: 403, body: JSON.stringify({ error: "connect_window_required" }) };
      if (asked.remember) {
        // A harness-wide rule needs the full wording on its card, never a generic notification button.
        if (hosted || !card.remember || (card.rememberLabel && (asked.via || asked.remember === "session"))) return { status: 403, body: JSON.stringify({ error: "connect_window_required" }) };
      }
      // No await between the local card check and the catalogue's synchronous decision.
      let answered = false;
      const result = await catalogue.resume({ schema: "ResumeRequestV1", authorityId: hosted ? "enclavis" : "local", invocationId: asked.invocationId, continuationId: asked.continuationId, completion: createApprovalResume(asked) }, hosted ? undefined : () => {
        const publish = asked.remember && !rememberHarnessAsk(database, asked.invocationId, at) ? rememberApproval(database, asked.invocationId, at, asked.remember === "session") : undefined;
        if (asked.via && !noteAnsweredVia(database, asked.invocationId, at)) throw new Error("approval_changed");
        return () => { publish?.(); answered = true; };
      });
      // A remote transport can return a failed invocation over HTTP 200. It has
      // no local commit hook, so accept only an unambiguous terminal reply.
      if (hosted) answered = result.invocationId === asked.invocationId && (asked.decision === "approve"
        ? result.status === "completed"
        : result.status === "failed" && result.reason === "permission_denied" && result.message === "the owner denied this invocation");
      if (delivery?.attempts === 1 && !hosted && !answered && asked.decision === "approve" && asked.remember === true && asked.via === undefined &&
          result.invocationId === asked.invocationId && result.status === "failed" && result.reason === "permission_denied" && freshHarnessRefusals.has(result)) {
        const refusal = result.message === "The phone remote went off." ? "phone_off" : result.message === "This harness is no longer available for this approval." ? "unavailable" : undefined;
        if (refusal) try {
          // Same private card binding as notices. Never copy the prompt, IDs or failure text.
          delivery.binding = digest(`local:${asked.invocationId}:${asked.continuationId}:${matching[0].decisionDigest}`);
          delivery.refusal = refusal;
        } catch { /* Missing evidence must not change the answer. */ }
      }
      if (!answered) return { status: 409, body: JSON.stringify({ error: hosted ? "approval_unconfirmed" : "approval_changed" }) };
      return { status: 200, body: JSON.stringify(result) };
    }
    if (path === "/activity") return database === undefined ? unavailable("activity_unavailable") : { status: 200, body: JSON.stringify(connectActivity(database, { runner: reach?.runner?.activity(), agents: enclavis?.accountSnapshot().roomWake?.agents })) };
    if (path === "/paused") return database === undefined ? unavailable("pause_unavailable") : { status: 200, body: JSON.stringify({ schema: "ConnectPauseV1", paused: connectPaused(database) }) };
    if (path === "/pause") { const paused = (JSON.parse(raw) as { paused: boolean }).paused; if (paused) reach?.runner?.end(); return held === undefined ? unavailable("pause_unavailable") : held.pause(paused); }
    if (path === "/removals/hold") return held === undefined ? unavailable("removals_unavailable") : held.hold(JSON.parse(raw) as HeldRemovalRequestV1);
    if (path === "/removals/undo") return held === undefined ? unavailable("removals_unavailable") : held.undo((JSON.parse(raw) as { holdId: string }).holdId);
    if (path === "/calls/undo") return held === undefined ? unavailable("removals_unavailable") : held.undoCall((JSON.parse(raw) as { invocationId: string }).invocationId);
    if (path === "/connections/rename") { if (database === undefined) return unavailable("connections_unavailable"); const asked = JSON.parse(raw) as { connectionId: string; label: string; description: string }; const refused = renameToolConnection(database, asked.connectionId, asked.label, asked.description, new Date().toISOString()); if (refused !== undefined) return { status: 409, body: JSON.stringify({ error: "connection_changed", message: refused }) }; projectionChanged(database); return { status: 200, body: JSON.stringify({ schema: "ConnectionRenamedV1", connectionId: asked.connectionId }) }; }
    if (path === "/connections/debug-log") {
      if (database === undefined) return unavailable("connections_unavailable");
      const asked = JSON.parse(raw) as { connectionId: string; minutes?: number };
      const at = new Date();
      if (asked.minutes !== undefined && !setDebugLog(database, asked.connectionId, asked.minutes === 0 ? undefined : new Date(at.getTime() + asked.minutes * 60_000).toISOString())) return { status: 404, body: JSON.stringify({ error: "connection_not_found" }) };
      return { status: 200, body: JSON.stringify(readDebugLog(database, asked.connectionId, at.toISOString())) };
    }
    if (path === "/connections/tool-scope") {
      if (database === undefined) return unavailable("connections_unavailable");
      const { window, ...asked } = JSON.parse(raw) as { agentId: string; connectionId: string; scope: "all" | "read" | "selected"; names: string[]; always?: string[]; window?: boolean };
      const at = new Date().toISOString();
      const lifetime = trustAmount(database, "always_allow_lifetime", { agentId: asked.agentId });
      // More tools, or an Always allow for a tool that has none, take the Connect window, as a looser Trust choice does. Fewer stay open.
      if (window !== true && (toolScopeWidens(database, asked.agentId, asked.connectionId, asked.scope, asked.names) || asked.always !== undefined && alwaysAllowAdds(database, asked.agentId, asked.connectionId, asked.always, at, lifetime))) return { status: 403, body: JSON.stringify({ error: "connect_window_required" }) };
      setToolScope(database, asked.agentId, asked.connectionId, asked.scope, asked.names, at);
      if (asked.always !== undefined) setAlwaysAllowed(database, asked.agentId, asked.connectionId, asked.always, at, lifetime);
      projectionChanged(database);
      return { status: 200, body: JSON.stringify({ schema: "ToolScopeV1", ...asked }) };
    }
    if (path.startsWith("/built-tools/")) return internal ? handleBuiltTools(path, raw, database, agents, localOwner, webhooks === undefined ? undefined : { ...webhooks, ...(enclavis === undefined ? {} : { routes: enclavis.webhookRoutes }) }) : undefined;
    if (path.startsWith("/trust/")) return internal ? handleTrust(path, raw, database, agents) : undefined;
    if (path.startsWith("/memory/")) return internal ? handleMemory(path, raw, database, agents) : undefined;
    if (path.startsWith("/projects/")) return internal ? handleProjects(path, raw, database) : undefined;
    if (path.startsWith("/governance/browser-access")) return internal ? handleBrowserAccess(path, raw, session, setupAsk, delegationAsk) : undefined;
    if (path === "/governance/logins" || path === "/governance/logins-change") return internal ? handleLogins(path, raw, database, imports?.logins, source, registrationsChanged) : undefined;
    if (path.startsWith("/governance/")) return internal ? handleGovernance(path, raw, database) : undefined;
    if (path.startsWith("/reports/")) return internal ? handleReports(path, raw) : undefined;
    if (path === "/harness-updates") return !internal ? undefined : database === undefined ? unavailable("harness_updates_unavailable") : handleHarnessUpdates(database, raw);
    // A repair's steps show the owner's settings files, so only the person reads them, never a harness or a paired device.
    if (path === "/agents/progress") { if (!internal) return undefined; const asked = JSON.parse(raw) as { planId: string; after: number }; return { status: 200, body: JSON.stringify(await readRepairProgress(asked.planId, asked.after)) }; }
    if (path.startsWith("/skills/")) return internal ? handleSkills(path, raw, database, webhooks?.credentials) : undefined;
    if (path.startsWith("/hosted/")) return internal ? handleHosted(path, raw, { enclavis, database, status, run: (next, body) => execute(next, body, source, true, session) }) : undefined;
    if (path.startsWith("/devices/") || path.startsWith("/sets/") || path.startsWith("/team/")) return internal ? (reach === undefined ? unavailable("reach_unavailable") : handleReach(reach, path, raw, source, database)) : undefined;
    if (path.startsWith("/workspaces/")) return internal ? (workspaces === undefined ? unavailable("workspaces_unavailable") : handleWorkspaces(workspaces, path, raw, source)) : undefined;
    if (path === "/workbench/folder" && source === "desktop-browser") return { status: 400, body: JSON.stringify({ error: "unsupported_host" }) };
    if ((path === "/workbench/open" || path === "/agents/start-in-terminal") && (!internal || source === "desktop-browser")) return { status: 400, body: JSON.stringify({ error: source === "desktop-browser" ? "unsupported_host" : "control_route_required" }) };
    if (path === "/workbench/update/prepare") return herdr === undefined ? unavailable("workbench_unavailable") : handleWorkbenchUpdatePrepare(herdr, session);
    if (path === "/workbench/update/apply") return herdr === undefined ? unavailable("workbench_unavailable") : handleWorkbenchUpdateApply(herdr, raw);
    if (path === "/connections/recheck") { if (connections.recheck === undefined) return unavailable("recheck_unavailable"); const { connectionId } = JSON.parse(raw) as { connectionId: string }; const checked = await connections.recheck(connectionId); return checked === undefined ? { status: 404, body: JSON.stringify({ error: "connection_not_found" }) } : { status: 200, body: JSON.stringify(checked) }; }
    if (path === "/connections/prepare") return handleConnectionPrepare(connections, raw, session);
    if (path === "/connections/apply") return handleConnectionApply(connections, raw, source);
    if (path === "/package-recipes/prepare") return packages === undefined ? unavailable("packages_unavailable") : handlePackageRecipePrepare(packages, connections, raw, session);
    if (path === "/agents/prepare") return handleAgentPrepare(agents, raw, session, attachSkills?.plan);
    if (path === "/agents/sign-in") { const result = await handleSignInDecision(agents, raw, source); await registrationsChanged?.(); return result; }
    if (path === "/agents/apply") { const result = await handleAgentApply(agents, raw, source, attachSkills?.approve); await registrationsChanged?.(); return result; }
    if (path === "/packages/prepare") return packages === undefined ? unavailable("packages_unavailable") : handlePackagePrepare(packages, raw, session);
    if (path === "/packages/apply") return packages === undefined ? unavailable("packages_unavailable") : handlePackageApply(packages, raw, source);
    if (path === "/package-sources/query") return packages === undefined ? unavailable("packages_unavailable") : handlePackageSourceSearch(packages, raw);
    if (path === "/toolkits/prepare") return toolkits === undefined ? unavailable("toolkits_unavailable") : handleToolkitPrepare(toolkits, raw, session);
    if (path === "/toolkits/apply") return toolkits === undefined ? unavailable("toolkits_unavailable") : handleToolkitApply(toolkits, raw, source);
    if (path === "/channels/prepare") return channels === undefined ? unavailable("channels_unavailable") : handleChannelPrepare(channels, raw, session);
    if (path === "/channels/apply") return channels === undefined ? unavailable("channels_unavailable") : handleChannelApply(channels, raw, source);
    if (path === "/agent-imports/preview") return imports === undefined ? unavailable("imports_unavailable") : { status: 200, body: JSON.stringify(await imports.preview()) };
    if (path.startsWith("/browser/")) {
      const browser = imports?.browser; if (browser === undefined) return unavailable("browser_unavailable");
      const result = path === "/browser/status" ? await browser.status() : path === "/browser/setup" ? await browser.setup((JSON.parse(raw) as { browser: string }).browser, source) : path === "/browser/store" ? await browser.openStore() : path === "/browser/remove" ? await browser.remove(source, (JSON.parse(raw) as { connectionId?: string | null }).connectionId) : undefined;
      if (result === undefined) return undefined;
      if (path === "/browser/setup" || path === "/browser/remove") await registrationsChanged?.();
      return { status: 200, body: JSON.stringify(result) };
    }
    if (path === "/agent-imports/apply") { if (imports === undefined) return unavailable("imports_unavailable"); const result = await imports.apply((JSON.parse(raw) as { itemIds: string[] }).itemIds, source); await registrationsChanged?.(); return { status: 200, body: JSON.stringify(result) }; }
    if (path === "/apps/open") return await handleMcpAppOpen(apps, raw);
    if (path === "/apps/read") return await handleMcpAppRead(apps, raw);
    if (path === "/enclavis/account") return enclavis === undefined ? unavailable("enclavis_unavailable") : accountAnswer(enclavis);
    if (path === "/enclavis/sign-in") {
      if (enclavis === undefined) return unavailable("enclavis_unavailable");
      try { return { status: 200, body: JSON.stringify(await enclavis.beginSignIn()) }; }
      catch (error) { if (error instanceof EnclavisSigningOutError) return { status: 409, body: JSON.stringify({ error: "enclavis_signing_out" }) }; console.error(`Enclavis sign in failed: ${error instanceof Error ? error.message : String(error)}`); return { status: 502, body: JSON.stringify({ error: "enclavis_unreachable" }) }; }
    }
    if (path === "/enclavis/finish-sign-in") {
      if (enclavis === undefined) return unavailable("enclavis_unavailable");
      const { code, state } = JSON.parse(raw) as { code: string; state: string };
      const outcome = await enclavis.finishSignIn(code, state);
      if (outcome === "completed") return accountAnswer(enclavis);
      return outcome === "invalid" ? { status: 409, body: JSON.stringify({ error: "enclavis_sign_in_not_pending" }) } : { status: 502, body: JSON.stringify({ error: outcome === "store_failed" ? "enclavis_store_failed" : "enclavis_unreachable" }) };
    }
    if (path === "/enclavis/room-wake") {
      if (enclavis === undefined) return unavailable("enclavis_unavailable");
      const asked = JSON.parse(raw) as { change: unknown; window?: boolean };
      const change = parseRoomWakeChange(asked.change);
      const refused = change === undefined ? "That change is not one Connect understands." : await enclavis.changeRoomWake(change, asked.window === true);
      if (refused === "connect_window_required") return { status: 403, body: JSON.stringify({ error: refused }) };
      if (refused === undefined && change && "publish" in change) return accountAnswer(enclavis, change.publish, change.review);
      return refused === undefined ? accountAnswer(enclavis) : { status: 422, body: JSON.stringify({ error: "room_wake_refused", message: refused }) };
    }
    if (path === "/enclavis/retry") { if (enclavis === undefined) return unavailable("enclavis_unavailable"); await enclavis.retryRefused(); return accountAnswer(enclavis); }
    if (path === "/enclavis/allow") {
      if (enclavis === undefined) return unavailable("enclavis_unavailable");
      const names = new Map((await agents.snapshot({})).agents.flatMap((agent) => agent.attachmentId === undefined ? [] : [[agent.attachmentId, agent.displayName] as const]));
      // Only the Connect window's own press approves; product-control says which caller this is, as it does for room wake.
      const window = (JSON.parse(raw) as { window?: boolean }).window === true;
      try { return { status: 200, body: JSON.stringify({ schema: "EnclavisAllowV1", url: await enclavis.allowRefused((attachmentId) => names.get(attachmentId), window) ?? null }) }; }
      // hosted_refused is the code the window shows in the daemon's own words.
      catch (error) { return { status: 502, body: JSON.stringify({ error: "hosted_refused", message: error instanceof Error ? error.message : "Enclavis did not answer." }) }; }
    }
    if (path === "/enclavis/cancel-sign-in") { if (enclavis === undefined) return unavailable("enclavis_unavailable"); enclavis.cancelSignIn(); return accountAnswer(enclavis); }
    if (path === "/enclavis/sign-out") { if (enclavis === undefined) return unavailable("enclavis_unavailable"); await enclavis.signOut(); return accountAnswer(enclavis); }
    if (path === "/providers/read") {
      // A plan behind an owner switch says whether the switch is on, so the caller can say why it cannot sign in yet.
      const switchOn = (ownerSwitch: Parameters<typeof trustOn>[1] | undefined) => ownerSwitch === undefined || database !== undefined && trustOn(database, ownerSwitch);
      // overLink: a device code sign in can finish on another device; any other needs this computer's browser.
      // An agent way names the plan profile its found sign ins carry, so the caller can match them. Claude Code's sign in stays its own.
      const providers = MODEL_PROVIDERS.map((provider) => ({ ...provider, ways: provider.ways.map((way) => {
        if (way.kind === "agent") { const plan = AGENT_PLANS[way.harness]; if (plan === undefined) return way; const { profile, product } = OAUTH_SUBSCRIPTIONS[plan]; return { ...way, profile, product }; }
        if (way.kind !== "plan") return way;
        const { product, ownerSwitch, grant } = OAUTH_SUBSCRIPTIONS[way.profile];
        return { ...way, product, ...(ownerSwitch === undefined ? {} : { ownerSwitch }), switchOn: switchOn(ownerSwitch), overLink: grant === "device_code" };
      }) }));
      return { status: 200, body: JSON.stringify({ providers }) };
    }
    if (path === "/agents/claude-sign-in") { const { code } = JSON.parse(raw) as { code?: string }; return { status: 200, body: JSON.stringify(await claudeSignIn(code)) }; }
    if (path === "/agents/start-in-terminal") { const { agentId } = JSON.parse(raw) as { agentId: string }; const attached = (await agents.snapshot({})).agents.some((agent) => agent.agentId === agentId && agent.attached); return { status: 200, body: JSON.stringify(await startInTerminal(agentId, attached)) }; }
    if (path === "/workbench/open") return herdr === undefined ? unavailable("workbench_unavailable") : handleWorkbenchOpen(herdr, raw);
    if (path === "/workbench/folder") return herdr === undefined ? unavailable("workbench_unavailable") : handleWorkbenchFolder(herdr, raw);
    if (path === "/packages/inspect-copies") return packages?.inspectCopies === undefined ? unavailable("packages_unavailable") : { status: 200, body: JSON.stringify(await packages.inspectCopies()) };
    if (path === "/changes") return database === undefined ? unavailable("projection_unavailable") : { status: 200, body: JSON.stringify(await awaitProjectionChange(database, JSON.parse(raw) as ProductChangeAfterV1 | null ?? undefined)) };
    if (path === "/notices") return database === undefined ? unavailable("projection_unavailable") : { status: 200, body: JSON.stringify(readNotices(database, (await connections.snapshot({})).pendingAuthorizations ?? [], await readHostedApprovals(catalogue))) };
    if (path === "/status") return status === undefined ? unavailable("projection_unavailable") : status().then((value) => ({ status: 200, body: JSON.stringify(value) }));
    if (path === "/usage/query") {
      if (usage === undefined) return unavailable("usage_unavailable");
      let query: UsageQueryV1 | undefined;
      try { query = parseUsageQuery(JSON.parse(raw)); } catch { query = undefined; }
      return query === undefined ? { status: 400, body: JSON.stringify({ error: "invalid_usage_query" }) } : { status: 200, body: JSON.stringify(await usage(query)) };
    }
    if (path === "/usage/plan-limits") return planLimits === undefined ? unavailable("usage_unavailable") : { status: 200, body: JSON.stringify(await planLimits()) };
    if (path === "/tool-calls/query") return toolCalls === undefined ? unavailable("usage_unavailable") : { status: 200, body: JSON.stringify(await toolCalls(JSON.parse(raw) as ToolCallLogQueryV1)) };
    if (path === "/models/switch") return database === undefined ? unavailable("models_unavailable") : switchModels(database, JSON.parse(raw) as ModelSwitchV1, new Date().toISOString());
    if (path === "/network/query") return { status: 200, body: JSON.stringify(networkStatus(database)) };
    if (path === "/network/apply") {
      const asked = JSON.parse(raw) as { setting?: OutboundProxySettingV1 | null; port?: number };
      // A port is written where the endpoint reads its address at start, so it takes effect at the next restart.
      if (asked.port !== undefined) rememberPort(connectAgentAddressFile(), asked.port); else setOutboundProxySetting(asked.setting ?? undefined);
      return { status: 200, body: JSON.stringify(networkStatus(database)) };
    }
    if (path === "/api/query") return { status: 200, body: JSON.stringify(controlApiStatus()) };
    if (path === "/api/apply") return changeControlApi(JSON.parse(raw) as ControlApiChangeV1);
    if (path === "/lan/query") return { status: 200, body: JSON.stringify(lanDashboardStatus()) };
    if (path === "/lan/apply") return changeLanDashboard(JSON.parse(raw) as LanDashboardChangeV1);
    if (path === "/telemetry/query") return { status: 200, body: JSON.stringify(telemetryStatus()) };
    if (path === "/telemetry/test") return { status: 200, body: JSON.stringify(await sendTelemetryTest()) };
    if (path === "/telemetry/apply") {
      try { return { status: 200, body: JSON.stringify(await setTelemetrySetting((JSON.parse(raw) as { setting?: TelemetrySettingV1 | null }).setting ?? undefined)) }; }
      catch (error) { return { status: 400, body: JSON.stringify({ error: "invalid_telemetry_setting", message: error instanceof Error ? error.message : "The setting was not saved." }) }; }
    }
    if (path === "/command-line/query") return { status: 200, body: JSON.stringify(commandLine()) };
    if (path === "/command-line/apply") {
      const op = (JSON.parse(raw) as { op: "link" | "shell" | "remove" }).op;
      const done = op === "link" ? linkCommand() : op === "shell" ? addToShell() : unlinkCommand();
      return "refused" in done ? { status: 409, body: JSON.stringify({ error: "command_link_refused", message: done.refused }) } : { status: 200, body: JSON.stringify(commandLine()) };
    }
    if (path === "/update/query") return updater === undefined ? unavailable("updater_unavailable") : { status: 200, body: JSON.stringify(await updater.kept()) };
    if (path === "/update/prepare") return updater === undefined ? unavailable("updater_unavailable") : { status: 200, body: JSON.stringify(await updater.prepare(session)) };
    if (path === "/update/apply") { if (updater === undefined) return unavailable("updater_unavailable"); const { planId, planDigest, decision } = JSON.parse(raw) as { planId: string; planDigest: string; decision: "approve" | "deny" }; return { status: 200, body: JSON.stringify(await updater.apply({ planId, planDigest, decision })) }; }
    if (path === "/lifecycle") return lifecycle === undefined ? unavailable("lifecycle_unavailable") : lifecycle(raw);
    return undefined;
  };
  const executeEnvelope = async (raw: string, source: CommandSource, caller?: SurfaceCallerV1, seat?: DesktopDelivery): Promise<CommandResponse> => {
    let input: unknown;
    try { input = JSON.parse(raw); } catch { return { status: 400, body: JSON.stringify({ error: "invalid_control_envelope" }) }; }
    const wire = parseWireObject(input);
    // Count even a second answer that finds no card. Two means two or more; never suppress a request.
    const delivery = wire?.actionId === "invocations.resume" && wire.operation === "resume" ? seat : undefined;
    if (delivery) delivery.attempts = Math.min(2, delivery.attempts + 1);
    return wire === undefined
      ? { status: 400, body: JSON.stringify({ error: "invalid_control_envelope" }) }
      : dispatchProductControl(wire, (path, value) => execute(path, value, source, true, supersedeSession(caller), delivery), productState, (owner) => owner === "ProductState" ? productState !== undefined : owner === "EnclavisAuthorityAdapter" ? enclavis !== undefined : owner === "InvocationLedger" ? usage !== undefined : owner === "Connections" || owner === "AgentAccess" || owner === "Catalogue" && catalogue !== undefined || owner === "McpApps" || owner === "Artifacts" || owner === "Lifecycle" || owner === "Network" || owner === "Updater" && updater !== undefined || owner === "ProductProjection" || (owner === "BuiltTools" || owner === "Trust") && database !== undefined || owner === "Herdr" && herdr !== undefined || owner === "Toolkits" && toolkits !== undefined || owner === "Packages" && packages !== undefined || owner === "ChannelDelivery" && channels !== undefined || owner === "SurfaceSessionAuthority" && presentation !== undefined || (owner === "Reach" || owner === "SharedSets") && reach !== undefined, async (owner, action) => {
        if (owner === "ProductState" && productState) { const snapshot = await productState.get(); return { diagnostics: [], prerequisites: [{ owner, status: "ready" as const, generation: snapshot.generation }] }; }
        if (owner === "Connections") {
          const snapshot = await connections.snapshot({});
          const result = snapshotValidation(owner, snapshot.status);
          const connectionId = requestedConnectionId(action);
          if (connectionId === undefined || snapshot.models.some((item) => item.connectionId === connectionId) || snapshot.toolSources.some((item) => item.connectionId === connectionId) || snapshot.pendingAuthorizations?.some((item) => item.connectionId === connectionId)) return result;
          return { diagnostics: [...result.diagnostics, { code: "connection_not_found", message: "The requested connection is not present" }], prerequisites: [{ owner, status: "not_found" as const, reason: "connection_not_found" }] };
        }
        if (owner === "EnclavisAuthorityAdapter" && enclavis) { const snapshot = enclavis.accountSnapshot(); return snapshotValidation(owner, snapshot.state === "ready" ? "ready" : snapshot.state === "signed_out" ? "empty" : "degraded"); }
        if (owner === "AgentAccess") { const snapshot = await agents.snapshot({}); return snapshotValidation(owner, snapshot.status); }
        if (owner === "Packages" && packages) { const snapshot = await packages.snapshot(); return snapshotValidation(owner, "ready", snapshot.packages.length); }
        if (owner === "Toolkits" && toolkits) { const snapshot = await toolkits.snapshot({}); return snapshotValidation(owner, "ready", snapshot.toolkits.length); }
        if (owner === "ChannelDelivery" && channels) { const channelSnapshot = await channels.snapshot(); return snapshotValidation(owner, channelSnapshot.status, channelSnapshot.deliveries.length); }
        if (owner === "Herdr" && herdr) { const snapshot = await herdr.snapshot(); return snapshot.status === "ready" ? snapshotValidation(owner, "ready") : { diagnostics: [{ code: "owner_unavailable", message: snapshot.reason }], prerequisites: [{ owner, status: "unavailable", reason: snapshot.reason }] }; }
        return { diagnostics: [{ code: "owner_validation_unavailable", message: "The owner has no read-only validation query" }], prerequisites: [{ owner, status: "unavailable", reason: "owner_validation_unavailable" }] };
      }, catalogue, presentation === undefined ? undefined : (action, context) => presentation.present(action, context), caller ?? { kind: "local-control" });
  };
  /** A settings change from a paired device: never run, only asked of the person. */
  const askRemoteChange = (raw: string, who: string, deviceId: string): Promise<CommandResponse> => deviceAsk(remoteAsk, { ...(JSON.parse(raw) as { actionId: string; operation: string; input: Readonly<Record<string, unknown>> }), who }, deviceId);
  /** The same change from the Enclavis web link. The link is the seat, so it runs now as the window, and Activity says it came over the link. */
  const linkedChange = async (raw: string, who: string, deviceId: string): Promise<CommandResponse> => {
    if (remoteAsk === undefined) return unavailable("nothing_to_ask");
    const plan = await remoteAsk.name({ ...(JSON.parse(raw) as { actionId: string; operation: string; input: Readonly<Record<string, unknown>> }), who });
    if (typeof plan === "string") return { status: 409, body: JSON.stringify({ error: plan }) };
    if ("refused" in plan) return { status: 409, body: JSON.stringify({ error: "ask_refused", message: plan.refused }) };
    try { return { status: 200, body: JSON.stringify({ state: "approved", result: await remoteAsk.run(plan, `over the Enclavis link ${deviceId}`) }) }; }
    catch (error) { return { status: 409, body: JSON.stringify({ error: "change_failed", message: error instanceof Error ? error.message : String(error) }) }; }
  };
  return { execute, executeEnvelope, askRemoteChange, linkedChange };
};
