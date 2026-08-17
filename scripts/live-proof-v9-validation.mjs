import { readFileSync } from "node:fs";
import { join } from "node:path";
import { classifyOwnershipFacts, deriveOwnershipObservation, parseWebkitCommandBasename } from "./live-proof-ownership.mjs";
import { processMembershipComparison, processSnapshotComparison } from "./idle-resource-measure.mjs";

const sortedPids = (values) => [...new Set((values ?? []).filter((value) => Number.isInteger(value) && value > 0))].sort((left, right) => left - right);
const canonical = (value) => Array.isArray(value) ? value.map(canonical).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])])) : value;
const equal = (left, right) => JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
const exactSortedPids = (values, label, fail) => { const expected = sortedPids(values); if (JSON.stringify(values) !== JSON.stringify(expected)) fail(`${label} is not a unique PID-sorted set`); return expected; };
const v9GlobalRows = (endpoint) => endpoint.observation.global_after.map((row) => ({ ...row, role: parseWebkitCommandBasename(row.command_basename) }));
const v9Endpoint = (endpoint, label, fail, { allowUnavailableCommand = false } = {}) => {
  if (!endpoint?.observation) fail(`V9 ${label} ownership observation is missing`);
  if (!allowUnavailableCommand && endpoint.observation.command_exit_status !== 0) fail(`V9 ${label} PID-domain command did not complete successfully`);
  if (allowUnavailableCommand && endpoint.observation.command_exit_status === null && endpoint.observation.service_rows.length > 0) fail(`V9 ${label} unavailable PID-domain command cannot carry service conclusions`);
  let derived;
  try { derived = deriveOwnershipObservation({ ...endpoint.observation, command_exit_status: endpoint.observation.command_exit_status ?? 0 }); } catch (error) { fail(`V9 ${label} ownership observation is not strictly parseable: ${error.message}`); }
  exactSortedPids(endpoint.global_before, `V9 ${label}.global_before`, fail);
  exactSortedPids(endpoint.global_after, `V9 ${label}.global_after`, fail);
  exactSortedPids(endpoint.tauri_descendant_pids, `V9 ${label}.tauri_descendant_pids`, fail);
  exactSortedPids(endpoint.foreign_webkit_pids, `V9 ${label}.foreign_webkit_pids`, fail);
  if (!equal(endpoint.global_before, derived.global_before) || !equal(endpoint.global_after, derived.global_after)) fail(`V9 ${label} global PID mirrors do not match the ownership observation`);
  if (!equal(endpoint.owned_webkit_services, derived.owned_webkit_services)) fail(`V9 ${label} owned WebKit mirror is not derived from the ownership observation`);
  if (!equal(endpoint.foreign_webkit_pids, derived.foreign_webkit_pids)) fail(`V9 ${label} foreign WebKit mirror is not derived from the ownership observation`);
  if (!equal(endpoint.capture_comparison, derived.capture_comparison)) fail(`V9 ${label} global capture comparison is not derived from the ownership observation`);
  if (endpoint.observation.service_rows.some((row) => !derived.owned_webkit_services.some((service) => service.pid === row.pid))) fail(`V9 ${label} contains a domain service row that is not globally bound by role and start identity`);
  return { endpoint, derived, globalAfter: v9GlobalRows(endpoint) };
};
const v9DerivedOwnedPids = (checkedEndpoint, appPid, daemonPid) => sortedPids([appPid, daemonPid, ...(checkedEndpoint.endpoint.tauri_descendant_pids ?? []), ...checkedEndpoint.derived.owned_webkit_services.map((service) => service.pid)]);
const v9CheckStartIdentities = (samples, expected, label, fail) => {
  const byPid = Object.fromEntries((samples ?? []).map((sample) => [sample.pid, sample]));
  for (const [pid, identity] of expected.entries()) if (byPid[pid]?.process_start_identity !== identity) fail(`V9 ${label} start identity does not match the ownership observation for pid ${pid}`);
};
export const validateV9SuccessMeasurement = (measurement, fail) => {
  if (measurement.schema !== "C0IdleResourceMeasurementV2") fail("V9 resource measurement schema is not V2");
  const attribution = measurement.process_attribution;
  if (attribution?.status !== "attributed" || attribution.outcome !== "accepted" || !attribution.before || !attribution.after) fail("V9 successful measurement attribution is incomplete");
  const beforeEndpoint = v9Endpoint(attribution.before, "measurement.before", fail);
  const afterEndpoint = v9Endpoint(attribution.after, "measurement.after", fail);
  if (!beforeEndpoint.derived.capture_comparison.stable || !afterEndpoint.derived.capture_comparison.stable) fail("V9 global WebKit capture is not stable");
  const owned = processMembershipComparison(v9DerivedOwnedPids(beforeEndpoint, measurement.app_pid, measurement.daemon_pid), v9DerivedOwnedPids(afterEndpoint, measurement.app_pid, measurement.daemon_pid), "process_set_changed");
  const foreign = processMembershipComparison(beforeEndpoint.derived.foreign_webkit_pids, afterEndpoint.derived.foreign_webkit_pids, "foreign_webkit_process_set_changed");
  if (!equal(attribution.owned_comparison, owned) || !equal(attribution.foreign_comparison, foreign)) fail("V9 attribution comparisons are not canonical");
  const ownership = classifyOwnershipFacts({ baselineOwned: beforeEndpoint.derived.owned_details, baselineGlobal: beforeEndpoint.globalAfter, currentGlobal: afterEndpoint.globalAfter, currentOwned: afterEndpoint.derived.owned_details, globalAvailable: true, clientAvailable: true, productViolations: processSnapshotComparison(measurement.before, measurement.after).violations });
  if (ownership.verdict !== "pass") fail(`V9 ownership classifier rejected a successful measurement: ${ownership.code}`);
  const expectedPids = v9DerivedOwnedPids(afterEndpoint, measurement.app_pid, measurement.daemon_pid);
  if (!equal(measurement.pids, expectedPids) || !equal(measurement.owned_webkit_pids, afterEndpoint.derived.owned_webkit_services.map(({ pid }) => pid)) || !equal(measurement.tauri_descendant_pids, attribution.after.tauri_descendant_pids)) fail("V9 measured membership is not the derived after ownership set");
  const measuredPids = new Set(measurement.pids);
  const beforePids = new Set(measurement.before.map((sample) => sample.pid));
  const afterPids = new Set(measurement.after.map((sample) => sample.pid));
  if (beforePids.size !== measuredPids.size || afterPids.size !== measuredPids.size || [...measuredPids].some((pid) => !beforePids.has(pid) || !afterPids.has(pid))) fail("V9 process samples do not exactly cover the derived measured set");
  for (const sample of [...measurement.before, ...measurement.after]) if (!Number.isInteger(sample.process_start_identity) || sample.process_start_identity <= 0) fail(`V9 process sample start identity is not numeric for pid ${sample.pid}`);
  const expectedBeforeStarts = new Map(beforeEndpoint.derived.owned_details.map(({ pid, process_start_identity }) => [pid, process_start_identity]));
  const expectedAfterStarts = new Map(afterEndpoint.derived.owned_details.map(({ pid, process_start_identity }) => [pid, process_start_identity]));
  v9CheckStartIdentities(measurement.before, expectedBeforeStarts, "baseline process samples", fail);
  v9CheckStartIdentities(measurement.after, expectedAfterStarts, "post-window process samples", fail);
  v9CheckStartIdentities(measurement.quiescence?.baseline_rusage?.samples, expectedBeforeStarts, "baseline rusage samples", fail);
  v9CheckStartIdentities(measurement.footprint?.samples, expectedAfterStarts, "post-window rusage samples", fail);
  if (!Array.isArray(measurement.per_pid_deltas) || measurement.per_pid_deltas.length !== measuredPids.size || measurement.per_pid_deltas.some((delta) => !measuredPids.has(delta.pid) || delta.process_start_identity_before !== delta.process_start_identity_after)) fail("V9 per-PID start identities do not reconcile");
  for (const delta of measurement.per_pid_deltas) { const expected = expectedAfterStarts.get(delta.pid) ?? expectedBeforeStarts.get(delta.pid); if (expected !== undefined && (delta.process_start_identity_before !== expected || delta.process_start_identity_after !== expected)) fail(`V9 per-PID start identity is not ownership-bound for pid ${delta.pid}`); }
  const window = processSnapshotComparison(measurement.before, measurement.after);
  if (!equal(measurement.window_comparison, window) || !window.stable) fail("V9 measured-window comparison is not stable and canonical");
};
export const validateV9Diagnostic = (dir, evidence, manifest, fail) => {
  const listed = evidence.has("evidence/resource-measurement.json");
  const hasDiagnostic = manifest.resource_measurement_diagnostic !== undefined;
  if (!hasDiagnostic && !listed) return;
  if (!hasDiagnostic || !listed) fail("V9 resource measurement diagnostic and evidence must be paired");
  const diagnostic = JSON.parse(readFileSync(join(dir, "evidence/resource-measurement.json"), "utf8"));
  if (!equal(manifest.resource_measurement_diagnostic, diagnostic)) fail("V9 resource measurement diagnostic does not reconcile between manifest and evidence");
  if (diagnostic.schema !== "C0IdleResourceDiagnosticV2") fail("V9 resource measurement diagnostic schema is invalid");
  const endpoints = [];
  for (const [label, endpoint] of [["before", diagnostic.process_attribution?.before], ["after", diagnostic.process_attribution?.after]]) if (endpoint) endpoints.push(v9Endpoint(endpoint, `diagnostic.${label}`, fail, { allowUnavailableCommand: diagnostic.process_attribution.status === "unavailable" }));
  if (endpoints.length === 2) {
    const owned = processMembershipComparison(v9DerivedOwnedPids(endpoints[0], diagnostic.app_pid, diagnostic.daemon_pid), v9DerivedOwnedPids(endpoints[1], diagnostic.app_pid, diagnostic.daemon_pid), "process_set_changed");
    const foreign = processMembershipComparison(endpoints[0].derived.foreign_webkit_pids, endpoints[1].derived.foreign_webkit_pids, "foreign_webkit_process_set_changed");
    if (!equal(diagnostic.process_attribution.owned_comparison, owned) || !equal(diagnostic.process_attribution.foreign_comparison, foreign)) fail("V9 diagnostic attribution comparisons are not canonical");
  }
  let window = diagnostic.window_comparison;
  if (Array.isArray(diagnostic.before) && Array.isArray(diagnostic.after)) { const recomputed = processSnapshotComparison(diagnostic.before, diagnostic.after); if (!equal(window, recomputed)) fail("V9 diagnostic measured-window comparison is not canonical"); window = recomputed; }
  const baselineOwned = endpoints[0]?.derived.owned_details ?? [];
  const currentGlobal = endpoints[1]?.globalAfter ?? [];
  const currentOwned = endpoints[1]?.derived.owned_details ?? [];
  const ownership = classifyOwnershipFacts({ baselineOwned, baselineGlobal: endpoints[0]?.derived?.globalAfter ?? [], currentGlobal, currentOwned, globalAvailable: Boolean(endpoints[1]), clientAvailable: diagnostic.process_attribution?.status === "attributed", productViolations: [...(window?.violations ?? []), ...(diagnostic.code === "resource_budget_exceeded" ? [{ code: diagnostic.code }] : [])] });
  const expectedClassification = ownership.verdict === "fail" ? "product_failure" : ownership.verdict === "blocked" ? "environment_blocked" : undefined;
  if (!expectedClassification) fail("V9 diagnostic has no fact-based failure or block classification");
  if (diagnostic.classification !== expectedClassification) fail(`V9 diagnostic classification is ${diagnostic.classification}, expected ${expectedClassification}`);
  if (diagnostic.process_attribution.outcome !== expectedClassification) fail(`V9 diagnostic attribution outcome is ${diagnostic.process_attribution.outcome}, expected ${expectedClassification}`);
  const derivedViolations = [...(ownership.violations ?? []), ...(diagnostic.process_attribution?.foreign_comparison?.violations ?? [])];
  const expectedViolations = (diagnostic.violations?.length ? diagnostic.violations : derivedViolations).sort((left, right) => (left.pid ?? Number.MAX_SAFE_INTEGER) - (right.pid ?? Number.MAX_SAFE_INTEGER) || String(left.code).localeCompare(String(right.code)) || String(left.field ?? "").localeCompare(String(right.field ?? "")));
  const expectedMessage = `idle resource measurement ${expectedClassification === "product_failure" ? "failed" : "blocked"}: ${JSON.stringify({ stage: diagnostic.stage, violations: expectedViolations })}`;
  if (diagnostic.message !== expectedMessage) fail("V9 resource diagnostic message does not reconcile with fact-based classification");
};
