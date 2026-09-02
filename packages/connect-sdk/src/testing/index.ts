import { decodeExecutableIntegrationEnvelope, encodeExecutableIntegrationEnvelope } from "../contracts/codec.js";
import { executableIntegrationProtocolContractDigestV1, type CredentialLeaseDenialCodeV1, type CredentialLeaseRequestV1, type ExecutableIntegrationEnvelopeV1, type JsonV1 } from "../contracts/types.js";
import { spawn, type ChildProcess } from "node:child_process";
import { dirname } from "node:path";
import { verifyPrebuiltExecutableIntegrationIdentity, type PrebuiltExecutableIntegrationIdentityV1 } from "../admission/index.js";

export { verifyAdmittedExecutableIntegrationIdentity, verifyPrebuiltExecutableIntegrationIdentity } from "../admission/index.js";
export type { PrebuiltExecutableIntegrationIdentityInputV1, PrebuiltExecutableIntegrationIdentityV1 } from "../admission/index.js";

export interface ExecutableIntegrationConformanceReportV1 { readonly schema: "ExecutableIntegrationConformanceReportV1"; readonly status: "pass" | "fail"; readonly checks: readonly string[]; readonly errors: readonly string[] }
export type CredentialLeaseFixtureResponseV1 = { readonly kind: "denial"; readonly code: CredentialLeaseDenialCodeV1 } | { readonly kind: "grant"; readonly fields: readonly { readonly name: string; readonly value: string }[]; readonly issued_at: string; readonly expires_at: string };
export interface CredentialLeaseFixtureV1 { readonly child_process_identity_digest: string; readonly trust_grant_digest: string; readonly connection_id: string; readonly connection_generation: number; readonly request_nonce: string; readonly requested_field_names: readonly string[]; readonly purpose: string; readonly requested_ttl_ms: number; readonly response: CredentialLeaseFixtureResponseV1 }
export type OperationConformanceOutcomeV1 = { readonly kind: "success" } | { readonly kind: "bounded_error"; readonly code: "invalid_request" | "unauthorized" | "not_found" | "failed" | "over_limit" } | { readonly kind: "denial_safe" };
export interface OperationConformanceCaseV1 { readonly operation: string; readonly input: JsonV1; readonly expected_outcome: OperationConformanceOutcomeV1; readonly credential_lease?: CredentialLeaseFixtureV1 }
export interface PrebuiltExecutableIntegrationHarnessV1 {
  readonly admitted_bundle_directory: string;
  readonly operation_cases: readonly OperationConformanceCaseV1[];
}

