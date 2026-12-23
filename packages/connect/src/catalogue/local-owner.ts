import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ContractJsonObjectV1, ToolkitCapabilityV1 } from "../contracts/types.js";
import { inProject, type Catalogue } from "./index.js";
import type {
  ConductorRunRequestV1,
  InvocationFailedV1,
  InvocationContinuationUnsupportedV1,
  InvocationInspectRequestV1,
  InvocationInspectionV1,
  InvocationRequestV1,
  InvocationOutcomeV1,
  ResourceAddressV1,
  ResourceDescriptionV1,
  ResourceSummaryV1,
  ResumeRequestV1,
  SearchQueryV1,
  SearchPageV1,
} from "../contracts/types.js";
import { catalogueModelSummary, listCatalogueModels } from "../internal/persistence/model-connection-store.js";
import { findAttachedById, findLiveAttachment } from "../internal/persistence/attachment-store.js";
import { catalogueToolSummary, listCatalogueTools, listToolConnections, type CatalogueToolRow, type ToolConnectionRow } from "../internal/persistence/tool-connection-store.js";
import { currentAuthorityRevision } from "../internal/persistence/authority-revision.js";
import { heldLabel } from "../internal/persistence/connect-hold-store.js";
import { heldCallOutcome, holdThenRun, reenter, runHeldAfterRestart, SEND_HOLD_MS } from "./held-calls.js";
import { codeModeRefusal, counted, runningLimitRefusal, trustedSourcePolicy } from "./trust-gates.js";
import { scheduledCalls, trustAmount, trustOn, trustPlaceFor } from "../internal/trust/trust-settings.js";
import { approvalRemembered, noteAllowedBySetting } from "../internal/persistence/approval-rule-store.js";
import { HARNESS_DETACHED, toolScopeRefusal } from "../internal/persistence/tool-scope-store.js";
import { RUN_INPUT_BYTES, TOOL_INPUT_BYTES, approvalLifetimeMs, beginInvocation, cancelInvocationApproval, expireApprovals, openApprovalRequests, claimInvocation, refusePendingApprovals, refusedInvocationApproval, frozenInvocation, hasAgentCardCartReceipt, hostedProviderReconciliationInvocation, listPendingInvocationApprovals, pendingConductorChildInvocation, rejectInvocationForPolicyChange, rejectPendingForAttachmentRelease, replayInvocation, recordUpstreamWait, replayInvocationForAttachment, requestInvocationApproval, resolveInvocationApproval, resolvePendingConductorChild, settleHostedProviderReconciliation, settleInvocation, answeredApproval, waitingProgramOf } from "../internal/persistence/invocation-store.js";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import { needsConnectionSecret, readCallCredential, readConnectionSecret } from "../internal/credentials/connection-secret.js";
import { noteKeyUse } from "../internal/credentials/key-uses.js";
import { noteSourceOpened } from "../internal/persistence/memory-store.js";
import { openedSource } from "../internal/protocols/google-tools.js";
import { recipeTarget } from "../internal/credentials/cloud-lease.js";
import { isClientCredentialsAccountLabel, isOAuthAccountLabel, oauthDeliveryAudience } from "../internal/credentials/oauth-audience.js";
import type { OAuthOperations } from "../internal/credentials/oauth-operations.js";
import { createMcpProtocolAdapter, createProtocolRegistry, type ProtocolRegistry } from "../internal/protocols/registry.js";
import type { ToolCallChannel } from "../internal/upstream/mcp-client.js";
import type { CredentialEgress } from "../internal/upstream/credential-egress.js";
import { withCall } from "../internal/upstream/call-trace.js";
import { isBrowseSource } from "../internal/upstream/browse-pin.js";
import { cloudSourceRun } from "../internal/upstream/cloud-source-call.js";
import { bindingChanged, clearLogin, loginGate, settleLoginAnswer, withLoginVerdict, type LoginBindingV1 } from "../internal/logins/login-gate.js";
import { isLoginCall, loginInputDigest } from "../internal/logins/login-input-digest.js";
import { locateTool, toolPath } from "./tool-path.js";
import { addressText, asRecord, compactSearchSummary, digest, failed, freshHarnessRefusals, invocationName, maximumInlineBytes, maximumRequestIdLength, notReady, nextAttempt, ordered, removedUnder, sourceOff, sourceRemoved, TOOLKIT_BLOCKS } from "./local-owner-parts.js";
import { builtToolUnavailable, proposeBuiltTool, runBuiltTool, saveBuiltTool, sendsHeld, withTrial, type HttpGate } from "./built-tools.js";
import { sessionHistory } from "../internal/agents/session-history.js";
import { toolFiles, toolScreens, toolSkills } from "./built-tool-folder.js";
import { liveLibrarySkills } from "../packages/skill-library.js";
import { markTrial, trialFor } from "../internal/persistence/trial-store.js";
import { proposeSchedule } from "./schedules.js";
import { admitScheduleRun, openScheduleRuns, resumedSchedule, scheduleMinuteMs, scheduleWithdrawn, scriptRunCurrent } from "../internal/persistence/schedule-store.js";
import { connectPaused } from "../internal/persistence/connect-hold-store.js";
import { STOPPED_TEXT } from "./built-tool-steps.js";
import { harnessEvents } from "./event-subscriptions.js";
import { isBuiltToolsConnection, ownsKey } from "../internal/persistence/built-tool-store.js";
import { queryToolData } from "../internal/persistence/built-tool-data.js";
import { screenEvents } from "./tool-events.js";
import { canonicalJson } from "../internal/canonical-json.js";
import type { ArtifactStore } from "../internal/artifacts/local-owner.js";
import { enclavisChatAgentId } from "../internal/agents/enclavis-chat-caller.js";
import { DEVICE_READS_ONLY, deviceReadsOnly } from "../internal/persistence/paired-device-store.js";
import { policyForToolRecipe, requiredCapabilityForToolRecipe, type ToolPolicy } from "../internal/catalogue/tool-policy.js";
import { createApprovalResume, validateApprovalResume } from "../contracts/validation.js";
import { currentToolkit } from "../toolkits/local-owner.js";
import { isMoreRestrictive, resolveToolkitPolicy, withInputVerdict } from "../toolkits/policy.js";
import { inputRulesFor, judgeInput, type InputVerdictV1 } from "../internal/toolkits/input-rules.js";
import { hostedProviderSettlement } from "../connections/hosted-provider-effect.js";
import { checkAlone, checkToolSource } from "../connections/tool-source-maintenance.js";
import type { PolicyExplanationFailureReasonV1, PolicyExplanationQueryV1, PolicyExplanationV1 } from "./policy-explanation.js";
import { cursorPayload, cursorSignature, parseCursor, parsedSchema, prepareInput } from "./catalogue-input.js";
import { lineageKey, runProgram, type ProgramLineage } from "./code-mode-run.js";
import { HARNESS_TOOL_SCHEMA, harnessApprovalRefusal, settledHarnessCall } from "../internal/agents/harness-tool-gate.js";
import { frozenAttachmentBound, frozenInputReason, frozenLoginBinding, frozenPolicyAction, frozenPolicyDigest, frozenProject, policyContext, type AttachmentPolicyV1 } from "./frozen-policy.js";
import { availableIn, projectLabel, projectRefusal, toolHere, type ProjectItemKind } from "../internal/persistence/project-store.js";
import { personalRefusal } from "../internal/persistence/team-store.js";

/**
 * What the owner's connected upstreams offer, read from the database.
 *
 * Reading is answered from the database alone. The catalogue is what each
 * source said when it was connected, so a source that is slow or offline does
 * not slow down a page the owner is reading. Calling a tool is the one thing
 * here that reaches out, and it re-reads the catalogue first.
 */
export interface LocalCatalogueOptions {
  readonly closing?: AbortSignal;
  readonly projectRuns?: import("../internal/agents/grants.js").GrantRegister["projectRuns"];
  readonly database: DatabaseSync;
  readonly credentials: CredentialStore;
  /** Transitional MCP caller while C2 adapters migrate to the protocol registry. */
  readonly tools?: ToolCallChannel;
  readonly protocolRegistry?: ProtocolRegistry;
  /** Private Connections maintenance owner; protocol adapters never receive it. */
  readonly oauth?: OAuthOperations;
  /** Present in the production composition; tests may intentionally omit it. */
  readonly artifacts?: ArtifactStore;
  /** Test seam; production derives policy solely from each durable recipe. */
  readonly toolPolicy?: (deliveryRecipe: string | undefined) => ToolPolicy;
  /** The egress owner behind code mode's `catalogue.credentials` and `catalogue.fetch`; absent means neither is offered. */
  readonly egress?: CredentialEgress;
  /** Late-bound aggregate used only by Conductor callbacks after composition completes. */
  readonly authorityCatalogue?: () => Catalogue;
  /** Behind code mode's `catalogue.tool({ name, input })`: one of Connect's own tools, answered as a direct call; absent means it is not offered. */
  readonly connectTool?: (attachmentId: string, input: unknown, budgetMs: number, projectId?: string) => Promise<unknown>;
}

/** A small fixed page makes an attached agent's catalogue reads predictable. */
const searchPageSize = 50;

