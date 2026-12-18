import type { DatabaseSync } from "node:sqlite";
import type { ConductorRunRequestV1, InvocationOutcomeV1, InvocationRequestV1, ResourceAddressV1 } from "../contracts/types.js";
import type { Catalogue } from "./index.js";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import type { CredentialEgress } from "../internal/upstream/credential-egress.js";
import type { ArtifactStore } from "../internal/artifacts/local-owner.js";
import type { ToolConnectionRow } from "../internal/persistence/tool-connection-store.js";
import { findAttachedById } from "../internal/persistence/attachment-store.js";
import { currentAuthorityRevision } from "../internal/persistence/authority-revision.js";
import { toolScopeRefusal } from "../internal/persistence/tool-scope-store.js";
import { RUN_INPUT_BYTES, answerHeld, beginInvocation, claimInvocation, frozenConductorChildInvocation, holdAnswer, pauseConductorInvocationForApproval, replayInvocation, settleInvocation } from "../internal/persistence/invocation-store.js";
import { scheduledCalls, trustPlaceFor } from "../internal/trust/trust-settings.js";
import { admitScheduleRun, scheduleWithdrawn, scriptToolsOf } from "../internal/persistence/schedule-store.js";
import { canonicalJson } from "../internal/canonical-json.js";
import { CODE_RUNNER_UNAVAILABLE, loadConductorRuntime } from "../internal/conductor/conductor-runtime-loader.js";
import { codeSurfaceOn } from "./trust-gates.js";
import { codeModeEgress } from "./code-mode-egress.js";
import { reenter } from "./held-calls.js";
import { missingText } from "./tool-path.js";
import { resolveToolImports } from "./tools-folder.js";
import { asRecord, conductorAddress, conductorInvocationName, digest, failed, maximumInlineBytes, maximumRequestIdLength, storedInlineOutput } from "./local-owner-parts.js";
import { builtToolUnavailable, proposalFrom, proposeBuiltTool, type HttpGate } from "./built-tools.js";
import { endScheduledStage, proposeSchedule, scheduledStage } from "./schedules.js";
import { STOPPED_TEXT } from "../contracts/operation-label.js";
import { decodeConductorResourceAddress, decodeConductorSearchQuery, type MutableSearchQueryV1 } from "./catalogue-input.js";
import { hostedProjection, hostedProjectionReceipt, isHostedProjectionReceipt, parseHostedProjectionReceipt, type ConductorHostedProjectionReceiptV1, type HostedProjectionV1 } from "./hosted-projection.js";
import { noToolkitPolicyContext, policyContext } from "./frozen-policy.js";
import { projectLabel } from "../internal/persistence/project-store.js";
import type { LocalCatalogueOptions } from "./local-owner.js";

/* A code mode program run for the local catalogue. The program is one durable invocation. Each
   read it makes is a durable child, so a resumed program sees the same answers before it reaches
   a call that changes something. Each tool call it makes is a direct call that carries its lineage. */

/** Where a program's tool call came from, kept apart from the request so a request arriving through MCP cannot forge it. */
export type ProgramLineage = Map<string, { readonly parentInvocationId: string; readonly childOrdinal: number }>;
export const lineageKey = (request: InvocationRequestV1): string => `${request.attachmentId}\u0000${request.clientRequestId}`;

/** What a program run needs from the catalogue owner that runs it. */
export interface ProgramOwner {
  readonly closing?: AbortSignal | undefined;
  readonly database: DatabaseSync;
  readonly credentials: CredentialStore;
  readonly artifacts?: ArtifactStore | undefined;
  readonly egress?: CredentialEgress | undefined;
  readonly connectTool?: LocalCatalogueOptions["connectTool"] | undefined;
  /** The catalogue a program reads and calls through: the composed one once composition completes. */
  readonly catalogue: () => Catalogue;
  /** The local owner itself, which a call frozen by an earlier run must reach. */
  readonly local: Catalogue;
  readonly httpGate: HttpGate;
  readonly checkOnce: (source: ToolConnectionRow) => Promise<void>;
  /** Whether a tool only reads, by its source's policy. */
  readonly reads: (address: ResourceAddressV1) => boolean;
  readonly lineage: ProgramLineage;
  /** The project the program's caller was started in, kept on its ledger row so a resumed program runs there again. */
  readonly projectId?: string | undefined;
}

const maximumConductorOutputBytes = maximumInlineBytes;
type ConductorRuntime = typeof import("@enclavis/connect-sdk/conductor");
const loadConductor = (): Promise<ConductorRuntime> => loadConductorRuntime();

