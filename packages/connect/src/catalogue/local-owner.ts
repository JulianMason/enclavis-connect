import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ContractJsonObjectV1, ToolkitCapabilityV1 } from "../contracts/types.js";
import type { Catalogue } from "./index.js";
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
import { heldCallOutcome, holdThenRun, runHeldAfterRestart, SEND_HOLD_MS } from "./held-calls.js";
import { codeModeRefusal, codeSurfaceOn, counted, runningLimitRefusal, trustedSourcePolicy } from "./trust-gates.js";
import { scheduledCalls, trustAmount, trustOn, trustPlaceFor } from "../internal/trust/trust-settings.js";
import { approvalRemembered } from "../internal/persistence/approval-rule-store.js";
import { HARNESS_DETACHED, toolScopeRefusal } from "../internal/persistence/tool-scope-store.js";
import { RUN_INPUT_BYTES, TOOL_INPUT_BYTES, beginInvocation, cancelInvocationApproval, expireApprovals, openApprovalRequests, claimInvocation, refusedInvocationApproval, frozenConductorChildInvocation, frozenInvocation, hasAgentCardCartReceipt, hostedProviderReconciliationInvocation, listPendingInvocationApprovals, pauseConductorInvocationForApproval, pendingConductorChildInvocation, rejectInvocationForPolicyChange, rejectPendingForAttachmentRelease, replayInvocation, recordUpstreamWait, replayInvocationForAttachment, requestInvocationApproval, resolveInvocationApproval, resolvePendingConductorChild, settleHostedProviderReconciliation, settleInvocation } from "../internal/persistence/invocation-store.js";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import { needsConnectionSecret, readConnectionSecret } from "../internal/credentials/connection-secret.js";
import { isClientCredentialsAccountLabel, isOAuthAccountLabel, oauthDeliveryAudience } from "../internal/credentials/oauth-audience.js";
import type { OAuthOperations } from "../internal/credentials/oauth-operations.js";
import { createMcpProtocolAdapter, createProtocolRegistry, type ProtocolRegistry } from "../internal/protocols/registry.js";
import type { ToolCallChannel } from "../internal/upstream/mcp-client.js";
import type { CredentialEgress } from "../internal/upstream/credential-egress.js";
import { withCall } from "../internal/upstream/call-trace.js";
import { isBrowseSource } from "../internal/upstream/browse-pin.js";
import { codeModeEgress } from "./code-mode-egress.js";
import { locateTool, missingText, toolPath } from "./tool-path.js";
import { addressText, asRecord, compactSearchSummary, conductorAddress, conductorInvocationName, digest, failed, notReady, nextAttempt, ordered, removedUnder, sourceOff, sourceRemoved, storedInlineOutput, TOOLKIT_BLOCKS } from "./local-owner-parts.js";
import { builtToolUnavailable, proposalFrom, proposeBuiltTool, runBuiltTool, saveBuiltTool, sendsHeld, withTrial, type HttpGate } from "./built-tools.js";
import { toolFiles, toolSkills } from "./built-tool-folder.js";
import { markTrial, trialFor } from "../internal/persistence/trial-store.js";
import { proposeSchedule } from "./schedules.js";
import { harnessEvents } from "./event-subscriptions.js";
import { isBuiltToolsConnection } from "../internal/persistence/built-tool-store.js";
import { canonicalJson } from "../internal/canonical-json.js";
import type { ArtifactStore } from "../internal/artifacts/local-owner.js";
import { policyForToolRecipe, requiredCapabilityForToolRecipe, type ToolPolicy } from "../internal/catalogue/tool-policy.js";
import { validateApprovalResume } from "../contracts/validation.js";
import { currentToolkit } from "../toolkits/local-owner.js";
import { isMoreRestrictive, resolveToolkitPolicy } from "../toolkits/policy.js";
import { CODE_RUNNER_UNAVAILABLE, loadConductorRuntime } from "../internal/conductor/conductor-runtime-loader.js";
import { hostedProviderSettlement } from "../connections/hosted-provider-effect.js";
import { checkAlone, checkToolSource } from "../connections/tool-source-maintenance.js";
import type { PolicyExplanationFailureReasonV1, PolicyExplanationQueryV1, PolicyExplanationV1 } from "./policy-explanation.js";
import { cursorPayload, cursorSignature, decodeConductorResourceAddress, decodeConductorSearchQuery, parseCursor, parsedSchema, prepareInput, type MutableSearchQueryV1 } from "./catalogue-input.js";
import { hostedProjection, hostedProjectionReceipt, isHostedProjectionReceipt, parseHostedProjectionReceipt, type ConductorHostedProjectionReceiptV1, type HostedProjectionV1 } from "./hosted-projection.js";
import { frozenAttachmentBound, frozenPolicyAction, frozenPolicyDigest, noToolkitPolicyContext, policyContext, type AttachmentPolicyV1 } from "./frozen-policy.js";

/**
 * What the owner's connected upstreams offer, read from the database.
 *
 * Reading is answered from the database alone. The catalogue is what each
 * source said when it was connected, so a source that is slow or offline does
 * not slow down a page the owner is reading. Calling a tool is the one thing
 * here that reaches out, and it re-reads the catalogue first.
 */
export interface LocalCatalogueOptions {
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
  readonly connectTool?: (attachmentId: string, input: unknown, budgetMs: number) => Promise<unknown>;
}

/** The largest answer this build can hand back whole, as canonical JSON. */
const maximumInlineBytes = 256 * 1024;
const maximumRequestIdLength = 128;
const maximumConductorOutputBytes = maximumInlineBytes;
/** A small fixed page makes an attached agent's catalogue reads predictable. */
const searchPageSize = 50;