const base = (requestId: string) => ({ protocol_version: "1.0" as const, host_session_id: "conformance-session", request_id: requestId });
interface JsonObject { readonly [key: string]: JsonV1 }
const isJsonObject = (value: JsonV1): value is JsonObject => value !== null && Object.prototype.toString.call(value) === "[object Object]";
const canonicalize = (value: JsonV1): JsonV1 => Array.isArray(value) ? value.map(canonicalize) : isJsonObject(value) ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])])) : value;
const hex = (bytes: ArrayBuffer): string => Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
const leaseRequestPayload = (request: CredentialLeaseRequestV1): JsonV1 => ({ protocol_version: request.protocol_version, host_session_id: request.host_session_id, request_id: request.request_id, kind: request.kind, child_process_identity_digest: request.child_process_identity_digest, invocation_id: request.invocation_id, package_revision_digest: request.package_revision_digest, trust_grant_digest: request.trust_grant_digest, connection_id: request.connection_id, connection_generation: request.connection_generation, requested_field_names: request.requested_field_names, purpose: request.purpose, request_nonce: request.request_nonce, requested_ttl_ms: request.requested_ttl_ms });
export const canonicalCredentialLeaseRequestDigest = async (request: CredentialLeaseRequestV1): Promise<string> => {
  if (globalThis.crypto?.subtle === undefined) throw new Error("Web Crypto SHA-256 is required for lease conformance");
  return hex(await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(canonicalize(leaseRequestPayload(request))))));
};
const isCorrelated = (request: ExecutableIntegrationEnvelopeV1, response: ExecutableIntegrationEnvelopeV1): boolean => response.host_session_id === request.host_session_id && response.request_id === request.request_id;
const discoversManifest = (operations: readonly string[], response: Extract<ExecutableIntegrationEnvelopeV1, { readonly kind: "discovery" }>): boolean => new Set(operations).size === operations.length && response.operations.length === operations.length && new Set(response.operations.map((operation) => operation.name)).size === response.operations.length && response.operations.every((operation) => operations.includes(operation.name));
const hasCases = (operations: readonly string[], cases: readonly OperationConformanceCaseV1[]): boolean => cases.length === operations.length && new Set(cases.map((entry) => entry.operation)).size === cases.length && cases.every((entry) => operations.includes(entry.operation));
const hasExactOrderedFields = (expected: readonly string[], actual: readonly string[]): boolean => expected.length === actual.length && expected.every((field, index) => field === actual[index]);
const matchesLeaseDelivery = (delivery: Extract<ExecutableIntegrationEnvelopeV1, { readonly kind: "deliver" }>, request: CredentialLeaseRequestV1): boolean => request.host_session_id === delivery.host_session_id && request.invocation_id === delivery.invocation_id;
const matchesLeaseFixture = (fixture: CredentialLeaseFixtureV1, request: CredentialLeaseRequestV1): boolean => request.child_process_identity_digest === fixture.child_process_identity_digest && request.trust_grant_digest === fixture.trust_grant_digest && request.connection_id === fixture.connection_id && request.connection_generation === fixture.connection_generation && request.request_nonce === fixture.request_nonce && request.purpose === fixture.purpose && request.requested_ttl_ms === fixture.requested_ttl_ms;
const requestsDeclaredFieldsInOrder = (manifest: { readonly credential_fields: readonly string[] }, fixture: CredentialLeaseFixtureV1, request: CredentialLeaseRequestV1): boolean => request.requested_field_names.length > 0 && hasExactOrderedFields(fixture.requested_field_names, request.requested_field_names) && request.requested_field_names.every((field) => manifest.credential_fields.includes(field));
const requestMatchesFixture = (manifest: { readonly credential_fields: readonly string[]; readonly package_revision_digest: string }, delivery: Extract<ExecutableIntegrationEnvelopeV1, { readonly kind: "deliver" }>, fixture: CredentialLeaseFixtureV1, request: CredentialLeaseRequestV1): boolean => matchesLeaseDelivery(delivery, request) && request.package_revision_digest === manifest.package_revision_digest && matchesLeaseFixture(fixture, request) && requestsDeclaredFieldsInOrder(manifest, fixture, request);
const grantIsValidAtReceipt = (response: Extract<CredentialLeaseFixtureResponseV1, { readonly kind: "grant" }>, request: CredentialLeaseRequestV1, receiptAt: number): boolean => {
  const expiresAt = Date.parse(response.expires_at);
  return Number.isFinite(expiresAt) && expiresAt > receiptAt && expiresAt - receiptAt <= request.requested_ttl_ms && hasExactOrderedFields(request.requested_field_names, response.fields.map((field) => field.name));
};
const fixtureResponse = async (request: CredentialLeaseRequestV1, response: CredentialLeaseFixtureResponseV1, receiptAt: number): Promise<string> => {
  if (response.kind === "grant" && !grantIsValidAtReceipt(response, request, receiptAt)) throw new Error("credential grant is not valid at controlled receipt");
  return response.kind === "denial"
  ? encodeExecutableIntegrationEnvelope({ ...base(request.request_id), host_session_id: request.host_session_id, kind: "credential_lease_denial", request_digest: await canonicalCredentialLeaseRequestDigest(request), code: response.code })
  : encodeExecutableIntegrationEnvelope({ ...base(request.request_id), host_session_id: request.host_session_id, kind: "credential_lease_grant", request_digest: await canonicalCredentialLeaseRequestDigest(request), lease_id: "conformance-lease", child_process_identity_digest: request.child_process_identity_digest, invocation_id: request.invocation_id, connection_id: request.connection_id, connection_generation: request.connection_generation, fields: response.fields, issued_at: response.issued_at, expires_at: response.expires_at, max_reads: 1 });
};
export type { JsonV1 };