export const runProgram = async ({ database, closing, credentials, artifacts, egress, connectTool, catalogue, local, httpGate, checkOnce, reads, lineage, projectId }: ProgramOwner, request: ConductorRunRequestV1, budgetMs?: number): Promise<InvocationOutcomeV1> => {
  const code = request.code;
  const codeDigest = typeof code === "string" ? digest(code) : "";
  const invocationId = conductorInvocationName(request, codeDigest);
  if (request.schema !== "ConductorRunRequestV1" || typeof request.clientRequestId !== "string" || request.clientRequestId.length === 0 || request.clientRequestId.length > maximumRequestIdLength || typeof request.attachmentId !== "string" || request.attachmentId.length === 0 || typeof code !== "string" || conductorAddress === undefined) {
    return failed(invocationId, "invalid_request", "the program did not name who is asking or contain code");
  }
  const script = scriptToolsOf(database, request.clientRequestId, invocationId);
  const saved = script && database.prepare("SELECT catalogue_revision FROM invocations WHERE invocation_id = ?").get(invocationId);
  const catalogueRevision = saved ? Number(saved.catalogue_revision) : currentAuthorityRevision(database);
  const identityRequest = { attachmentId: request.attachmentId, clientRequestId: request.clientRequestId, catalogueRevision };
  if (Buffer.byteLength(code, "utf8") > 64 * 1024) return failed(invocationId, "invalid_request", "the program is larger than the 64 KiB limit. Send a larger file to artifact_create in parts, one part in each program");
  const identity = { invocationId, request: identityRequest, resourceAddress: conductorAddress, inputDigest: codeDigest, requestInline: code, policyContext: policyContext({ schema: "InvocationPolicyContextV1", version: "no_toolkit", action: "require_approval", sourceMinimum: "require_approval", attachmentBound: findAttachedById(database, request.attachmentId) !== undefined, ...(projectId === undefined ? {} : { projectId, projectName: projectLabel(database, projectId) }) }) };
  const started = admitScheduleRun(database, scheduledCalls.get(request)?.runId, invocationId, () => beginInvocation(database, identity, new Date().toISOString()));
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
    // A call is kept whole so a resumed program gets the same answer; the record holds at most 1 MiB.
    if (Buffer.byteLength(canonicalInput) > RUN_INPUT_BYTES) throw Object.assign(new Error("A call from a program may carry at most 1 MiB, so Connect did not make it. Send a larger file to artifact_create in parts."), { name: "ConnectRefusal" });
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
    refusal = toolScopeRefusal(database, request.attachmentId, address, reads(address));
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
    // Use the same catalogue that checked the schedule's paths before launch.
    const reader = script ? local : catalogue();
    if (wanted === undefined || reader.locate === undefined) throw new Error(`${verb} needs a tool path, or an address from search`);
    const found = await reader.locate(wanted, request.attachmentId);
    if (script) closing?.throwIfAborted();
    if (found.status === "missing") throw Object.assign(new Error(missingText(found)), { name: "ConnectRefusal" });
    refuseOutsideScope(found.address);
    return { address: found.address, catalogueRevision: found.catalogueRevision, identity: { target: path ?? digest(canonicalJson(found.address) ?? "") } };
  };
  const conductorRuntime = await loadConductor().catch(() => undefined);
  if (script) closing?.throwIfAborted();
  if (conductorRuntime === undefined) return parentReplayReceipt === undefined ? finish(failed(invocationId, "dispatch_failed", CODE_RUNNER_UNAVAILABLE)) : failed(invocationId, "dispatch_failed", CODE_RUNNER_UNAVAILABLE);
  const { runConductor } = conductorRuntime;
  // Imports of the harness's tools files become catalogue.invoke calls; an import of a file that is gone refuses the program.
  const program = resolveToolImports(code, request.attachmentId);
  if ("refusal" in program) return parentReplayReceipt === undefined ? finish(failed(invocationId, "permission_denied", program.refusal)) : failed(invocationId, "permission_denied", program.refusal);
  // A login's answer is never written down, so a program that used one keeps no copy of what it returned either.
  let usedLogin = false;
  const http = egress === undefined ? {} : codeModeEgress({ database, credentials, egress, runId: invocationId, deadlineAtMs: deadline, gate: httpGate(request.attachmentId, true), recheck: checkOnce });
  const invoke = async (input: unknown): Promise<unknown> => {
    const childOrdinal = nextOrdinal();
    const called = asRecord(input);
    const childInput = called?.input === undefined || called.input === null ? {} : asRecord(called.input);
    if (childInput === undefined) throw new Error("invoke needs object input");
    const { address, catalogueRevision: revision } = await located(called, "invoke");
    if (script && (closing?.aborted || !script.current())) throw Object.assign(new Error("This schedule can no longer make calls."), { name: "ConnectRefusal" });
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
    if (script) scheduledCalls.set(admittedChild, script);
    lineage.set(lineageKey(admittedChild), { parentInvocationId: invocationId, childOrdinal });
    try {
      const answer = await (script || frozenChild ? local : catalogue()).invoke(admittedChild, Math.max(1, deadline - Date.now()));
      if (answerHeld(answer.invocationId)) usedLogin = true;
      return answer;
    } catch (error) {
      // A script can catch a rejected callback. Reconcile its actual child before
      // letting it make another call, including errors while saving the answer.
      if (!script || closing?.aborted || !database.isOpen) throw error;
      const row = database.prepare("SELECT invocation_id FROM invocations WHERE parent_invocation_id = ? AND child_ordinal = ?").get(invocationId, childOrdinal);
      if (typeof row?.invocation_id !== "string") throw error;
      return reenter(database, row.invocation_id, async () => { throw error; }, closing);
    } finally { lineage.delete(lineageKey(admittedChild)); }
  };
  // A schedule's script runs unattended, so it gets invoke alone, for the tool paths the person confirmed. Read from the
  // schedule, so a run resumed after an approval keeps the same limits; the request id only narrows what a program may do.
  if (script && !script.current()) return finish(failed(invocationId, "cancelled", scheduleWithdrawn));
  const stage = script && scheduledStage(database, invocationId);
  const scriptInvoke = script === undefined ? undefined : async (input: unknown): Promise<unknown> => {
    const path = asRecord(input)?.path;
    if (closing?.aborted || !script.current()) throw Object.assign(new Error("This schedule can no longer make calls."), { name: "ConnectRefusal" });
    if (typeof path !== "string" || !script.tools.includes(path)) {
      refusal = `This schedule's script may call only the tools the person confirmed${script.tools.length === 0 ? ", and it lists none" : `: ${script.tools.join(", ")}`}. Propose a new schedule to call another tool.`;
      throw Object.assign(new Error(refusal), { name: "ConnectRefusal" });
    }
    // An address supplied alongside the confirmed path must never override it.
    return invoke({ path, input: asRecord(input)?.input });
  };
  const result = await runConductor({ code: program.code, timeoutMs: allowedBudgetMs, maxOutputBytes: maximumConductorOutputBytes, signal: stage?.signal }, scriptInvoke !== undefined ? { invoke: scriptInvoke } : {
    ...http,
    propose: async (input) => proposeBuiltTool(database, proposalFrom(request.attachmentId, input), httpGate),
    proposeSchedule: async (input) => proposeSchedule(database, request.attachmentId, input),
    // Connect's own tools, for a harness that sees only the code surface. Kept like a read, so a resumed program gets the first answer.
    ...(connectTool === undefined || !codeSurfaceOn(database, trustPlaceFor(database, request.attachmentId)) ? {} : { tool: async (input: unknown) => readCallback("tool", { schema: "ConductorToolCallbackIdentityV1", call: input ?? null }, () => connectTool(request.attachmentId, input, Math.max(1, deadline - Date.now()), projectId)) }),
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
      return readCallback("search", identityQuery, () => catalogue().search(canonicalQuery));
    },
    describe: async (input) => {
      const { address, catalogueRevision, identity } = await located(asRecord(input), "describe");
      return readCallback("describe", { schema: "ConductorDescribeCallbackIdentityV1", ...identity }, () => catalogue().describe(address, catalogueRevision, request.attachmentId));
    },
    invoke,
  }).finally(() => { if (stage) endScheduledStage(database, invocationId, stage); });
  egress?.end(invocationId);
  if (script && closing?.aborted && result.status !== "completed") throw closing.reason;
  if (stage?.signal.aborted && result.status !== "completed") return finish(failed(invocationId, "cancelled", STOPPED_TEXT));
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
  if (usedLogin) {
    const kept = canonicalJson({ note: "This program used a login, so Connect keeps no copy of its answer." })!;
    const settled = finish({ schema: "InvocationResultV1", status: "completed", invocationId, output: { kind: "inline_json", canonicalJson: kept, sha256: digest(kept), mediaType: "application/json", size: Buffer.byteLength(kept) } });
    return settled.status === "completed" ? holdAnswer({ ...settled, output: { kind: "inline_json", canonicalJson: canonical, sha256: digest(canonical), mediaType: "application/json", size } }) : settled;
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
};