type ConductorRuntime = typeof import("@enclavis/connect-sdk/conductor");
const loadConductor = (): Promise<ConductorRuntime> => loadConductorRuntime();
export const createLocalCatalogue = ({ database, credentials, tools, protocolRegistry, artifacts, oauth, egress, toolPolicy = policyForToolRecipe, authorityCatalogue, connectTool }: LocalCatalogueOptions): Catalogue => {
  const protocols = protocolRegistry ?? createProtocolRegistry({ mcp: createMcpProtocolAdapter(undefined, tools) });
  // A cursor is a read capability for one exact query/revision. It contains no
  // secret itself, and becomes invalid across a daemon restart when this
  // short-lived signer changes; the caller then has to read the new revision.
  const cursorKey = randomBytes(32);
const allItems = (kind: SearchQueryV1["resourceKind"], availableTools = listCatalogueTools(database)): readonly ResourceSummaryV1[] => [
    ...(kind === "tool" ? [] : listCatalogueModels(database).map(catalogueModelSummary)),
    ...(kind === "model" ? [] : availableTools.map(catalogueToolSummary)),
  ];
  const toolIdentity = (address: Pick<ResourceAddressV1, "connectionId" | "connectionGeneration" | "operationKey">): string =>
    `${address.connectionId}\u0000${address.connectionGeneration}\u0000${address.operationKey}`;
  const policiesFor = (availableTools: readonly CatalogueToolRow[]): ReadonlyMap<string, ToolPolicy> => new Map(availableTools.map((tool) => [toolIdentity(tool), toolPolicy(tool.deliveryRecipe)]));
  const capabilitiesFor = (availableTools: readonly CatalogueToolRow[]): ReadonlyMap<string, ToolkitCapabilityV1> => new Map(availableTools.flatMap((tool) => { const capability = requiredCapabilityForToolRecipe(tool.deliveryRecipe); return capability === undefined ? [] : [[toolIdentity(tool), capability] as const]; }));
  const policyForAttachment = (attachmentId: string | undefined, address: ResourceAddressV1, source: ToolPolicy, requiredCapability?: ToolkitCapabilityV1): AttachmentPolicyV1 => {
    const withoutToolkit = (attachmentBound: boolean): AttachmentPolicyV1 => ({ action: requiredCapability === undefined ? source : "block", context: policyContext({ schema: "InvocationPolicyContextV1", version: "no_toolkit", action: requiredCapability === undefined ? source : "block", sourceMinimum: source, attachmentBound }) });
    if (attachmentId === undefined) return withoutToolkit(false);
    const attachment = findAttachedById(database, attachmentId);
    const toolkit = attachment === undefined ? undefined : currentToolkit(database, attachment.toolkitId);
    if (attachment === undefined) return withoutToolkit(false);
    if (toolkit === undefined) return { action: "block", context: policyContext({ schema: "InvocationPolicyContextV1", version: "toolkit", action: "block", sourceMinimum: source, toolkitId: attachment.toolkitId }) };
    const resolved = resolveToolkitPolicy(toolkit, address, source, requiredCapability);
    return { action: resolved.action, context: policyContext({ schema: "InvocationPolicyContextV1", version: "toolkit", action: resolved.action, sourceMinimum: source, toolkitId: resolved.toolkitId, toolkitGeneration: resolved.toolkitGeneration, ...(resolved.matchedRuleId === undefined ? {} : { matchedRuleId: resolved.matchedRuleId }) }) };
  };
  // A source that stopped answering may be back: a call to it checks it once before the call is refused.
  const checkOnce = (source: ToolConnectionRow): Promise<void> => checkAlone(database, source.connectionId, () => checkToolSource({ database, credentials, protocols, artifacts }, source)).then(() => undefined, () => undefined);
  // Direct HTTP through a connection counts as one of its tools named "http", for scope and Toolkit rules; a built tool that changes something counts as a send.
  const httpGate: HttpGate = (attachmentId, reads) => (connection) => {
    if (!connection.enabled) return sourceOff(connection.label);
    const removed = removedUnder(database, connection);
    if (removed !== undefined) return sourceRemoved(removed);
    const address: ResourceAddressV1 = { schema: "ResourceAddressV1", authorityId: "local", connectionId: connection.connectionId, connectionGeneration: connection.generation, resourceKind: "tool", operationKey: "http" };
    return policyForAttachment(attachmentId, address, reads ? "allow" : "require_approval").action === "block" ? TOOLKIT_BLOCKS : toolScopeRefusal(database, attachmentId, address, reads);
  };
  const sourcePolicyFor = (address: ResourceAddressV1, policies?: ReadonlyMap<string, ToolPolicy>): ToolPolicy => policies?.get(toolIdentity(address)) ?? toolPolicy(undefined);
  const requiredCapabilityFor = (address: ResourceAddressV1, capabilities?: ReadonlyMap<string, ToolkitCapabilityV1>): ToolkitCapabilityV1 | undefined => capabilities?.get(toolIdentity(address));
  const visibleToAttachment = (attachmentId: string | undefined, address: ResourceAddressV1, policies?: ReadonlyMap<string, ToolPolicy>, capabilities?: ReadonlyMap<string, ToolkitCapabilityV1>, standing = false): boolean => address.resourceKind !== "tool" || (policyForAttachment(attachmentId, address, sourcePolicyFor(address, policies), requiredCapabilityFor(address, capabilities)).action !== "block" && toolScopeRefusal(database, attachmentId, address, sourcePolicyFor(address, policies) === "allow", undefined, standing) === undefined);

  /** Private lineage cannot be forged by a request arriving through MCP. */
  /* Calls whose hold ended in an earlier run of Connect; they run now without a second hold. */
  const afterHold = new Set<string>();
  const conductorInvocationLineage = new Map<string, { readonly parentInvocationId: string; readonly childOrdinal: number }>(); const lineageKey = (request: InvocationRequestV1): string => `${request.attachmentId}\u0000${request.clientRequestId}`;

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
      const input = given.input ?? {};
      const canonicalInput = canonicalJson(input);
      const inputDigest = canonicalInput === undefined ? "" : digest(canonicalInput);
      // A call that ended before it ran with no answer from the person answers nothing later: the same call asks again.
      const { request, invocationId } = nextAttempt(database, given, inputDigest);
      if (request.schema !== "InvocationRequestV1" || typeof request.clientRequestId !== "string" || request.clientRequestId.length === 0 || request.clientRequestId.length > maximumRequestIdLength || typeof request.attachmentId !== "string" || request.attachmentId.length === 0) {
        return failed(invocationId, "invalid_request", "the call did not name who is asking");
      }
      if (canonicalInput === undefined) return failed(invocationId, "invalid_request", "the call carried input this product cannot write as JSON");
      if (Buffer.byteLength(canonicalInput) > (scheduledCalls.has(given.clientRequestId) ? RUN_INPUT_BYTES : TOOL_INPUT_BYTES)) return failed(invocationId, "invalid_request", "the call carried more than this build can hold for a safe resume");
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
      const scheduleId = scheduledCalls.get(given.clientRequestId);
      scheduledCalls.delete(given.clientRequestId);
      const place = trustPlaceFor(database, request.attachmentId, scheduleId === undefined ? {} : { scheduleId });
      const recipe = availableTools.find((row) => row.connectionId === address.connectionId && row.connectionGeneration === address.connectionGeneration && row.operationKey === address.operationKey)?.deliveryRecipe;
      const policy = policyForAttachment(request.attachmentId, address, trustedSourcePolicy(database, sourcePolicyFor(address, policies), recipe, place), requiredCapabilityFor(address, capabilities));
      const lineage = conductorInvocationLineage.get(lineageKey(request));
      const started = beginInvocation(database, { invocationId, request, resourceAddress, inputDigest, requestInline: canonicalInput, policyContext: policy.context, ...(lineage === undefined ? {} : lineage) }, new Date().toISOString());
      conductorInvocationLineage.delete(lineageKey(request));
      if (started.status === "conflict") return failed(invocationId, "invalid_request", "this client request id was already used for different work");
      if (started.status === "replay") return started.outcome;
      if (trial !== undefined) markTrial(database, given.clientRequestId, invocationId);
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
      if (connection?.enabled && connection.lifecycleState === "verification_required") { await checkOnce(connection); connection = sourceOf(); }
      if (connection === undefined || connection.lifecycleState !== "connected" || connection.revision > request.catalogueRevision) return finish(failed(invocationId, "stale_address", notReady(connection, request.catalogueRevision)));
      if (!connection.enabled) return finish(failed(invocationId, "permission_denied", sourceOff(connection.label)));
      const removed = removedUnder(database, connection);
      if (removed !== undefined) return finish(failed(invocationId, "permission_denied", sourceRemoved(removed)));
      const offered = availableTools.find((row) => row.connectionId === address.connectionId && row.connectionGeneration === address.connectionGeneration && row.operationKey === address.operationKey);
      if (offered === undefined) return finish(failed(invocationId, "stale_address", "this tool is not in the current catalogue"));
      if (policy.action === "block") return finish(failed(invocationId, "permission_denied", TOOLKIT_BLOCKS));
      const codeMode = lineage === undefined ? undefined : codeModeRefusal(database, place, policyForToolRecipe(offered.deliveryRecipe) === "allow");
      if (codeMode !== undefined) return finish(failed(invocationId, "permission_denied", codeMode));
      const outOfScope = toolScopeRefusal(database, request.attachmentId, address, sourcePolicyFor(address, policies) === "allow", new Date().toISOString());
      if (outOfScope !== undefined) return finish(failed(invocationId, "permission_denied", outOfScope));
      const inputError = prepareInput(input, offered.inputSchema);
      if (inputError !== undefined) return finish(failed(invocationId, "invalid_request", inputError));
      if (connection.source === "https://mcp.agentcard.sh/mcp" && offered.operationKey === "buy") {
        const confirmation = input.confirm;
        const conversation = input.conversation_id;
        const hashes = typeof confirmation === "string" ? [confirmation] : Array.isArray(confirmation) ? confirmation.filter((value): value is string => typeof value === "string") : [];
        if (hashes.length > 0 && (typeof conversation !== "string" || hashes.length !== (Array.isArray(confirmation) ? confirmation.length : 1) || !hashes.every((hash) => hasAgentCardCartReceipt(database, request.attachmentId, connection.connectionId, conversation, hash)))) {
          return finish(failed(invocationId, "invalid_request", "AgentCard confirms only an exact cart hash returned by this attached harness's prior provider conversation."));
        }
      }
      if (policy.action === "require_approval" && !approvalRemembered(database, request.attachmentId, address.connectionId, offered.operationKey, trustAmount(database, "always_allow_lifetime", place))) {
        const approval = requestInvocationApproval(database, invocationId, {
          continuationId: digest(canonicalJson({ schema: "InvocationApprovalV1", invocationId, resourceAddress, inputDigest }) ?? invocationId),
          continuationDigest: digest(canonicalJson({ schema: "InvocationApprovalDigestV1", invocationId, resourceAddress, inputDigest, operationKey: offered.operationKey, policyDigest: frozenPolicyDigest(policy.context) ?? digest(policy.context) }) ?? invocationId),
          prompt: `Allow ${offered.label} from ${connection.label}?`,
        }, new Date().toISOString());
        if (approval.status === "pending") return approval.continuation;
        if (approval.status === "settled") return approval.outcome;
        if (approval.status === "invalid") return finish(failed(invocationId, "dispatch_failed", "Connect could not record this approval"));
      }
      // A send to a connection that holds sends waits for its Undo. Reads never wait, and a tool that does not say it only reads is a send.
      if (!afterHold.delete(invocationId) && (sendsHeld(database, connection, offered.deliveryRecipe) || trustOn(database, "hold_sends", { ...place, connectionId: connection.connectionId })) && policyForToolRecipe(offered.deliveryRecipe) !== "allow" && !await holdThenRun(database, invocationId, isBuiltToolsConnection(connection) ? offered.label : `${offered.label} on ${connection.label}`, trustAmount(database, "hold_time") ?? SEND_HOLD_MS)) return heldCallOutcome(database, invocationId);
      if (!claimInvocation(database, invocationId, new Date().toISOString())) return replayInvocation(database, invocationId) ?? { schema: "InvocationResultV1", status: "effect_unknown", invocationId, reconciliationId: invocationId, reason: "process_crash" };
      const wantsKey = needsConnectionSecret(connection);
      if (isOAuthAccountLabel(connection.accountLabel) && oauth !== undefined && connection.credentialLocator !== undefined) {
        const maintained = await oauth.maintain({ connectionId: connection.connectionId, grantLocator: { kind: "oauth_grant", account: connection.credentialLocator } });
        if (maintained.status === "unavailable") return finish(failed(invocationId, "dispatch_failed", maintained.reason === "refresh_failed" || maintained.reason === "effect_unknown" || maintained.reason === "refresh_in_progress" ? "the provider did not renew the sign in just now; Connect kept it, so try again in a moment" : "the provider ended this sign in, so Connect did not call this tool; sign in again"));
      }
      const secret = await readConnectionSecret(credentials, connection);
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
      const send = async (key: string | undefined) => isBuiltToolsConnection(connection) ? await runBuiltTool({ database, credentials, egress, gate: httpGate, recheck: checkOnce, attachmentId: request.attachmentId, invocationId, recipe: offered.deliveryRecipe, input: contractInput, budgetMs }) : await protocols.invoke(connection.protocol, connection.source, key, address.operationKey, offered.deliveryRecipe, contractInput, budgetMs, oauthDeliveryAudience(connection.accountLabel), { invocationId, connectionId: address.connectionId, connectionGeneration: address.connectionGeneration, deadlineAtMs: budgetMs === undefined ? undefined : Date.now() + budgetMs });
      // A machine to machine sign in the source refused fetches one fresh token and tries once more; a second refusal stands.
      const delivered = await withCall(invocationId, () => counted(place, request.attachmentId, async () => { const first = await send(secret); return first.outcome === "refused" && first.unauthorized === true && isClientCredentialsAccountLabel(connection.accountLabel) && oauth !== undefined && connection.credentialLocator !== undefined && (await oauth.maintain({ connectionId: connection.connectionId, grantLocator: { kind: "oauth_grant", account: connection.credentialLocator }, force: true })).status === "refreshed" ? await send(await readConnectionSecret(credentials, connection)) : first; }));
      recordUpstreamWait(database, invocationId, Date.now() - sentAt);
      const providerEffect = delivered.outcome === "trusted_hosted" ? delivered.effect : undefined;
      const answer = delivered.outcome === "trusted_hosted" ? delivered.answer : delivered;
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
      if (answer.outcome === "refused") return finish(failed(invocationId, "dispatch_failed", answer.message));
      if (answer.outcome === "uncertain") {
        // The request went out and the answer was lost. Saying it failed would
        // invite a second call, and the first one may have already changed
        // something at the source.
        return settleInvocation(database, { schema: "InvocationResultV1", status: "effect_unknown", invocationId, reconciliationId: digest(`reconcile ${invocationId}`), reason: answer.message.includes("in time") ? "provider_timeout" : "connection_lost" }, new Date().toISOString(), providerEffect);
      }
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
    execute: async (request: ConductorRunRequestV1, budgetMs?: number): Promise<InvocationOutcomeV1> => {
      const code = request.code;
      const codeDigest = typeof code === "string" ? digest(code) : "";
      const invocationId = conductorInvocationName(request, codeDigest);
      if (request.schema !== "ConductorRunRequestV1" || typeof request.clientRequestId !== "string" || request.clientRequestId.length === 0 || request.clientRequestId.length > maximumRequestIdLength || typeof request.attachmentId !== "string" || request.attachmentId.length === 0 || typeof code !== "string" || conductorAddress === undefined) {
        return failed(invocationId, "invalid_request", "the program did not name who is asking or contain code");
      }
      const catalogueRevision = currentAuthorityRevision(database);
      const identityRequest = { attachmentId: request.attachmentId, clientRequestId: request.clientRequestId, catalogueRevision };
      if (Buffer.byteLength(code, "utf8") > 64 * 1024) return failed(invocationId, "invalid_request", "the program is larger than the 64 KiB limit");
      const started = beginInvocation(database, { invocationId, request: identityRequest, resourceAddress: conductorAddress, inputDigest: codeDigest, requestInline: code, policyContext: policyContext({ schema: "InvocationPolicyContextV1", version: "no_toolkit", action: "require_approval", sourceMinimum: "require_approval", attachmentBound: findAttachedById(database, request.attachmentId) !== undefined }) }, new Date().toISOString());
      if (started.status === "conflict") return failed(invocationId, "invalid_request", "this client request id was already used for different work");
      const parentStoredOutput = started.status === "replay" ? storedInlineOutput(database, started.outcome) : undefined;
      if (parentStoredOutput?.status === "invalid") return failed(invocationId, "dispatch_failed", "the stored Conductor result is not a canonical JSON receipt");
      const parentReplayReceipt = parentStoredOutput?.status === "valid" ? parseHostedProjectionReceipt(parentStoredOutput.value) : undefined;
      if (parentStoredOutput?.status === "valid" && isHostedProjectionReceipt(parentStoredOutput.value) && parentReplayReceipt === undefined) return failed(invocationId, "dispatch_failed", "the stored hosted projection receipt is invalid");
      if (started.status === "replay" && parentReplayReceipt === undefined) return started.outcome;
      if (parentReplayReceipt !== undefined && (parentReplayReceipt.scope !== "program" || parentReplayReceipt.operation !== "run" || parentReplayReceipt.queryDigest !== codeDigest)) return failed(invocationId, "dispatch_failed", "the stored hosted projection receipt does not match this program");
      if (started.status !== "replay" && !claimInvocation(database, invocationId, new Date().toISOString())) return replayInvocation(database, invocationId) ?? { schema: "InvocationResultV1", status: "effect_unknown", invocationId, reconciliationId: invocationId, reason: "process_crash" };
      const finish = (outcome: InvocationOutcomeV1): InvocationOutcomeV1 => outcome.status === "continuation" ? outcome : settleInvocation(database, outcome, new Date().toISOString());
      const allowedBudgetMs = Math.max(100, Math.min(budgetMs ?? 300_000, 300_000));
      const deadline = Date.now() + allowedBudgetMs;
      const persistHostedProjectionReceipt = (receiptInvocationId: string, scope: ConductorHostedProjectionReceiptV1["scope"], operation: ConductorHostedProjectionReceiptV1["operation"], queryDigest: string, projection: HostedProjectionV1): InvocationOutcomeV1 => {
        const receipt = hostedProjectionReceipt(scope, operation, queryDigest, projection);
        return settleInvocation(database, {
          schema: "InvocationResultV1",
          status: "completed",
          invocationId: receiptInvocationId,
          output: { kind: "inline_json", canonicalJson: receipt, sha256: digest(receipt), mediaType: "application/json", size: Buffer.byteLength(receipt) },
        }, new Date().toISOString());
      };
      let ordinal = 0;
      const nextOrdinal = (): number => { ordinal += 1; return ordinal; };
      const admittedSearchCursors = new Map<string, string>();
      const admittedResources = new Map<string, { readonly projectionDigest: string; readonly catalogueRevision: number }>();
      const admitSearchProjection = (value: unknown): void => {
        const page = asRecord(value);
        if (page?.schema !== "SearchPageV1" || !Array.isArray(page.items) || !Number.isSafeInteger(page.authorityRevision)) return;
        const stablePage: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(page)) if (key !== "authorityRevision" && key !== "nextCursor") stablePage[key] = item;
        const rawCanonical = canonicalJson(page);
        const hosted = rawCanonical === undefined ? undefined : hostedProjection(rawCanonical);
        const canonical = hosted === undefined
          ? canonicalJson(stablePage)
          : canonicalJson({ schema: "ConductorHostedSearchAdmissionV1", stableProjection: hosted.stableProjection, contentDigest: hosted.contentDigest });
        if (canonical === undefined) return;
        const projectionDigest = digest(canonical);
        if (typeof page.nextCursor === "string" && page.nextCursor.length > 0) admittedSearchCursors.set(page.nextCursor, projectionDigest);
        for (const item of page.items) {
          const address = decodeConductorResourceAddress(asRecord(asRecord(item)?.address));
          const addressCanonical = address === undefined ? undefined : canonicalJson(address);
          if (addressCanonical !== undefined) admittedResources.set(addressCanonical, { projectionDigest, catalogueRevision: Number(page.authorityRevision) });
        }
      };
      const admittedResource = (address: ResourceAddressV1, catalogueRevision: number): { readonly projectionDigest: string; readonly addressDigest: string } => {
        const canonical = canonicalJson(address);
        if (canonical === undefined) throw new Error("resource address cannot be represented as JSON");
        const admitted = admittedResources.get(canonical);
        if (admitted === undefined || admitted.catalogueRevision !== catalogueRevision) throw new Error("resource was not admitted by this program's current catalogue page");
        return { projectionDigest: admitted.projectionDigest, addressDigest: digest(canonical) };
      };
      /** Read callbacks also have a durable identity, so a resumed program sees
       * the exact same callback sequence before it reaches an effectful invoke. */
      const replayCallback = (outcome: InvocationOutcomeV1): unknown => {
        if (outcome.status !== "completed" || outcome.output.kind !== "inline_json") return outcome;
        try { return JSON.parse(outcome.output.canonicalJson) as unknown; } catch { return outcome; }
      };
      const readCallback = async (operation: "search" | "describe" | "tool", input: unknown, callback: () => Promise<unknown>): Promise<unknown> => {
        const childOrdinal = nextOrdinal();
        const canonicalInput = canonicalJson(input);
        if (canonicalInput === undefined) throw new Error(`${operation} input cannot be represented as JSON`);
        const inputDigest = digest(canonicalInput);
        const callbackAddress = canonicalJson({ schema: "ConductorCallbackAddressV1", authorityId: "local", operationKey: operation });
        if (callbackAddress === undefined) throw new Error("code callback address cannot be represented");
        const childInvocationId = digest([invocationId, String(childOrdinal), operation, inputDigest].join(" "));
        const childRequest = { attachmentId: request.attachmentId, clientRequestId: `code-${invocationId}-${childOrdinal}`, catalogueRevision };
        const returned = (value: unknown): unknown => { if (operation === "search") admitSearchProjection(value); return value; };
        const startedChild = beginInvocation(database, { invocationId: childInvocationId, request: childRequest, resourceAddress: callbackAddress, inputDigest, requestInline: canonicalInput, policyContext: noToolkitPolicyContext, parentInvocationId: invocationId, childOrdinal }, new Date().toISOString());
        if (startedChild.status === "conflict") throw new Error(`${operation} callback identity conflicts with prior work`);
        if (startedChild.status === "replay") {
          const stored = storedInlineOutput(database, startedChild.outcome);
          if (stored.status === "invalid") throw new Error(`${operation} callback stored a non-canonical JSON result`);
          const replayed = stored.status === "valid" ? stored.value : replayCallback(startedChild.outcome);
          const receipt = parseHostedProjectionReceipt(replayed);
          if (isHostedProjectionReceipt(replayed) && receipt === undefined) throw new Error(`${operation} callback stored an invalid hosted projection receipt`);
          if (receipt === undefined) return returned(replayed);
          if (receipt.scope !== "callback" || receipt.operation !== operation || receipt.queryDigest !== inputDigest) throw new Error(`${operation} callback receipt does not match its durable identity`);
          const value = await callback();
          const canonical = canonicalJson(value);
          const projection = canonical === undefined ? undefined : hostedProjection(canonical);
          if (projection === undefined || projection.contentDigest !== receipt.contentDigest || projection.stableCanonical !== canonicalJson(receipt.stableProjection)) throw new Error(`${operation} hosted projection changed while this program was paused`);
          return returned(value);
        }
        if (!claimInvocation(database, childInvocationId, new Date().toISOString())) return returned(replayCallback(replayInvocation(database, childInvocationId) ?? { schema: "InvocationResultV1", status: "effect_unknown", invocationId: childInvocationId, reconciliationId: childInvocationId, reason: "process_crash" }));
        try {
          const value = await callback();
          const canonical = canonicalJson(value);
          if (canonical === undefined || Buffer.byteLength(canonical) > maximumInlineBytes) throw new Error(`${operation} result cannot be represented inline`);
          const projection = hostedProjection(canonical);
          if (projection !== undefined && operation !== "tool") {
            const persisted = persistHostedProjectionReceipt(childInvocationId, "callback", operation, inputDigest, projection);
            return persisted.status === "completed" ? returned(value) : returned(replayCallback(persisted));
          }
          return returned(replayCallback(settleInvocation(database, { schema: "InvocationResultV1", status: "completed", invocationId: childInvocationId, output: { kind: "inline_json", canonicalJson: canonical, sha256: digest(canonical), mediaType: "application/json", size: Buffer.byteLength(canonical) } }, new Date().toISOString())));
        } catch (error) {
          const message = `${operation} callback failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 2_048);
          return replayCallback(settleInvocation(database, failed(childInvocationId, "dispatch_failed", message), new Date().toISOString()));
        }
      };
      // A tool outside this harness's scope fails inside the program with the same sentence a direct call gets, so the harness knows not to retry it.
      let refusal: string | undefined;
      const refuseOutsideScope = (address: ResourceAddressV1): void => {
        refusal = toolScopeRefusal(database, request.attachmentId, address, sourcePolicyFor(address, policiesFor(listCatalogueTools(database))) === "allow");
        if (refusal !== undefined) throw Object.assign(new Error(refusal), { name: "ConnectRefusal" });
      };
      // A path, or an address without its revision, resolves now; an address with a revision must come from this program's own search page.
      const located = async (called: Record<string, unknown> | undefined, verb: string): Promise<{ readonly address: ResourceAddressV1; readonly catalogueRevision: number; readonly identity: Record<string, string> }> => {
        const address = decodeConductorResourceAddress(asRecord(called?.address));
        const path = typeof called?.path === "string" && called.path.length > 0 ? called.path : undefined;
        if (address !== undefined && Number.isSafeInteger(called?.catalogueRevision)) {
          refuseOutsideScope(address);
          const admitted = admittedResource(address, Number(called!.catalogueRevision));
          return { address, catalogueRevision: Number(called!.catalogueRevision), identity: { addressDigest: admitted.addressDigest, projectionDigest: admitted.projectionDigest } };
        }
        const wanted = path ?? address;
        const catalogue = authorityCatalogue?.() ?? owner;
        if (wanted === undefined || catalogue.locate === undefined) throw new Error(`${verb} needs a tool path, or an address from search`);
        const found = await catalogue.locate(wanted, request.attachmentId);
        if (found.status === "missing") throw Object.assign(new Error(missingText(found)), { name: "ConnectRefusal" });
        refuseOutsideScope(found.address);
        return { address: found.address, catalogueRevision: found.catalogueRevision, identity: { target: path ?? digest(canonicalJson(found.address) ?? "") } };
      };
      const conductorRuntime = await loadConductor().catch(() => undefined);
      if (conductorRuntime === undefined) return parentReplayReceipt === undefined ? finish(failed(invocationId, "dispatch_failed", CODE_RUNNER_UNAVAILABLE)) : failed(invocationId, "dispatch_failed", CODE_RUNNER_UNAVAILABLE);
      const { runConductor } = conductorRuntime;
      const http = egress === undefined ? {} : codeModeEgress({ database, credentials, egress, runId: invocationId, deadlineAtMs: deadline, gate: httpGate(request.attachmentId, true), recheck: checkOnce });
      const result = await runConductor({ code, timeoutMs: allowedBudgetMs, maxOutputBytes: maximumConductorOutputBytes }, {
        ...http,
        propose: async (input) => proposeBuiltTool(database, proposalFrom(request.attachmentId, input), httpGate),
        proposeSchedule: async (input) => proposeSchedule(database, request.attachmentId, input),
        // Connect's own tools, for a harness that sees only the code surface. Kept like a read, so a resumed program gets the first answer.
        ...(connectTool === undefined || !codeSurfaceOn(database, trustPlaceFor(database, request.attachmentId)) ? {} : { tool: async (input: unknown) => readCallback("tool", { schema: "ConductorToolCallbackIdentityV1", call: input ?? null }, () => connectTool(request.attachmentId, input, Math.max(1, deadline - Date.now()))) }),
        search: async (input) => {
          const record = asRecord(input);
          const query = decodeConductorSearchQuery(record);
          if (query === undefined) throw new Error("search input is invalid");
          const canonicalQuery: MutableSearchQueryV1 = { attachmentId: request.attachmentId };
          if (query.text !== undefined) canonicalQuery.text = query.text;
          if (query.resourceKind !== undefined) canonicalQuery.resourceKind = query.resourceKind;
          if (query.sourceLabel !== undefined && query.sourceLabel.trim().length > 0) canonicalQuery.sourceLabel = query.sourceLabel;
          const identityQuery: Record<string, unknown> = { schema: "ConductorSearchCallbackIdentityV1", attachmentId: request.attachmentId };
          if (canonicalQuery.text !== undefined) identityQuery.text = canonicalQuery.text;
          if (canonicalQuery.resourceKind !== undefined) identityQuery.resourceKind = canonicalQuery.resourceKind;
          if (canonicalQuery.sourceLabel !== undefined) identityQuery.sourceLabel = canonicalQuery.sourceLabel;
          if (query.cursor !== undefined && query.cursor !== "") {
            const projectionDigest = admittedSearchCursors.get(query.cursor);
            if (projectionDigest === undefined) throw new Error("search cursor was not issued by this program's current catalogue page");
            canonicalQuery.cursor = query.cursor;
            identityQuery.cursorProjectionDigest = projectionDigest;
          }
          return readCallback("search", identityQuery, () => (authorityCatalogue?.() ?? owner).search(canonicalQuery));
        },
        describe: async (input) => {
          const { address, catalogueRevision, identity } = await located(asRecord(input), "describe");
          return readCallback("describe", { schema: "ConductorDescribeCallbackIdentityV1", ...identity }, () => (authorityCatalogue?.() ?? owner).describe(address, catalogueRevision, request.attachmentId));
        },
        invoke: async (input) => {
          const childOrdinal = nextOrdinal();
          const called = asRecord(input);
          const childInput = called?.input === undefined ? {} : asRecord(called.input);
          if (childInput === undefined) throw new Error("invoke needs object input");
          const { address, catalogueRevision: revision } = await located(called, "invoke");
          const notBuilt = builtToolUnavailable(database, address.connectionId, address.operationKey);
          if (notBuilt !== undefined) throw Object.assign(new Error(notBuilt), { name: "ConnectRefusal" });
          const child: InvocationRequestV1 = {
            schema: "InvocationRequestV1",
            clientRequestId: `code-${invocationId}-${childOrdinal}`,
            attachmentId: request.attachmentId,
            address,
            catalogueRevision: revision,
            input: childInput,
          };
          const frozenChild = address.authorityId === "local" ? frozenConductorChildInvocation(database, invocationId, childOrdinal) : undefined;
          const admittedChild = frozenChild === undefined ? child : { ...child, catalogueRevision: frozenChild.catalogue_revision };
          conductorInvocationLineage.set(lineageKey(admittedChild), { parentInvocationId: invocationId, childOrdinal });
          try {
            return await (frozenChild === undefined ? (authorityCatalogue?.() ?? owner) : owner).invoke(admittedChild, Math.max(1, deadline - Date.now()));
          } finally { conductorInvocationLineage.delete(lineageKey(admittedChild)); }
        },
      });
      egress?.end(invocationId);
      if (result.status === "continuation") {
        if (parentReplayReceipt !== undefined) return failed(invocationId, "dispatch_failed", "the stored hosted projection did not replay to the same completed program");
        const paused = pauseConductorInvocationForApproval(database, invocationId, {
          continuationId: digest(canonicalJson({ schema: "ConductorApprovalV1", invocationId, childInvocationId: result.continuation.invocationId, childContinuationId: result.continuation.continuationId }) ?? invocationId),
          continuationDigest: digest(canonicalJson({ schema: "ConductorApprovalDigestV1", invocationId, childDecisionDigest: result.continuation.decisionDigest }) ?? invocationId),
          prompt: result.continuation.prompt,
        }, new Date().toISOString());
        return paused.status === "pending" ? paused.continuation : finish(failed(invocationId, "dispatch_failed", "Connect could not pause this program for owner approval"));
      }
      if (result.status === "failed" && refusal !== undefined && result.message === refusal && parentReplayReceipt === undefined) return finish(failed(invocationId, "permission_denied", refusal));
      if (result.status === "failed") return parentReplayReceipt === undefined ? finish(failed(invocationId, "dispatch_failed", `Conductor program failed: ${result.message}`)) : failed(invocationId, "dispatch_failed", `Conductor program replay failed: ${result.message}`);
      const canonical = canonicalJson(result.value);
      if (canonical === undefined) return parentReplayReceipt === undefined ? finish(failed(invocationId, "dispatch_failed", "code returned a value this product cannot write as JSON")) : failed(invocationId, "dispatch_failed", "the hosted projection replay returned a value this product cannot write as JSON");
      const size = Buffer.byteLength(canonical);
      const projection = hostedProjection(canonical);
      if (parentReplayReceipt !== undefined) {
        if (size > maximumInlineBytes || projection === undefined || projection.contentDigest !== parentReplayReceipt.contentDigest || projection.stableCanonical !== canonicalJson(parentReplayReceipt.stableProjection)) return failed(invocationId, "dispatch_failed", "the hosted projection changed while this completed program was replayed");
        return { schema: "InvocationResultV1", status: "completed", invocationId, output: { kind: "inline_json", canonicalJson: canonical, sha256: digest(canonical), mediaType: "application/json", size } };
      }
      if (projection !== undefined) {
        if (size > maximumInlineBytes) return finish(failed(invocationId, "dispatch_failed", "code returned a hosted catalogue projection larger than this build can return whole"));
        const persisted = persistHostedProjectionReceipt(invocationId, "program", "run", codeDigest, projection);
        return persisted.status === "completed"
          ? { schema: "InvocationResultV1", status: "completed", invocationId, output: { kind: "inline_json", canonicalJson: canonical, sha256: digest(canonical), mediaType: "application/json", size } }
          : persisted;
      }
      if (size > maximumInlineBytes) {
        if (artifacts === undefined) return finish(failed(invocationId, "dispatch_failed", "code returned more than this build can return whole; the artifact owner is unavailable"));
        return finish({ schema: "InvocationResultV1", status: "completed", invocationId, output: artifacts.putJson(canonical, new Date().toISOString()) });
      }
      return finish({ schema: "InvocationResultV1", status: "completed", invocationId, output: { kind: "inline_json", canonicalJson: canonical, sha256: digest(canonical), mediaType: "application/json", size } });
    },
    propose: async (request) => proposeBuiltTool(database, request, httpGate),
    toolFiles: async (_attachmentId, input) => toolFiles(database, input),
    toolSkills: async (attachmentId, name) => toolSkills(database, attachmentId, name),
    saveTool: async (attachmentId, input) => saveBuiltTool(database, attachmentId, input, httpGate),
    proposeSchedule: async (attachmentId, request) => proposeSchedule(database, attachmentId, request),
    events: async (attachmentId, ask) => harnessEvents(database, credentials, attachmentId, ask),
    resume: async (request: ResumeRequestV1): Promise<InvocationOutcomeV1> => {
      if (request.schema !== "ResumeRequestV1" || !/^[0-9a-f]{64}$/.test(request.invocationId) || !/^[0-9a-f]{64}$/.test(request.continuationId) || !validateApprovalResume(request.completion, request.invocationId, request.continuationId)) {
        return failed(request.invocationId, "invalid_request", "the approval decision did not match this invocation");
      }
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
      const currentTools = listCatalogueTools(database);
      const currentPolicies = policiesFor(currentTools);
      const currentCapabilities = capabilitiesFor(currentTools);
      if (request.completion.decision === "approve" && frozen !== undefined && record?.schema === "ResourceAddressV1") {
        const previous = frozenPolicyAction(frozen.policy_context);
        const current = policyForAttachment(frozen.attachment_id, record as unknown as ResourceAddressV1, sourcePolicyFor(record as unknown as ResourceAddressV1, currentPolicies), requiredCapabilityFor(record as unknown as ResourceAddressV1, currentCapabilities)).action;
        if (previous !== undefined && isMoreRestrictive(current, previous)) return rejectInvocationForPolicyChange(database, { invocationId: request.invocationId, continuationId: request.continuationId }, new Date().toISOString()) ?? failed(request.invocationId, "invalid_request", "this invocation is not awaiting that approval");
      }
      if (request.completion.decision === "approve" && parentIsConductor) {
        const child = pendingConductorChildInvocation(database, request.invocationId);
        let childAddress: unknown;
        try { childAddress = child === undefined ? undefined : JSON.parse(child.resource_address) as unknown; } catch { return failed(request.invocationId, "dispatch_failed", "Connect cannot resume a program with an unreadable child address"); }
        const childRecord = asRecord(childAddress);
        const previous = child === undefined ? undefined : frozenPolicyAction(child.policy_context);
        if (child !== undefined && child.continuation_id !== null && childRecord?.schema === "ResourceAddressV1" && previous !== undefined) {
          const current = policyForAttachment(child.attachment_id, childRecord as unknown as ResourceAddressV1, sourcePolicyFor(childRecord as unknown as ResourceAddressV1, currentPolicies), requiredCapabilityFor(childRecord as unknown as ResourceAddressV1, currentCapabilities)).action;
          if (isMoreRestrictive(current, previous)) {
            rejectInvocationForPolicyChange(database, { invocationId: child.invocation_id, continuationId: child.continuation_id }, new Date().toISOString());
            return rejectInvocationForPolicyChange(database, { invocationId: request.invocationId, continuationId: request.continuationId }, new Date().toISOString()) ?? failed(request.invocationId, "invalid_request", "this invocation is not awaiting that approval");
          }
        }
      }
      const resolved = resolveInvocationApproval(database, { invocationId: request.invocationId, continuationId: request.continuationId, decision: request.completion.decision }, new Date().toISOString());
      if (resolved.status === "settled") {
        if (parentIsConductor) resolvePendingConductorChild(database, request.invocationId, "deny", new Date().toISOString());
        return resolved.outcome;
      }
      if (resolved.status !== "approved") return failed(request.invocationId, "invalid_request", "this invocation is not awaiting that approval");
      if (frozen?.request_inline === null || frozen === undefined) return failed(request.invocationId, "dispatch_failed", "Connect cannot resume an invocation whose input was not frozen");
      if (record?.schema === "ConductorAddressV1") {
        if (resolvePendingConductorChild(database, request.invocationId, "approve", new Date().toISOString()).status !== "approved") return failed(request.invocationId, "dispatch_failed", "Connect could not resume this program's approved tool call");
        return owner.execute({ schema: "ConductorRunRequestV1", clientRequestId: frozen.client_request_id, attachmentId: frozen.attachment_id, code: frozen.request_inline });
      }
      const input = asRecord((() => { try { return JSON.parse(frozen.request_inline) as unknown; } catch { return undefined; } })());
      if (record?.schema !== "ResourceAddressV1" || input === undefined) return failed(request.invocationId, "dispatch_failed", "Connect cannot resume an invocation with unreadable frozen input");
      return owner.invoke({ schema: "InvocationRequestV1", clientRequestId: frozen.client_request_id, attachmentId: frozen.attachment_id, address: record as unknown as ResourceAddressV1, catalogueRevision: frozen.catalogue_revision, input });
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
    result: async (invocationId, continuationId, attachmentId): Promise<InvocationOutcomeV1> => replayInvocationForAttachment(database, invocationId, continuationId, attachmentId) ?? failed(invocationId, "invalid_request", "this invocation result is not available to this attachment"),
  };
  runHeldAfterRestart(database, (invocationId, request, pastHold) => { if (pastHold) afterHold.add(invocationId); return owner.invoke(request); });
  return owner;
};