const maxPrebuiltOutputBytes = 64 * 1024;
const samePrebuiltIdentity = (before: PrebuiltExecutableIntegrationIdentityV1, after: PrebuiltExecutableIntegrationIdentityV1): boolean => before.manifestDigest === after.manifestDigest && before.admittedTreeDigest === after.admittedTreeDigest && before.bundleDigest === after.bundleDigest && before.dependencyLockDigest === after.dependencyLockDigest && before.sbomDigest === after.sbomDigest && before.contractDigest === after.contractDigest && before.compatibilityDigest === after.compatibilityDigest && before.entryPoint === after.entryPoint;
const isHealthyResponse = (request: ExecutableIntegrationEnvelopeV1, response: ExecutableIntegrationEnvelopeV1): boolean => response.kind === "health_result" && response.healthy && isCorrelated(request, response);
const isAcceptedNegotiationResponse = (request: ExecutableIntegrationEnvelopeV1, response: ExecutableIntegrationEnvelopeV1): boolean => response.kind === "negotiate_result" && response.accepted && response.contract_digest === executableIntegrationProtocolContractDigestV1 && isCorrelated(request, response);
type LeaseTerminalStateV1 = "not_requested" | "grant" | "denial";
interface PrebuiltExchangeV1 { readonly response: ExecutableIntegrationEnvelopeV1; readonly leaseTerminalState: LeaseTerminalStateV1 }
const isExpectedDeliveryResponse = (delivery: Extract<ExecutableIntegrationEnvelopeV1, { readonly kind: "deliver" }>, response: ExecutableIntegrationEnvelopeV1, outcome: OperationConformanceOutcomeV1, leaseTerminalState: LeaseTerminalStateV1): boolean => {
  const hasMatchingInvocation = (response.kind === "result" || response.kind === "error") && response.invocation_id === delivery.invocation_id;
  const isCorrelatedSafeDenial = response.kind === "error" && (response.code === "unauthorized" || response.code === "invalid_request") && isCorrelated(delivery, response) && hasMatchingInvocation;
  if (leaseTerminalState === "denial") return isCorrelatedSafeDenial;
  const isExpectedSuccess = outcome.kind === "success" && response.kind === "result";
  const isExpectedBoundedError = outcome.kind === "bounded_error" && response.kind === "error" && response.code === outcome.code;
  const isExpectedSafeDenial = outcome.kind === "denial_safe" && response.kind === "error" && (response.code === "unauthorized" || response.code === "invalid_request");
  return isCorrelated(delivery, response) && hasMatchingInvocation && (isExpectedSuccess || isExpectedBoundedError || isExpectedSafeDenial);
};
const waitForChildClose = async (child: ChildProcess, timeoutMs: number): Promise<boolean> => new Promise((resolve) => {
  if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
  const onClose = (): void => { clearTimeout(timeout); resolve(true); };
  const timeout = setTimeout(() => { child.off("close", onClose); resolve(false); }, timeoutMs);
  child.once("close", onClose);
});
const signalPrebuiltChild = (child: ChildProcess, signal: NodeJS.Signals): void => {
  if (process.platform !== "win32" && child.pid !== undefined) {
    try { process.kill(-child.pid, signal); return; } catch { /* direct child fallback is required when no group exists */ }
  }
  child.kill(signal);
};
const terminatePrebuiltChild = async (child: ChildProcess): Promise<void> => {
  child.stdin?.end();
  signalPrebuiltChild(child, "SIGTERM");
  if (!await waitForChildClose(child, 250)) {
    signalPrebuiltChild(child, "SIGKILL");
    await waitForChildClose(child, 250);
  }
};
/** Runs an immutable JSON-lines child from the admitted package directory. */
export const runPrebuiltExecutableIntegrationConformance = async (harness: PrebuiltExecutableIntegrationHarnessV1): Promise<ExecutableIntegrationConformanceReportV1> => {
  const errors: string[] = [];
  const checks: string[] = [];
  let child: ChildProcess | undefined;
  let stderr = "";
  let processFailure: string | undefined;
  try {
    const preflightIdentity = await verifyPrebuiltExecutableIntegrationIdentity(harness.admitted_bundle_directory);
    if (!hasCases(preflightIdentity.manifest.operations, harness.operation_cases)) throw new Error("operation cases must exactly cover manifest operations");
    const identity = await verifyPrebuiltExecutableIntegrationIdentity(harness.admitted_bundle_directory);
    if (!samePrebuiltIdentity(preflightIdentity, identity)) throw new Error("prebuilt admitted tree changed before process launch");
    const { manifest, bundleDigest, dependencyLockDigest, contractDigest, compatibilityDigest, entryPoint } = identity;
    checks.push(`identity:${bundleDigest}:${dependencyLockDigest}:${contractDigest}:${compatibilityDigest}`);
    const launchedChild = spawn(manifest.runtime.kind === "node" ? process.execPath : entryPoint, manifest.runtime.kind === "node" ? [entryPoint] : [], { stdio: ["pipe", "pipe", "pipe"], cwd: dirname(entryPoint), detached: process.platform !== "win32" });
    child = launchedChild;
    const lines: string[] = [];
    let buffered = "";
    launchedChild.on("error", (error: Error) => { processFailure = `prebuilt process failed to start: ${error.message}`; });
    launchedChild.stdin.on("error", (error: Error) => { processFailure = `prebuilt process stdin failed: ${error.message}`; });
    launchedChild.stderr.setEncoding("utf8");
    launchedChild.stderr.on("data", (chunk: string) => { stderr += chunk; if (stderr.length > maxPrebuiltOutputBytes) processFailure = "prebuilt stderr exceeds bound"; });
    launchedChild.stdout.setEncoding("utf8");
    launchedChild.stdout.on("data", (chunk: string) => { buffered += chunk; if (buffered.length > maxPrebuiltOutputBytes) processFailure = "prebuilt stdout exceeds bound"; const parts = buffered.split("\n"); buffered = parts.pop() ?? ""; lines.push(...parts.filter((line) => line.length > 0)); });
    const exchangeLine = async (request: ExecutableIntegrationEnvelopeV1, fixture?: CredentialLeaseFixtureV1): Promise<PrebuiltExchangeV1> => {
      if (processFailure !== undefined) throw new Error(processFailure);
      launchedChild.stdin.write(`${encodeExecutableIntegrationEnvelope(request)}\n`);
      let leaseUsed = false;
      let leaseTerminalState: LeaseTerminalStateV1 = "not_requested";
      for (let ticks = 0; ticks < 200; ticks += 1) {
        if (processFailure !== undefined) throw new Error(processFailure);
        if (launchedChild.exitCode !== null || launchedChild.signalCode !== null) throw new Error("prebuilt process exited before its response");
        if (lines.length === 0) { await new Promise((resolve) => setTimeout(resolve, 5)); continue; }
        const message = decodeExecutableIntegrationEnvelope(lines.shift() ?? "");
        if (message.kind === "credential_lease_request") {
          if (fixture === undefined || request.kind !== "deliver" || leaseUsed || !requestMatchesFixture(manifest, request, fixture, message)) throw new Error("prebuilt child sent an invalid or replayed credential lease request");
          leaseUsed = true;
          leaseTerminalState = fixture.response.kind;
          launchedChild.stdin.write(`${await fixtureResponse(message, fixture.response, Date.now())}\n`);
          continue;
        }
        if (fixture !== undefined && !leaseUsed) throw new Error("prebuilt child did not request the configured credential lease");
        return { response: message, leaseTerminalState };
      }
      throw new Error("prebuilt process timed out");
    };
    const discoveryRequest = { ...base("prebuilt-discovery"), kind: "discover" as const };
    const { response: discovery } = await exchangeLine(discoveryRequest);
    if (discovery.kind !== "discovery" || !isCorrelated(discoveryRequest, discovery) || discovery.integration_id !== manifest.integration_id || !discoversManifest(manifest.operations, discovery)) errors.push("prebuilt discovery failed"); else checks.push(`discovery:${bundleDigest}`);
    const healthRequest = { ...base("prebuilt-health"), kind: "health" as const };
    const { response: health } = await exchangeLine(healthRequest);
    if (manifest.oauth_callback !== undefined) {
      const authorization = { ...base("prebuilt-authorization"), kind: "authorization_assistance" as const, connection_id: "connection", connection_generation: 1, scopes: manifest.oauth_callback.scopes };
      const { response } = await exchangeLine(authorization);
      if (response.kind !== "authorization_assistance_result" || !isCorrelated(authorization, response)) errors.push("prebuilt authorization assistance failed"); else checks.push(`authorization:${bundleDigest}`);
    }
    if (!isHealthyResponse(healthRequest, health)) errors.push("prebuilt health failed"); else checks.push(`health:${bundleDigest}`);
    const negotiationRequest = { ...base("prebuilt-negotiate"), kind: "negotiate" as const, supported_versions: ["1.0"] as const, contract_digest: executableIntegrationProtocolContractDigestV1 };
    const { response: negotiation } = await exchangeLine(negotiationRequest);
    if (!isAcceptedNegotiationResponse(negotiationRequest, negotiation)) errors.push("prebuilt negotiation failed"); else checks.push(`negotiation:${executableIntegrationProtocolContractDigestV1}`);
    for (const [index, operationCase] of harness.operation_cases.entries()) {
      const delivery = { ...base(`prebuilt-delivery-${index + 1}`), kind: "deliver" as const, invocation_id: `prebuilt-invocation-${index + 1}`, operation: operationCase.operation, input: operationCase.input };
      const exchange = await exchangeLine(delivery, operationCase.credential_lease);
      if (!isExpectedDeliveryResponse(delivery, exchange.response, operationCase.expected_outcome, exchange.leaseTerminalState)) errors.push(`prebuilt delivery failed for ${operationCase.operation}`); else checks.push(`delivery:${operationCase.operation}:${bundleDigest}`);
    }
  } catch (error) { errors.push(error instanceof Error ? error.message : "prebuilt conformance failed"); }
  finally {
    if (child !== undefined) await terminatePrebuiltChild(child);
    if (stderr.length > 0) errors.push("prebuilt process wrote stderr");
  }
  return { schema: "ExecutableIntegrationConformanceReportV1", status: errors.length === 0 ? "pass" : "fail", checks, errors };
};