export const createLocalCatalogue = ({ database, closing, credentials, tools, protocolRegistry, artifacts, oauth, egress, toolPolicy = policyForToolRecipe, authorityCatalogue, connectTool, projectRuns }: LocalCatalogueOptions): Catalogue => {
  const protocols = protocolRegistry ?? createProtocolRegistry({ mcp: createMcpProtocolAdapter(undefined, tools) });
  // A cursor is a read capability for one exact query/revision. It contains no
  // secret itself, and becomes invalid across a daemon restart when this
  // short-lived signer changes; the caller then has to read the new revision.
  const cursorKey = randomBytes(32);
  const cartConfirmed = (connection: ToolConnectionRow, operation: string, attachment: string, input: Readonly<Record<string, unknown>>): boolean => {
    if (connection.source !== "https://mcp.agentcard.sh/mcp" || operation !== "buy") return true;
    const { confirm, conversation_id: conversation } = input;
    const hashes = typeof confirm === "string" ? [confirm] : Array.isArray(confirm) ? confirm : [];
    return hashes.length === 0 || (typeof conversation === "string" && hashes.every(hash => typeof hash === "string" && hasAgentCardCartReceipt(database, attachment, connection.connectionId, conversation, hash)));
  };
const allItems = (kind: SearchQueryV1["resourceKind"], availableTools = listCatalogueTools(database)): readonly ResourceSummaryV1[] => [
    ...(kind === "tool" ? [] : listCatalogueModels(database).map(catalogueModelSummary)),
    ...(kind === "model" ? [] : availableTools.map(catalogueToolSummary)),
  ];
  const toolIdentity = (address: Pick<ResourceAddressV1, "connectionId" | "connectionGeneration" | "operationKey">): string =>
    `${address.connectionId}\u0000${address.connectionGeneration}\u0000${address.operationKey}`;
  const policiesFor = (availableTools: readonly CatalogueToolRow[]): ReadonlyMap<string, ToolPolicy> => new Map(availableTools.map((tool) => [toolIdentity(tool), toolPolicy(tool.deliveryRecipe)]));
  const capabilitiesFor = (availableTools: readonly CatalogueToolRow[]): ReadonlyMap<string, ToolkitCapabilityV1> => new Map(availableTools.flatMap((tool) => { const capability = requiredCapabilityForToolRecipe(tool.deliveryRecipe); return capability === undefined ? [] : [[toolIdentity(tool), capability] as const]; }));
  // One resolver: a tool kept to other projects is blocked inside the Toolkit resolution, and its refusal names the project.
  const policyIn = (projectId: string | undefined, attachmentId: string | undefined, address: ResourceAddressV1, source: ToolPolicy, requiredCapability?: ToolkitCapabilityV1, verdict?: InputVerdictV1, loginBinding?: LoginBindingV1): AttachmentPolicyV1 => {
    const personal = address.resourceKind === "tool" ? personalRefusal(database, address.connectionId, attachmentId) : undefined;
    const outside = address.resourceKind === "tool" && (personal !== undefined || !toolHere(database, address, projectId));
    const narrowed = verdict === undefined || verdict.effect === "allow" ? undefined : verdict;
    const project = { ...(projectId === undefined ? {} : { projectId, projectName: projectLabel(database, projectId) }), ...(narrowed === undefined ? {} : { inputReason: narrowed.reason }), ...(loginBinding === undefined ? {} : { loginBinding }) };
    const refusal = outside ? { refusal: personal ?? projectRefusal(database, projectId) } : narrowed?.effect === "block" ? { refusal: `input_rule: ${narrowed.reason}` } : {};
    const withoutToolkit = (attachmentBound: boolean): AttachmentPolicyV1 => { const action = requiredCapability === undefined && !outside ? withInputVerdict(source, narrowed) : "block"; return { action, context: policyContext({ schema: "InvocationPolicyContextV1", version: "no_toolkit", action, sourceMinimum: source, attachmentBound, ...project }), ...refusal }; };
    if (attachmentId === undefined) return withoutToolkit(false);
    const attachment = findAttachedById(database, attachmentId);
    const toolkit = attachment === undefined ? undefined : currentToolkit(database, attachment.toolkitId);
    if (attachment === undefined) return withoutToolkit(false);
    if (toolkit === undefined) return { action: "block", context: policyContext({ schema: "InvocationPolicyContextV1", version: "toolkit", action: "block", sourceMinimum: source, toolkitId: attachment.toolkitId, ...project }), ...refusal };
    const resolved = resolveToolkitPolicy(toolkit, address, source, requiredCapability, outside, narrowed);
    return { action: resolved.action, context: policyContext({ schema: "InvocationPolicyContextV1", version: "toolkit", action: resolved.action, sourceMinimum: source, toolkitId: resolved.toolkitId, toolkitGeneration: resolved.toolkitGeneration, toolkitAction: resolved.toolkitAction, ...(resolved.matchedRuleId === undefined ? {} : { matchedRuleId: resolved.matchedRuleId }), ...project }), ...refusal };
  };
  // A source that stopped answering may be back: a call to it checks it once before the call is refused.
  const checkOnce = (source: ToolConnectionRow): Promise<void> => checkAlone(database, source.connectionId, () => checkToolSource({ database, credentials, protocols, artifacts }, source)).then(() => undefined, () => undefined);
  // Direct HTTP through a connection counts as one of its tools named "http", for scope and Toolkit rules; a built tool that changes something counts as a send.
  const httpGateIn = (projectId: string | undefined): HttpGate => (attachmentId, reads) => (connection) => {
    if (!connection.enabled) return sourceOff(connection.label);
    const removed = removedUnder(database, connection);
    if (removed !== undefined) return sourceRemoved(removed);
    const address: ResourceAddressV1 = { schema: "ResourceAddressV1", authorityId: "local", connectionId: connection.connectionId, connectionGeneration: connection.generation, resourceKind: "tool", operationKey: "http" };
    const policy = policyIn(projectId, attachmentId, address, reads ? "allow" : "require_approval");
    return policy.action === "block" ? policy.refusal ?? TOOLKIT_BLOCKS : toolScopeRefusal(database, attachmentId, address, reads);
  };
  const sourcePolicyFor = (address: ResourceAddressV1, policies?: ReadonlyMap<string, ToolPolicy>): ToolPolicy => policies?.get(toolIdentity(address)) ?? toolPolicy(undefined);
  const requiredCapabilityFor = (address: ResourceAddressV1, capabilities?: ReadonlyMap<string, ToolkitCapabilityV1>): ToolkitCapabilityV1 | undefined => capabilities?.get(toolIdentity(address));
  const visibleIn = (projectId: string | undefined, attachmentId: string | undefined, address: ResourceAddressV1, policies?: ReadonlyMap<string, ToolPolicy>, capabilities?: ReadonlyMap<string, ToolkitCapabilityV1>, standing = false): boolean => address.resourceKind !== "tool" ? address.resourceKind !== "model" || availableIn(database, "model_connection", address.connectionId, projectId) : (policyIn(projectId, attachmentId, address, sourcePolicyFor(address, policies), requiredCapabilityFor(address, capabilities)).action !== "block" && toolScopeRefusal(database, attachmentId, address, sourcePolicyFor(address, policies) === "allow", undefined, standing) === undefined);

  /* Calls whose hold ended in an earlier run of Connect; they run now without a second hold. */
  const afterHold = new WeakSet<InvocationRequestV1>();
  const replaying = new WeakSet<InvocationRequestV1>();
  const conductorInvocationLineage: ProgramLineage = new Map();

  // A view per project: the same owner, with project scope applied to every list, search and call it answers.
  const ownerFor = (projectId: string | undefined): Catalogue => {
    const policyForAttachment = (attachmentId: string | undefined, address: ResourceAddressV1, source: ToolPolicy, requiredCapability?: ToolkitCapabilityV1, verdict?: InputVerdictV1, loginBinding?: LoginBindingV1): AttachmentPolicyV1 => policyIn(projectId, attachmentId, address, source, requiredCapability, verdict, loginBinding);
    const visibleToAttachment = (attachmentId: string | undefined, address: ResourceAddressV1, policies?: ReadonlyMap<string, ToolPolicy>, capabilities?: ReadonlyMap<string, ToolkitCapabilityV1>, standing = false): boolean => visibleIn(projectId, attachmentId, address, policies, capabilities, standing);
    const httpGate = httpGateIn(projectId);
    const here = (kind: ProjectItemKind, itemId: string): boolean => availableIn(database, kind, itemId, projectId);
    const builtHere = (tool: string): boolean => { const connection = listToolConnections(database).find((row) => isBuiltToolsConnection(row) && row.lifecycleState === "connected"); return connection === undefined || toolHere(database, { connectionId: connection.connectionId, operationKey: tool }, projectId); };
    const screensHere = (attachmentId: string, name?: string) => toolScreens(database, attachmentId, name).filter((screen) => toolHere(database, { connectionId: screen.connectionId, operationKey: screen.name }, projectId));
    const owner: Catalogue = {
      search: async (query: SearchQueryV1): Promise<SearchPageV1> => {
        const empty: SearchPageV1 = { schema: "SearchPageV1", status: "empty", items: [], nextCursor: null, total: 0, authorityRevision: 0 };
        const supplied = query.cursor === undefined ? undefined : parseCursor(query.cursor, cursorKey);
        const text = supplied?.text ?? query.text?.trim().toLowerCase() ?? "";
        const resourceKind = supplied?.resourceKind ?? query.resourceKind;
        const sourceLabel = supplied?.sourceLabel ?? query.sourceLabel;
        const revision = currentAuthorityRevision(database);
        const sourceUnavailable = resourceKind !== "model" && listToolConnections(database).some((source) => source.lifecycleState === "verification_required");
        // A malformed, restarted or stale cursor is never interpreted as a
        // request for a different page. The agent must search again and receive
        // addresses belonging to one complete current revision.
        if (query.cursor !== undefined && (supplied === undefined || supplied.revision !== revision || supplied.text !== (query.text?.trim().toLowerCase() ?? supplied.text) || supplied.resourceKind !== (query.resourceKind ?? supplied.resourceKind) || supplied.sourceLabel !== (query.sourceLabel ?? supplied.sourceLabel))) {
          return { schema: "SearchPageV1", status: "catalogue_changed", items: [], nextCursor: null, total: 0, authorityRevision: revision };
        }
        // "empty" means this owner has no catalogue at all. A ready catalogue
        // may legitimately have no models (or no match for this search), and it
        // must retain the current revision so a compact projection can combine
        // independently paged model and tool previews without becoming stale.
        const availableTools = listCatalogueTools(database);
        const policies = policiesFor(availableTools);
        const capabilities = capabilitiesFor(availableTools);
        if (allItems(undefined, availableTools).length === 0) return empty;
        const offset = supplied?.offset ?? 0;
        const items = ordered(allItems(resourceKind, availableTools)
          .filter((item) => sourceLabel === undefined || item.sourceLabel === sourceLabel)
          .filter((item) => visibleToAttachment(query.attachmentId, item.address, policies, capabilities)), text);
        if (items.length === 0) return sourceUnavailable
          ? { schema: "SearchPageV1", status: "degraded", items: [], nextCursor: null, total: 0, authorityRevision: revision, degradation: "source_unavailable" }
          : { schema: "SearchPageV1", status: "ready", items: [], nextCursor: null, total: 0, authorityRevision: revision };
        const page = items.slice(offset, offset + Math.min(Math.max(query.limit ?? searchPageSize, 1), searchPageSize)).map(compactSearchSummary);
        if (page.length === 0) return { schema: "SearchPageV1", status: "catalogue_changed", items: [], nextCursor: null, total: 0, authorityRevision: revision };
        const nextOffset = offset + page.length;
        const nextCursor = nextOffset >= items.length ? null : (() => {
          const payload = cursorPayload({ schema: "SearchCursorV1", revision, text, resourceKind, sourceLabel, offset: nextOffset });
          return `${payload}.${cursorSignature(cursorKey, payload).toString("base64url")}`;
        })();
        return sourceUnavailable
          ? { schema: "SearchPageV1", status: "degraded", items: page, nextCursor, total: items.length, authorityRevision: revision, degradation: "source_unavailable" }
          : { schema: "SearchPageV1", status: "ready", items: page, nextCursor, total: items.length, authorityRevision: revision };
      },

      reach: async (attachmentId, standing = false) => {
        const availableTools = listCatalogueTools(database, true, standing);
        const policies = policiesFor(availableTools);
        const capabilities = capabilitiesFor(availableTools);
        const visible = new Set(allItems("tool", availableTools).filter((item) => visibleToAttachment(attachmentId, item.address, policies, capabilities, standing)).map((item) => item.address.connectionId));
        return listToolConnections(database).filter((source) => visible.has(source.connectionId)).map((source) => ({ connectionId: source.connectionId, label: source.label, kind: isBrowseSource(source.source) ? "browser" : source.protocol }));
      },
      requests: async (attachmentId) => { expireApprovals(database, new Date().toISOString()); return openApprovalRequests(database, attachmentId); },
      locate: async (target, attachmentId) => {
        if (typeof target !== "string" && target.authorityId !== "local") return { status: "missing", message: "Pass the catalogueRevision from search with this address.", matches: [] };
        const availableTools = listCatalogueTools(database);
        const policies = policiesFor(availableTools);
        const capabilities = capabilitiesFor(availableTools);
        const all = allItems("tool", availableTools);
        return locateTool(target, currentAuthorityRevision(database), all, all.filter((item) => visibleToAttachment(attachmentId, item.address, policies, capabilities)));
      },

      describe: async (address: ResourceAddressV1, revision: number, attachmentId?: string): Promise<ResourceDescriptionV1> => {
        // A description is only usable with the catalogue it came from. Answering
        // an older revision would describe a tool the owner may have disconnected.
        if (revision !== currentAuthorityRevision(database)) return { schema: "ResourceDescriptionV1", status: "not_found", address, reason: "stale_revision" };
        // An address from another authority is not this catalogue's to answer,
        // whatever identifiers it carries.
        if (address.authorityId !== "local") return { schema: "ResourceDescriptionV1", status: "not_found", address, reason: "unknown_address" };
        const availableTools = address.resourceKind === "tool" ? listCatalogueTools(database) : [];
        const policies = policiesFor(availableTools);
        const capabilities = capabilitiesFor(availableTools);
        const found = allItems(address.resourceKind, availableTools).find((item) =>
          item.address.connectionId === address.connectionId
          && item.address.connectionGeneration === address.connectionGeneration
          && item.address.operationKey === address.operationKey);
        if (found === undefined) return { schema: "ResourceDescriptionV1", status: "not_found", address, reason: "unknown_address" };
        if (!visibleToAttachment(attachmentId, address, policies, capabilities)) return { schema: "ResourceDescriptionV1", status: "not_found", address, reason: "unknown_address" };
        const schema = address.resourceKind === "tool"
          ? availableTools.find((row) => row.connectionId === address.connectionId && row.connectionGeneration === address.connectionGeneration && row.operationKey === address.operationKey)?.inputSchema
          : undefined;
        return {
          schema: "ResourceDescriptionV1",
          status: "available",
          address: found.address,
          label: found.label,
          description: found.description,
          // A model takes the shape of the chat protocol, not one it declares.
          inputSchema: schema === undefined ? {} : parsedSchema(schema),
          outputSchema: {},
        };
      },

      explainPolicy: async (query: PolicyExplanationQueryV1): Promise<PolicyExplanationV1> => {
        const failedExplanation = (reason: PolicyExplanationFailureReasonV1, message: string): PolicyExplanationV1 => ({
          schema: "PolicyExplanationV1",
          status: "failed",
          agentId: query.agentId,
          catalogueRevision: query.catalogueRevision,
          address: query.address,
          reason,
          message,
        });
        if (query.address.authorityId !== "local") return failedExplanation("unknown_address", "the requested address is not owned by this catalogue");
        if (query.catalogueRevision !== currentAuthorityRevision(database)) return failedExplanation("stale_catalogue", "the catalogue revision is no longer current");
        const attachment = findLiveAttachment(database, query.agentId);
        if (attachment === undefined || attachment.lifecycleState !== "attached") return failedExplanation("unattached_agent", "the harness has no current attachment");
        const toolkit = currentToolkit(database, attachment.toolkitId);
        if (toolkit === undefined) return failedExplanation("missing_toolkit", "the attachment's Toolkit is no longer available");
        const operation = query.address.resourceKind === "tool"
          ? listCatalogueTools(database).find((candidate) => candidate.connectionId === query.address.connectionId && candidate.connectionGeneration === query.address.connectionGeneration && candidate.operationKey === query.address.operationKey)
          : undefined;
        if (operation === undefined) return failedExplanation("missing_operation", "the requested operation is not in the current catalogue");
        const sourceMinimum = toolPolicy(operation.deliveryRecipe);
        const requiredCapability = requiredCapabilityForToolRecipe(operation.deliveryRecipe);
        const resolved = resolveToolkitPolicy(toolkit, query.address, sourceMinimum, requiredCapability);
        const matchedRule = resolved.matchedRuleId === undefined ? undefined : toolkit.rules.find((rule) => rule.ruleId === resolved.matchedRuleId);
        const capabilityMissing = resolved.requiredCapability !== undefined && !toolkit.capabilities.includes(resolved.requiredCapability);
        const effectiveReason = capabilityMissing
          ? "missing_capability"
          : isMoreRestrictive(resolved.toolkitAction, resolved.sourceMinimum)
            ? "toolkit"
            : isMoreRestrictive(resolved.sourceMinimum, resolved.toolkitAction) ? "source_minimum" : "toolkit_and_source";
        return {
          schema: "PolicyExplanationV1",
          status: "available",
          agentId: query.agentId,
          attachmentId: attachment.attachmentId,
          attachmentGeneration: attachment.generation,
          catalogueRevision: query.catalogueRevision,
          address: query.address,
          sourceLabel: operation.sourceLabel,
          operationKey: operation.operationKey,
          operationLabel: operation.label,
          operationDescription: operation.description,
          toolkitId: resolved.toolkitId,
          toolkitGeneration: resolved.toolkitGeneration,
          toolkitLabel: toolkit.label,
          visible: resolved.action !== "block",
          action: resolved.action,
          toolkitAction: resolved.toolkitAction,
          sourceMinimum: resolved.sourceMinimum,
          effectiveReason,
          policySource: matchedRule === undefined ? "toolkit_default" : "matched_rule",
          matchedRule: matchedRule === undefined ? undefined : { ruleId: matchedRule.ruleId, action: matchedRule.action, selector: matchedRule.selector },
          requiredCapability: resolved.requiredCapability,
          capabilityIncluded: resolved.requiredCapability === undefined ? undefined : toolkit.capabilities.includes(resolved.requiredCapability),
        };
      },

      /**
       * Calls one connected tool and returns what it said.
       *
       * The address and the revision are resolved again here, immediately before
       * the call, because the owner may have disconnected the source since the
       * agent read the catalogue. A stale address fails before anything runs.
       *
       * The credential belongs to the owner and reaches the source only. It is
       * never in the request the agent sent, and never in what is returned.
       */
      invoke: async (given: InvocationRequestV1, budgetMs?: number): Promise<InvocationOutcomeV1> => {
        const admitted = scheduledCalls.get(given);
        const lineage = conductorInvocationLineage.get(lineageKey(given));
        conductorInvocationLineage.delete(lineageKey(given));
        const input = given.input ?? {};
        const canonicalInput = canonicalJson(input);
        const named = given.address as Partial<ResourceAddressV1> | undefined;
        const source = listToolConnections(database).find((row) => row.connectionId === named?.connectionId && row.generation === named?.connectionGeneration)?.source;
        const loginCall = isLoginCall(source, named?.operationKey);
        let inputDigest = "";
        let asked = given;
        try {
          if (canonicalInput !== undefined) inputDigest = loginCall ? await loginInputDigest(credentials, canonicalInput) : digest(canonicalInput);
          // A harness that sent no request id gets one digested from the whole call, password included: key that one too.
          if (loginCall && /^[0-9a-f]{64}$/.test(given.clientRequestId)) asked = { ...given, clientRequestId: await loginInputDigest(credentials, given.clientRequestId) };
        } catch { return failed(invocationName(given, ""), "dispatch_failed", "Connect could not read its key for calls to Logins from the keychain"); }
        // A call that ended before it ran with no answer from the person answers nothing later: the same call asks again.
        const replay = replaying.delete(given);
        const { request, invocationId } = admitted || replay || /^schedule-[0-9a-f-]{36}-\d+$/.test(asked.clientRequestId) ? { request: asked, invocationId: invocationName(asked, inputDigest) } : nextAttempt(database, asked, inputDigest);
        const resumed = !admitted && /^(schedule-|code-)/.test(request.clientRequestId) ? resumedSchedule(database, invocationId) : undefined;
        if (resumed && !replay) return failed(invocationId, "permission_denied", "Only Connect can resume this scheduled call.");
        const scheduled = admitted ?? resumed;
        const withdrawn = (): boolean => scheduled !== undefined && (closing?.aborted || !database.isOpen || connectPaused(database) || !scheduled.current());
        if (request.schema !== "InvocationRequestV1" || typeof request.clientRequestId !== "string" || request.clientRequestId.length === 0 || request.clientRequestId.length > maximumRequestIdLength || typeof request.attachmentId !== "string" || request.attachmentId.length === 0) {
          return failed(invocationId, "invalid_request", "the call did not name who is asking");
        }
        if (canonicalInput === undefined) return failed(invocationId, "invalid_request", "the call carried input this product cannot write as JSON");
        if (Buffer.byteLength(canonicalInput) > (scheduled ? RUN_INPUT_BYTES : TOOL_INPUT_BYTES)) return failed(invocationId, "invalid_request", "the call carried more than this build can hold for a safe resume");
        const address = request.address;
        if (address?.schema !== "ResourceAddressV1" || typeof address.connectionId !== "string" || !Number.isSafeInteger(address.connectionGeneration)) return failed(invocationId, "invalid_request", "the call did not carry a resource address");
        if (address.authorityId !== "local") return failed(invocationId, "invalid_request", "this owner answers for local resources only");
        // A model is used through the model endpoint, where the agent speaks the
        // chat protocol directly. Routing one through here would be a second way
        // to reach the same upstream, with its own rules to keep in step.
        if (address.resourceKind !== "tool") return failed(invocationId, "invalid_request", "a model is used through the model endpoint, not through a tool call");
        const resourceAddress = canonicalJson(address);
        if (resourceAddress === undefined) return failed(invocationId, "invalid_request", "the call carried an address this product cannot write");
        // A trial the person started from the review sheet runs the version under review in place of the live one, under the same rules.
        const trial = trialFor(database, given.clientRequestId, request.attachmentId);
        const availableTools = withTrial(database, listCatalogueTools(database), address, trial);
        const policies = policiesFor(availableTools);
        const capabilities = capabilitiesFor(availableTools);
        // A call Connect's own schedule runner started reads that schedule's trust choices too.
        const scheduleId = scheduled?.scheduleId;
        const place = trustPlaceFor(database, request.attachmentId, scheduleId === undefined ? {} : { scheduleId });
        const recipe = availableTools.find((row) => row.connectionId === address.connectionId && row.connectionGeneration === address.connectionGeneration && row.operationKey === address.operationKey)?.deliveryRecipe;
        // A use of a saved login is judged on the login itself before anything waits: an input rule may add a block or an ask, never waive the login's.
        const login = await loginGate(database, source, address.operationKey, input);
        if (scheduled) closing?.throwIfAborted();
        // A recovered request already has a row. Its reentry owner settles it only
        // if still accepted, and clears the saved steps along with that claim.
        if (withdrawn()) return failed(invocationId, "cancelled", scheduleWithdrawn);
        const verdict = withLoginVerdict(judgeInput(inputRulesFor(database, address.connectionId, address.operationKey), input), login);
        const trusted = trustedSourcePolicy(database, sourcePolicyFor(address, policies), recipe, place, verdict?.effect === "allow");
        const policy = policyForAttachment(request.attachmentId, address, trusted, requiredCapabilityFor(address, capabilities), verdict, login?.binding);
        const started = admitScheduleRun(database, admitted?.runId, invocationId, () => beginInvocation(database, { invocationId, request, resourceAddress, inputDigest, requestInline: canonicalInput, policyContext: policy.context, ...(lineage === undefined ? {} : lineage) }, new Date().toISOString()));
        if (started.status === "conflict") return failed(invocationId, "invalid_request", "this client request id was already used for different work");
        if (started.status === "replay") return started.outcome;
        if (trial !== undefined) markTrial(database, given.clientRequestId, invocationId);
        // A call that asks by its source, let through by the owner's trust settings, says so in Activity.
        if (sourcePolicyFor(address, policies) === "require_approval" && trusted === "allow" && policy.action === "allow") noteAllowedBySetting(database, invocationId, new Date().toISOString());
        const finish = (outcome: InvocationOutcomeV1): InvocationOutcomeV1 => {
          if (outcome.status === "continuation") return outcome;
          return settleInvocation(database, outcome, new Date().toISOString());
        };
        if (!Number.isSafeInteger(request.catalogueRevision) || request.catalogueRevision < 1 || request.catalogueRevision > currentAuthorityRevision(database)) return finish(failed(invocationId, "stale_address", "the catalogue address revision is invalid"));
        // The source is resolved before the tool, because a source that is off
        // publishes no tools at all, and "no such tool" would be the wrong answer
        // to give an owner who simply switched it off.
        const sourceOf = () => listToolConnections(database).find((row) => row.connectionId === address.connectionId && row.generation === address.connectionGeneration);
        let connection = sourceOf();
        const notBuilt = trial === undefined ? builtToolUnavailable(database, address.connectionId, address.operationKey) : undefined;
        if (notBuilt !== undefined) return finish(failed(invocationId, "permission_denied", notBuilt));
        if (connection?.enabled && connection.lifecycleState === "verification_required") { await checkOnce(connection); closing?.throwIfAborted(); connection = sourceOf(); }
        if (withdrawn()) return finish(failed(invocationId, "cancelled", scheduleWithdrawn));
        if (connection === undefined || connection.lifecycleState !== "connected" || connection.revision > request.catalogueRevision) return finish(failed(invocationId, "stale_address", notReady(connection, request.catalogueRevision)));
        if (!connection.enabled) return finish(failed(invocationId, "permission_denied", sourceOff(connection.label)));
        const removed = removedUnder(database, connection);
        if (removed !== undefined) return finish(failed(invocationId, "permission_denied", sourceRemoved(removed)));
        const offered = availableTools.find((row) => row.connectionId === address.connectionId && row.connectionGeneration === address.connectionGeneration && row.operationKey === address.operationKey);
        if (offered === undefined) return finish(failed(invocationId, "stale_address", "this tool is not in the current catalogue"));
        if (login?.verdict.effect === "block") return finish(failed(invocationId, "permission_denied", login.verdict.reason));
        if (policy.action === "block") return finish(failed(invocationId, "permission_denied", policy.refusal ?? TOOLKIT_BLOCKS));
        // A call the person answered goes only to the login item and site they were asked about.
        const loginMoved = login === undefined ? undefined : bindingChanged(frozenLoginBinding(frozenInvocation(database, invocationId)?.policy_context), login.binding);
        if (loginMoved !== undefined) return finish(failed(invocationId, "permission_denied", loginMoved));
        const codeMode = lineage === undefined ? undefined : codeModeRefusal(database, place, policyForToolRecipe(offered.deliveryRecipe) === "allow");
        if (codeMode !== undefined) return finish(failed(invocationId, "permission_denied", codeMode));
        if (policyForToolRecipe(offered.deliveryRecipe) !== "allow" && deviceReadsOnly(database, place.agentId)) return finish(failed(invocationId, "permission_denied", DEVICE_READS_ONLY));
        const outOfScope = toolScopeRefusal(database, request.attachmentId, address, sourcePolicyFor(address, policies) === "allow", new Date().toISOString());
        if (outOfScope !== undefined) return finish(failed(invocationId, "permission_denied", outOfScope));
        const inputError = prepareInput(input, offered.inputSchema);
        if (inputError !== undefined) return finish(failed(invocationId, "invalid_request", inputError));
        if (!cartConfirmed(connection, offered.operationKey, request.attachmentId, input)) return finish(failed(invocationId, "invalid_request", "AgentCard confirms only an exact cart hash returned by this attached harness's prior provider conversation."));
        // Always allow never covers a call the owner's input rules ask about: that rule says always ask.
        if (policy.action === "require_approval" && (verdict?.effect === "ask" || !approvalRemembered(database, request.attachmentId, address.connectionId, offered.operationKey, trustAmount(database, "always_allow_lifetime", place)))) {
          const approval = requestInvocationApproval(database, invocationId, {
            continuationId: digest(canonicalJson({ schema: "InvocationApprovalV1", invocationId, resourceAddress, inputDigest }) ?? invocationId),
            continuationDigest: digest(canonicalJson({ schema: "InvocationApprovalDigestV1", invocationId, resourceAddress, inputDigest, operationKey: offered.operationKey, policyDigest: frozenPolicyDigest(policy.context) ?? digest(policy.context) }) ?? invocationId),
            prompt: `Allow ${offered.label} from ${connection.label}?${verdict?.effect === "ask" ? ` ${verdict.reason}` : ""}`,
          }, new Date().toISOString());
          if (approval.status === "pending") return approval.continuation;
          if (approval.status === "settled") return approval.outcome;
          if (approval.status === "invalid") return finish(failed(invocationId, "dispatch_failed", "Connect could not record this approval"));
        }
        // A send to a connection that holds sends waits for its Undo. Reads never wait, and a tool that does not say it only reads is a send.
        if (!afterHold.delete(given) && (sendsHeld(database, connection, offered.deliveryRecipe) || trustOn(database, "hold_sends", { ...place, connectionId: connection.connectionId })) && policyForToolRecipe(offered.deliveryRecipe) !== "allow" && !await holdThenRun(database, invocationId, isBuiltToolsConnection(connection) ? offered.label : `${offered.label} on ${connection.label}`, trustAmount(database, "hold_time") ?? SEND_HOLD_MS, closing)) return heldCallOutcome(database, invocationId, closing);
        if (withdrawn()) return finish(failed(invocationId, "cancelled", scheduleWithdrawn));
        if (!claimInvocation(database, invocationId, new Date().toISOString())) return replayInvocation(database, invocationId) ?? { schema: "InvocationResultV1", status: "effect_unknown", invocationId, reconciliationId: invocationId, reason: "process_crash" };
        const wantsKey = needsConnectionSecret(connection);
        if (isOAuthAccountLabel(connection.accountLabel) && oauth !== undefined && connection.credentialLocator !== undefined) {
          const maintained = await oauth.maintain({ connectionId: connection.connectionId, grantLocator: { kind: "oauth_grant", account: connection.credentialLocator } });
          if (scheduled) closing?.throwIfAborted();
          if (withdrawn()) return finish(failed(invocationId, "cancelled", scheduleWithdrawn));
          if (maintained.status === "unavailable") return finish(failed(invocationId, "dispatch_failed", maintained.reason === "refresh_failed" || maintained.reason === "effect_unknown" || maintained.reason === "refresh_in_progress" ? "the provider did not renew the sign in just now; Connect kept it, so try again in a moment" : "the provider ended this sign in, so Connect did not call this tool; sign in again"));
        }
        const { secret, refused } = await readCallCredential(credentials, connection, recipeTarget(offered.deliveryRecipe));
        if (scheduled) closing?.throwIfAborted();
        if (withdrawn()) return finish(failed(invocationId, "cancelled", scheduleWithdrawn));
        if (refused !== undefined) return finish(failed(invocationId, "dispatch_failed", refused));
        // A source the owner connected with a key is not called without it. An
        // unauthenticated call to the same address can be answered by a public or
        // default identity, and this product would report that as the owner's own
        // tool having run.
        if (wantsKey && secret === undefined) return finish(failed(invocationId, "dispatch_failed", "the key this tool source needs could not be read, so Connect did not call it"));
        // Reading the key went to the credential store and came back. The owner
        // may have turned the source off while it did, and a call sent after that
        // is a call they did not allow.
        const still = listToolConnections(database).find((row) => row.connectionId === address.connectionId && row.generation === address.connectionGeneration);
        if (still === undefined || still.lifecycleState !== "connected" || still.revision > request.catalogueRevision) return finish(failed(invocationId, "stale_address", notReady(still, request.catalogueRevision)));
        if (!still.enabled) return finish(failed(invocationId, "permission_denied", sourceOff(still.label)));
        const removedSince = removedUnder(database, still);
        if (removedSince !== undefined) return finish(failed(invocationId, "permission_denied", sourceRemoved(removedSince)));
        // A call that waited for the owner's yes or for its Undo runs only if the harness may still use this tool now.
        const outOfScopeSince = toolScopeRefusal(database, request.attachmentId, address, sourcePolicyFor(address, policies) === "allow");
        if (outOfScopeSince !== undefined) return finish(failed(invocationId, "permission_denied", outOfScopeSince));
        const contractInput = JSON.parse(JSON.stringify(input)) as ContractJsonObjectV1;
        const full = runningLimitRefusal(database, place, request.attachmentId);
        if (full !== undefined) return finish(failed(invocationId, "permission_denied", full));
        const sentAt = Date.now();
        if (login?.cleared !== undefined) clearLogin(invocationId, login.cleared);
        const send = async (key: string | undefined) => isBuiltToolsConnection(connection)
          ? await runBuiltTool({ database, credentials, egress, gate: httpGate, recheck: checkOnce, withdrawn, closing, invoke: (started) => owner.invoke(started), attachmentId: request.attachmentId, invocationId, recipe: offered.deliveryRecipe, input: contractInput, budgetMs })
          : await protocols.invoke(connection.protocol, connection.source, key, address.operationKey, offered.deliveryRecipe, contractInput, budgetMs, oauthDeliveryAudience(connection.accountLabel), { invocationId, ...(scheduled ? { withdrawn } : {}), connectionId: address.connectionId, connectionGeneration: address.connectionGeneration, server: connection.server, deadlineAtMs: budgetMs === undefined ? undefined : Date.now() + budgetMs, readArtifact: place.agentId === enclavisChatAgentId ? undefined : (artifactId) => artifacts?.readDelivery(artifactId), ...cloudSourceRun(database, connection.accountLabel, lineage, invocationId, place.agentId) });
        // A machine to machine sign in the source refused fetches one fresh token and tries once more; a second refusal stands.
        const delivered = await withCall(invocationId, () => counted(place, request.attachmentId, async () => {
          const first = await send(secret);
          if (first.outcome !== "refused" || !first.unauthorized || !isClientCredentialsAccountLabel(connection.accountLabel) || !oauth || !connection.credentialLocator || withdrawn()) return first;
          const renewed = await oauth.maintain({ connectionId: connection.connectionId, grantLocator: { kind: "oauth_grant", account: connection.credentialLocator }, force: true });
          if (renewed.status !== "refreshed" || withdrawn()) return first;
          const key = await readConnectionSecret(credentials, connection);
          return key === undefined || withdrawn() ? first : send(key);
        })).catch((error: unknown) => {
          // A script can catch a rejected adapter promise. Its dispatched child still
          // needs a terminal receipt, unless the restart sweep now owns it.
          if (!scheduled || closing?.aborted || !database.isOpen) throw error;
          return { outcome: "uncertain", message: "Connect lost the tool's answer." } as const;
        });
        if (!database.isOpen) throw new Error("Connect closed during dispatch.");
        recordUpstreamWait(database, invocationId, Date.now() - sentAt);
        const providerEffect = delivered.outcome === "trusted_hosted" ? delivered.effect : undefined;
        const answer = delivered.outcome === "trusted_hosted" ? delivered.answer : delivered;
        if (secret !== undefined) noteKeyUse(database, invocationId, connection, offered.operationKey, answer.outcome);
        if (answer.outcome === "answered") noteSourceOpened(database, openedSource(offered.operationKey, offered.deliveryRecipe, contractInput));
        // The source said its tools changed, so they are read again now rather than at the next periodic check.
        if (answer.outcome === "answered" && answer.toolsChanged === true) void checkOnce(connection);
        if (providerEffect !== undefined && hostedProviderSettlement(providerEffect) === "failed") return settleInvocation(database, failed(invocationId, "dispatch_failed", "the hosted provider reported this effect failed"), new Date().toISOString(), providerEffect);
        if (providerEffect !== undefined && hostedProviderSettlement(providerEffect) === "effect_unknown") {
          return settleInvocation(database, { schema: "InvocationResultV1", status: "effect_unknown", invocationId, reconciliationId: digest(`reconcile ${invocationId}`), reason: "connection_lost" }, new Date().toISOString(), providerEffect);
        }
        if (providerEffect !== undefined && answer.outcome !== "answered") {
          return settleInvocation(database, { schema: "InvocationResultV1", status: "effect_unknown", invocationId, reconciliationId: digest(`reconcile ${invocationId}`), reason: answer.outcome === "uncertain" && answer.message.includes("in time") ? "provider_timeout" : "connection_lost" }, new Date().toISOString(), providerEffect);
        }
        if (answer.outcome === "unreachable") return finish(failed(invocationId, "dispatch_failed", answer.message));
        if (answer.outcome === "refused") return finish(failed(invocationId, isBuiltToolsConnection(connection) && (answer.message.startsWith(scheduleWithdrawn) || answer.message.startsWith(STOPPED_TEXT)) ? "cancelled" : "dispatch_failed", answer.message));
        if (answer.outcome === "uncertain") {
          // The request went out and the answer was lost. Saying it failed would
          // invite a second call, and the first one may have already changed
          // something at the source.
          return settleInvocation(database, { schema: "InvocationResultV1", status: "effect_unknown", invocationId, reconciliationId: digest(`reconcile ${invocationId}`), reason: answer.message.includes("in time") ? "provider_timeout" : "connection_lost" }, new Date().toISOString(), providerEffect);
        }
        if (login !== undefined) return settleLoginAnswer(database, invocationId, answer.result, login.binding);
        const canonical = canonicalJson(answer.result);
        if (canonical === undefined) return providerEffect === undefined ? finish(failed(invocationId, "dispatch_failed", "the tool answered with something this product cannot write as JSON; the call did run")) : settleInvocation(database, { schema: "InvocationResultV1", status: "effect_unknown", invocationId, reconciliationId: digest(`reconcile ${invocationId}`), reason: "connection_lost" }, new Date().toISOString(), providerEffect);
        const size = Buffer.byteLength(canonical);
        // Cutting the answer down would return something the tool never said.
        if (size > maximumInlineBytes) {
          if (artifacts === undefined) return providerEffect === undefined ? finish(failed(invocationId, "dispatch_failed", "the tool answered with more than this build can return whole; the artifact owner is unavailable")) : settleInvocation(database, { schema: "InvocationResultV1", status: "effect_unknown", invocationId, reconciliationId: digest(`reconcile ${invocationId}`), reason: "connection_lost" }, new Date().toISOString(), providerEffect);
          return settleInvocation(database, { schema: "InvocationResultV1", status: "completed", invocationId, output: artifacts.putJson(canonical, new Date().toISOString()) }, new Date().toISOString(), providerEffect);
        }
        return settleInvocation(database, {
          schema: "InvocationResultV1",
          status: "completed",
          invocationId,
          output: { kind: "inline_json", canonicalJson: canonical, sha256: digest(canonical), mediaType: "application/json", size },
        }, new Date().toISOString(), providerEffect);
      },
      execute: async (request: ConductorRunRequestV1, budgetMs?: number): Promise<InvocationOutcomeV1> => runProgram({ database, closing, credentials, artifacts, egress, connectTool, catalogue: () => authorityCatalogue === undefined ? owner : inProject(authorityCatalogue(), projectId), local: owner, httpGate, checkOnce, reads: (address) => sourcePolicyFor(address, policiesFor(listCatalogueTools(database))) === "allow", lineage: conductorInvocationLineage, projectId }, request, budgetMs),
      propose: async (request) => proposeBuiltTool(database, request, httpGate),
      sessions: (attachmentId, name, input, runId, signal) => sessionHistory(database, projectId, attachmentId, name, input, deviceReadsOnly(database, trustPlaceFor(database, attachmentId).agentId), runId, projectRuns, signal),
      toolFiles: async (_attachmentId, input) => toolFiles(database, input),
      toolSkills: async (attachmentId, name, withText) => toolSkills(database, attachmentId, name, withText).filter((skill) => builtHere(skill.tool) && here("skill", skill.name)),
      librarySkills: async () => liveLibrarySkills(database).filter((skill) => here("skill", skill.skillId)),
      toolScreens: async (attachmentId, name) => screensHere(attachmentId, name),
      // A screen in a harness's host reads as a call from that harness would: its tool's Toolkit and scope, one ledger row, and that tool's own data, read only.
      screenData: async (attachmentId, name, ask) => {
        const shown = screensHere(attachmentId, name)[0];
        if (shown === undefined) return "No screen of a tool you may call has that name.";
        const availableTools = listCatalogueTools(database);
        const policies = policiesFor(availableTools);
        const capabilities = capabilitiesFor(availableTools);
        const address = availableTools.map((row): ResourceAddressV1 => ({ schema: "ResourceAddressV1", authorityId: "local", connectionId: row.connectionId, connectionGeneration: row.connectionGeneration, resourceKind: "tool", operationKey: row.operationKey }))
          .find((each) => each.connectionId === shown.connectionId && ownsKey(name, each.operationKey) && visibleToAttachment(attachmentId, each, policies, capabilities));
        if (address === undefined) return TOOLKIT_BLOCKS;
        const requestInline = canonicalJson({ screen: name, ...ask });
        if (requestInline === undefined || Buffer.byteLength(requestInline) > TOOL_INPUT_BYTES) return "A screen's read must be JSON of at most 64 KiB.";
        const invocationId = randomBytes(32).toString("hex");
        const policy = policyForAttachment(attachmentId, address, sourcePolicyFor(address, policies), requiredCapabilityFor(address, capabilities));
        beginInvocation(database, { invocationId, request: { attachmentId, clientRequestId: `screen ${invocationId}`, catalogueRevision: currentAuthorityRevision(database) }, resourceAddress: canonicalJson(address)!, inputDigest: digest(requestInline), requestInline, policyContext: policy.context }, new Date().toISOString());
        claimInvocation(database, invocationId, new Date().toISOString());
        let value: unknown;
        try {
          const row = typeof ask.key === "string" ? queryToolData(name, "SELECT value FROM connect_kv WHERE key = ?", [ask.key]).rows[0] as { value: string } | undefined : undefined;
          value = typeof ask.key === "string" ? (row === undefined ? {} : { value: JSON.parse(row.value) as unknown }) : ask.events !== undefined ? screenEvents(database, name, ask.events) : queryToolData(name, ask.sql, ask.params);
        } catch (error) {
          const message = error instanceof Error && error.name === "ConnectRefusal" ? error.message : "Connect could not read this tool's data.";
          settleInvocation(database, failed(invocationId, "invalid_request", message), new Date().toISOString());
          return message;
        }
        const canonical = canonicalJson(value)!;
        const size = Buffer.byteLength(canonical);
        // What a screen read is kept as its record says, as a call's answer is: a large one as an artifact.
        if (size > maximumInlineBytes && artifacts === undefined) { settleInvocation(database, failed(invocationId, "dispatch_failed", "the answer is too large to keep"), new Date().toISOString()); return "Read fewer rows at once."; }
        settleInvocation(database, { schema: "InvocationResultV1", status: "completed", invocationId, output: size > maximumInlineBytes ? artifacts!.putJson(canonical, new Date().toISOString()) : { kind: "inline_json", canonicalJson: canonical, sha256: digest(canonical), mediaType: "application/json", size } }, new Date().toISOString());
        return { value };
      },
      saveTool: async (attachmentId, input) => saveBuiltTool(database, attachmentId, input, httpGate),
      proposeSchedule: async (attachmentId, request) => proposeSchedule(database, attachmentId, request),
      events: async (attachmentId, ask) => harnessEvents(database, credentials, attachmentId, ask),
      resume: async function resume(request: ResumeRequestV1, onAnswer, throughChild = false): Promise<InvocationOutcomeV1> {
        if (request.schema !== "ResumeRequestV1" || !/^[0-9a-f]{64}$/.test(request.invocationId) || !/^[0-9a-f]{64}$/.test(request.continuationId) || !validateApprovalResume(request.completion, request.invocationId, request.continuationId)) {
          return failed(request.invocationId, "invalid_request", "the approval decision did not match this invocation");
        }
        expireApprovals(database, new Date().toISOString());
        const refusedBefore = refusedInvocationApproval(database, request.invocationId, request.continuationId);
        if (refusedBefore !== undefined) return refusedBefore;
        const frozen = frozenInvocation(database, request.invocationId);
        if (frozen !== undefined && frozenAttachmentBound(frozen.policy_context) && findAttachedById(database, frozen.attachment_id) === undefined) {
          rejectPendingForAttachmentRelease(database, frozen.attachment_id, new Date().toISOString());
          return failed(request.invocationId, "permission_denied", HARNESS_DETACHED);
        }
        let address: unknown;
        try { address = frozen === undefined ? undefined : JSON.parse(frozen.resource_address) as unknown; } catch { return failed(request.invocationId, "dispatch_failed", "Connect cannot resume an invocation with an unreadable address"); }
        const record = asRecord(address);
        const parentIsConductor = record?.schema === "ConductorAddressV1";
        const program = waitingProgramOf(database, request.invocationId, request.continuationId);
        if (onAnswer && (parentIsConductor !== throughChild || (!parentIsConductor && record?.schema !== HARNESS_TOOL_SCHEMA && record?.schema !== "ResourceAddressV1"))) {
          return failed(request.invocationId, "invalid_request", "Answer the waiting call on its own card");
        }
        if (onAnswer && request.completion.decision === "approve" && record?.schema !== HARNESS_TOOL_SCHEMA && frozen?.request_inline == null) {
          return failed(request.invocationId, "dispatch_failed", "Connect cannot resume this approval without its input");
        }
        const currentTools = listCatalogueTools(database);
        const currentPolicies = policiesFor(currentTools);
        const currentCapabilities = capabilitiesFor(currentTools);
        if (request.completion.decision === "approve" && frozen !== undefined && record?.schema === "ResourceAddressV1") {
          const previous = frozenPolicyAction(frozen.policy_context);
          const frozenInput = (() => { try { return frozen.request_inline === null ? undefined : JSON.parse(frozen.request_inline) as unknown; } catch { return undefined; } })();
          const resumed = record as unknown as ResourceAddressV1;
          const verdict = judgeInput(inputRulesFor(database, resumed.connectionId, resumed.operationKey), frozenInput);
          let minimum = sourcePolicyFor(resumed, currentPolicies);
          if (onAnswer) {
            const source = listToolConnections(database).find(row => row.connectionId === resumed.connectionId && row.generation === resumed.connectionGeneration);
            const offered = currentTools.find(row => toolIdentity(row) === toolIdentity(resumed));
            const input = asRecord(frozenInput);
            // Do not grant a rule for a child that asked before its program paused.
            const parent = database.prepare("SELECT parent_invocation_id FROM invocations WHERE invocation_id = ?").get(request.invocationId);
            const root = program ? frozenInvocation(database, program.invocationId) : frozen;
            if (parent?.parent_invocation_id !== (program?.invocationId ?? null) || root?.attachment_id !== frozen.attachment_id) {
              return failed(request.invocationId, "invalid_request", "This program is not waiting on that call");
            }
            // Schedule reentry checks accepted rows. Before saving a rule both halves still wait.
            let scheduleId: string | undefined;
            if (/^schedule-[0-9a-f-]{36}-\d+$/.test(root.client_request_id)) {
              const id = program?.invocationId ?? request.invocationId;
              const run = openScheduleRuns(database).find(item => item.invocationId === id);
              const lifetime = approvalLifetimeMs(database);
              if (closing?.aborted || connectPaused(database) || !run || run.script !== !!program ||
                  root.client_request_id !== `schedule-${run.scheduleId}-${run.runId}` ||
                  !scriptRunCurrent(database, run.runId, frozen.attachment_id) ||
                  (lifetime !== undefined && !(Date.now() - Date.parse(run.startedAt) <= lifetime / 60_000 * scheduleMinuteMs())) ||
                  (program && database.prepare("SELECT 1 FROM invocations WHERE parent_invocation_id = ? AND lifecycle_state = 'effect_unknown'").get(id))) {
                return failed(request.invocationId, "cancelled", scheduleWithdrawn);
              }
              scheduleId = run.scheduleId;
            }
            const place = trustPlaceFor(database, frozen.attachment_id, scheduleId === undefined ? {} : { scheduleId });
            const reads = policyForToolRecipe(offered?.deliveryRecipe) === "allow";
            if (!source?.enabled || source.lifecycleState !== "connected" || source.revision > frozen.catalogue_revision || !offered ||
                removedUnder(database, source) !== undefined || toolScopeRefusal(database, frozen.attachment_id, resumed, minimum === "allow") !== undefined ||
                (!reads && deviceReadsOnly(database, place.agentId)) || (program && codeModeRefusal(database, place, reads) !== undefined) ||
                isLoginCall(source.source, resumed.operationKey) || trialFor(database, frozen.client_request_id, frozen.attachment_id) !== undefined ||
                (verdict?.effect === "ask" && verdict.reason !== frozenInputReason(frozen.policy_context)) ||
                builtToolUnavailable(database, resumed.connectionId, resumed.operationKey) !== undefined ||
                !input || prepareInput(input, offered.inputSchema) !== undefined || !cartConfirmed(source, resumed.operationKey, frozen.attachment_id, input)) {
              return failed(request.invocationId, "permission_denied", "This approval no longer has access to the tool");
            }
            minimum = trustedSourcePolicy(database, minimum, offered.deliveryRecipe, place, verdict?.effect === "allow");
          }
          const current = policyIn(frozenProject(frozen.policy_context), frozen.attachment_id, resumed, minimum, requiredCapabilityFor(resumed, currentCapabilities), verdict).action;
          if ((onAnswer && (previous === undefined || current === "block")) || (previous !== undefined && isMoreRestrictive(current, previous))) {
            const at = new Date().toISOString();
            const rejected = rejectInvocationForPolicyChange(database, request, at);
            if (rejected && program) rejectInvocationForPolicyChange(database, program, at);
            return rejected ?? failed(request.invocationId, "invalid_request", "this invocation is not awaiting that approval");
          }
        }
        // A program's own tool call is answered through the program, which runs it again with its lineage.
        if (program !== undefined) {
          // Bind the parent's decision to the same waiting child inside the savepoint.
          const answerChild = onAnswer && (() => {
            const child = pendingConductorChildInvocation(database, program.invocationId);
            const waiting = replayInvocation(database, request.invocationId);
            if (child?.invocation_id !== request.invocationId || child.continuation_id !== request.continuationId ||
                waiting?.status !== "continuation" || program.decisionDigest !== digest(canonicalJson({ schema: "ConductorApprovalDigestV1", invocationId: program.invocationId, childDecisionDigest: waiting.decisionDigest }) ?? program.invocationId) ||
                program.continuationId !== digest(canonicalJson({ schema: "ConductorApprovalV1", invocationId: program.invocationId, childInvocationId: request.invocationId, childContinuationId: request.continuationId }) ?? program.invocationId)) throw new Error("approval_changed");
            return onAnswer();
          });
          const outcome = await resume({ ...request, invocationId: program.invocationId, continuationId: program.continuationId, completion: createApprovalResume({ ...program, decision: request.completion.decision }) }, answerChild, true);
          return answeredApproval(database, request.invocationId) ?? outcome;
        }
        // Option answers already checked the child with its input rules and schedule trust.
        if (!onAnswer && request.completion.decision === "approve" && parentIsConductor) {
          const child = pendingConductorChildInvocation(database, request.invocationId);
          let childAddress: unknown;
          try { childAddress = child === undefined ? undefined : JSON.parse(child.resource_address) as unknown; } catch { return failed(request.invocationId, "dispatch_failed", "Connect cannot resume a program with an unreadable child address"); }
          const childRecord = asRecord(childAddress);
          const previous = child === undefined ? undefined : frozenPolicyAction(child.policy_context);
          if (child !== undefined && child.continuation_id !== null && childRecord?.schema === "ResourceAddressV1" && previous !== undefined) {
            const current = policyIn(frozenProject(child.policy_context), child.attachment_id, childRecord as unknown as ResourceAddressV1, sourcePolicyFor(childRecord as unknown as ResourceAddressV1, currentPolicies), requiredCapabilityFor(childRecord as unknown as ResourceAddressV1, currentCapabilities)).action;
            if (isMoreRestrictive(current, previous)) {
              rejectInvocationForPolicyChange(database, { invocationId: child.invocation_id, continuationId: child.continuation_id }, new Date().toISOString());
              return rejectInvocationForPolicyChange(database, { invocationId: request.invocationId, continuationId: request.continuationId }, new Date().toISOString()) ?? failed(request.invocationId, "invalid_request", "this invocation is not awaiting that approval");
            }
          }
        }
        // Keep the rule, notification attribution and both halves of a paused
        // program together. Never hold a write transaction across dispatch.
        const at = new Date().toISOString();
        const decision = request.completion.decision;
        let publish: (() => void) | undefined;
        let resolved;
        const harnessYes = decision === "approve" && record?.schema === HARNESS_TOOL_SCHEMA;
        const atomic = onAnswer !== undefined || harnessYes;
        if (atomic) database.exec("SAVEPOINT approval_options");
        try {
          if (harnessYes) {
            const refusal = harnessApprovalRefusal(database, record.harness, frozen?.attachment_id);
            if (refusal !== undefined) {
              const waiting = replayInvocation(database, request.invocationId);
              const matches = waiting?.status === "continuation" && waiting.continuationId === request.continuationId;
              const changed = matches && refusePendingApprovals(database, refusal, at, request.invocationId) === 1;
              database.exec("RELEASE approval_options");
              if (!matches) return failed(request.invocationId, "invalid_request", "this invocation is not awaiting that approval");
              const denied = failed(request.invocationId, "permission_denied", refusal);
              if (changed && onAnswer && record.kind === "shell" && record.harness !== "droid") freshHarnessRefusals.add(denied);
              return denied;
            }
          }
          if (onAnswer) {
            if (!listPendingInvocationApprovals(database).some(item => item.invocationId === request.invocationId && item.continuationId === request.continuationId)) throw new Error("approval_changed");
            publish = onAnswer();
          }
          resolved = resolveInvocationApproval(database, { invocationId: request.invocationId, continuationId: request.continuationId, decision }, at);
          if (onAnswer && resolved.status !== (decision === "approve" ? "approved" : "settled")) throw new Error("approval_changed");
          if (onAnswer && parentIsConductor) {
            const child = resolvePendingConductorChild(database, request.invocationId, decision, at);
            if (child.status !== resolved.status) throw new Error("approval_changed");
          }
          if (atomic) database.exec("RELEASE approval_options");
        } catch (error) {
          if (!atomic) throw error;
          database.exec("ROLLBACK TO approval_options; RELEASE approval_options");
          return failed(request.invocationId, "invalid_request", "Connect could not save this answer");
        }
        publish?.();
        if (resolved.status === "settled") {
          if (!onAnswer && parentIsConductor) resolvePendingConductorChild(database, request.invocationId, "deny", at);
          return resolved.outcome;
        }
        if (resolved.status !== "approved") return failed(request.invocationId, "invalid_request", "this invocation is not awaiting that approval");
        // A harness's own call runs in the harness once allowed; the answer is what it did.
        if (record?.schema === HARNESS_TOOL_SCHEMA) return await settledHarnessCall(database, request.invocationId);
        return reenter(database, request.invocationId, async () => {
          if (frozen?.request_inline == null) return failed(request.invocationId, "dispatch_failed", "Connect cannot resume an invocation whose input was not frozen");
          const resumed = ownerFor(frozenProject(frozen.policy_context));
          if (record?.schema === "ConductorAddressV1") {
            if (!onAnswer && resolvePendingConductorChild(database, request.invocationId, "approve", new Date().toISOString()).status !== "approved") return failed(request.invocationId, "dispatch_failed", "Connect could not resume this program's approved tool call");
            return resumed.execute({ schema: "ConductorRunRequestV1", clientRequestId: frozen.client_request_id, attachmentId: frozen.attachment_id, code: frozen.request_inline });
          }
          const input = asRecord(JSON.parse(frozen.request_inline) as unknown);
          if (record?.schema !== "ResourceAddressV1" || input === undefined) return failed(request.invocationId, "dispatch_failed", "Connect cannot resume an invocation with unreadable frozen input");
          const call: InvocationRequestV1 = { schema: "InvocationRequestV1", clientRequestId: frozen.client_request_id, attachmentId: frozen.attachment_id, address: record as unknown as ResourceAddressV1, catalogueRevision: frozen.catalogue_revision, input };
          replaying.add(call);
          return resumed.invoke(call);
        }, closing);
      },
      inspect: async (request: InvocationInspectRequestV1): Promise<InvocationInspectionV1> => {
        const continuations = listPendingInvocationApprovals(database).filter((item) => (request.invocationId === undefined || item.invocationId === request.invocationId) && (request.continuationId === undefined || item.continuationId === request.continuationId));
        return { schema: "InvocationInspectionV1", status: "ready", continuations };
      },
      cancel: async (request: InvocationInspectRequestV1): Promise<InvocationOutcomeV1 | InvocationContinuationUnsupportedV1> => {
        if (!/^[0-9a-f]{64}$/.test(request.invocationId ?? "") || !/^[0-9a-f]{64}$/.test(request.continuationId ?? "")) return { schema: "InvocationContinuationResultV1", status: "unsupported", operation: "cancel", reason: "owner_not_supported" };
        return cancelInvocationApproval(database, { invocationId: request.invocationId!, continuationId: request.continuationId! }, new Date().toISOString())
          ?? { schema: "InvocationContinuationResultV1", status: "unsupported", operation: "cancel", reason: "owner_not_supported" };
      },
      retry: async (request: InvocationInspectRequestV1): Promise<InvocationOutcomeV1 | InvocationContinuationUnsupportedV1> => {
        if (request.invocationId === undefined) return { schema: "InvocationContinuationResultV1", status: "unsupported", operation: "retry", reason: "owner_not_supported" };
        const held = hostedProviderReconciliationInvocation(database, request.invocationId);
        if (held === undefined) return { schema: "InvocationContinuationResultV1", status: "unsupported", operation: "retry", reason: "owner_not_supported" };
        let parsedAddress: unknown;
        try { parsedAddress = JSON.parse(held.resourceAddress); } catch { return replayInvocation(database, held.invocationId) ?? { schema: "InvocationResultV1", status: "effect_unknown", invocationId: held.invocationId, reconciliationId: held.invocationId, reason: "process_crash" }; }
        const address = asRecord(parsedAddress);
        if (address?.schema !== "ResourceAddressV1" || typeof address.connectionId !== "string" || !Number.isSafeInteger(address.connectionGeneration)) return replayInvocation(database, held.invocationId) ?? { schema: "InvocationResultV1", status: "effect_unknown", invocationId: held.invocationId, reconciliationId: held.invocationId, reason: "process_crash" };
        const connection = listToolConnections(database).find((row) => row.connectionId === address.connectionId && row.generation === address.connectionGeneration && row.lifecycleState === "connected" && row.enabled);
        if (connection === undefined) return replayInvocation(database, held.invocationId) ?? { schema: "InvocationResultV1", status: "effect_unknown", invocationId: held.invocationId, reconciliationId: held.invocationId, reason: "process_crash" };
        const secret = await readConnectionSecret(credentials, connection);
        if (needsConnectionSecret(connection) && secret === undefined) return replayInvocation(database, held.invocationId) ?? { schema: "InvocationResultV1", status: "effect_unknown", invocationId: held.invocationId, reconciliationId: held.invocationId, reason: "process_crash" };
        const still = listToolConnections(database).find((row) => row.connectionId === connection.connectionId && row.generation === connection.generation && row.lifecycleState === "connected" && row.enabled);
        if (still === undefined) return replayInvocation(database, held.invocationId) ?? { schema: "InvocationResultV1", status: "effect_unknown", invocationId: held.invocationId, reconciliationId: held.invocationId, reason: "process_crash" };
        const reconciled = await protocols.reconcile(connection.protocol, connection.source, secret, { invocationId: held.invocationId, effect: held.effect }, undefined, oauthDeliveryAudience(connection.accountLabel));
        if (reconciled.outcome === "unavailable") return replayInvocation(database, held.invocationId) ?? { schema: "InvocationResultV1", status: "effect_unknown", invocationId: held.invocationId, reconciliationId: held.invocationId, reason: "process_crash" };
        const expected = hostedProviderSettlement(reconciled.effect);
        if ((reconciled.outcome === "completed" && expected !== "completed") || (reconciled.outcome === "failed" && expected !== "failed") || (reconciled.outcome === "uncertain" && expected !== "effect_unknown")) return replayInvocation(database, held.invocationId) ?? { schema: "InvocationResultV1", status: "effect_unknown", invocationId: held.invocationId, reconciliationId: held.invocationId, reason: "process_crash" };
        if (reconciled.outcome === "uncertain") return settleHostedProviderReconciliation(database, held, "uncertain", new Date().toISOString(), reconciled.effect);
        if (reconciled.outcome === "failed") return settleHostedProviderReconciliation(database, held, "failed", new Date().toISOString(), reconciled.effect, undefined, reconciled.message);
        const canonical = canonicalJson(reconciled.result);
        if (canonical === undefined) return settleHostedProviderReconciliation(database, held, "uncertain", new Date().toISOString(), reconciled.effect);
        const size = Buffer.byteLength(canonical);
        const output = size > maximumInlineBytes ? artifacts?.putJson(canonical, new Date().toISOString()) : { kind: "inline_json" as const, canonicalJson: canonical, sha256: digest(canonical), mediaType: "application/json" as const, size };
        return output === undefined ? settleHostedProviderReconciliation(database, held, "uncertain", new Date().toISOString(), reconciled.effect) : settleHostedProviderReconciliation(database, held, "completed", new Date().toISOString(), reconciled.effect, output);
      },
      forProject: (id) => ownerFor(id),
      availableHere: here,
      readsOnly: (attachmentId) => deviceReadsOnly(database, trustPlaceFor(database, attachmentId).agentId),
      result: async (invocationId, continuationId, attachmentId): Promise<InvocationOutcomeV1> => replayInvocationForAttachment(database, invocationId, continuationId, attachmentId) ?? failed(invocationId, "invalid_request", "this invocation result is not available to this attachment"),
    };
    return owner;
  };
  const owner = ownerFor(undefined);
  runHeldAfterRestart(database, (invocationId, request, pastHold) => {
    const frozen = frozenInvocation(database, invocationId);
    // A Stop during the startup delay can have settled the call. Do not mint a new attempt.
    const row = database.prepare("SELECT parent_invocation_id, child_ordinal FROM invocations WHERE invocation_id = ? AND lifecycle_state = 'accepted'").get(invocationId);
    if (!frozen || !row) return Promise.resolve(failed(invocationId, "dispatch_failed", "Connect could not resume this call."));
    if (typeof row.parent_invocation_id === "string" && typeof row.child_ordinal === "number") conductorInvocationLineage.set(lineageKey(request), { parentInvocationId: row.parent_invocation_id, childOrdinal: row.child_ordinal });
    replaying.add(request);
    if (pastHold) afterHold.add(request);
    return ownerFor(frozenProject(frozen.policy_context)).invoke(request);
  }, closing);
  return owner;
};
