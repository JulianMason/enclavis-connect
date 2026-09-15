import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { inflateSync } from "node:zlib";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import Ajv from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { runOwnedCommand } from "./bounded-io.mjs";
import { containsHostPath } from "./host-path.mjs";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.mjs";
import { isAllowedLoopbackListener, parseNetworkConnection, processMembershipComparison, processSnapshotComparison } from "./idle-resource-measure.mjs";
import { validateV9Diagnostic, validateV9SuccessMeasurement } from "./live-proof-v9-validation.mjs";
import { LATEST_SCHEMA_VERSION } from "./schema-version.mjs";
import { checkC1Proof } from "./validate-live-proof-c1.mjs"; import { checkC2Proof } from "./validate-live-proof-c2.mjs";
import { isKnownResourceProfileDigest, resourceProfileDigests, resourceProfileForDigest } from "./resource-profile.mjs";
const root = new URL("..", import.meta.url).pathname;
const currentCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const positionalRoot = process.argv[2] && !process.argv[2].startsWith("-") ? process.argv[2] : undefined;
const proofRoot = resolve(positionalRoot ?? join(root, "docs/live-proof"));
const requirePass = process.argv.includes("--require-pass");
const valueAfter = (flag) => { const index = process.argv.indexOf(flag); return index >= 0 ? process.argv[index + 1] : undefined; };
const selectedSet = valueAfter("--artifact-set");
const artifactRoot = valueAfter("--artifact-root") ? resolve(valueAfter("--artifact-root")) : undefined;
const explicitBundle = valueAfter("--bundle-root");
const sha = (value) => createHash("sha256").update(value).digest("hex");
const fileSha = (path) => sha(readFileSync(path));
const fileSize = (path) => { const stat = lstatSync(path); return stat.isFile() ? stat.size : readdirSync(path).reduce((sum, name) => sum + fileSize(join(path, name)), 0); };
const schemas = new Map([
  ["LiveProofV1", JSON.parse(readFileSync(join(root, "docs/live-proof/schema/live-proof-v1.schema.json"), "utf8"))],
  ["LiveProofV2", JSON.parse(readFileSync(join(root, "docs/live-proof/schema/live-proof-v2.schema.json"), "utf8"))],
  ["LiveProofV3", JSON.parse(readFileSync(join(root, "docs/live-proof/schema/live-proof-v3.schema.json"), "utf8"))],
  ["LiveProofV4", JSON.parse(readFileSync(join(root, "docs/live-proof/schema/live-proof-v4.schema.json"), "utf8"))],
  ["LiveProofV5", JSON.parse(readFileSync(join(root, "docs/live-proof/schema/live-proof-v5.schema.json"), "utf8"))],
  ["LiveProofV6", JSON.parse(readFileSync(join(root, "docs/live-proof/schema/live-proof-v6.schema.json"), "utf8"))],
  ["LiveProofV7", JSON.parse(readFileSync(join(root, "docs/live-proof/schema/live-proof-v7.schema.json"), "utf8"))],
  ["LiveProofV8", JSON.parse(readFileSync(join(root, "docs/live-proof/schema/live-proof-v8.schema.json"), "utf8"))],
  ["LiveProofV9", parseJsonWithoutDuplicateKeys(readFileSync(join(root, "docs/live-proof/schema/live-proof-v9.schema.json"), "utf8"), "live-proof-v9.schema.json")],
  ["LiveProofV10", parseJsonWithoutDuplicateKeys(readFileSync(join(root, "docs/live-proof/schema/live-proof-v10.schema.json"), "utf8"), "live-proof-v10.schema.json")],
  ["LiveProofC1V1", parseJsonWithoutDuplicateKeys(readFileSync(join(root, "docs/live-proof/schema/live-proof-c1-v1.schema.json"), "utf8"), "live-proof-c1-v1.schema.json")],
  ["LiveProofC2V1", parseJsonWithoutDuplicateKeys(readFileSync(join(root, "docs/live-proof/schema/live-proof-c2-v1.schema.json"), "utf8"), "live-proof-c2-v1.schema.json")],
]);
const evidenceSchemas = new Map([
  ["BrowserOpenReceiptV1", parseJsonWithoutDuplicateKeys(readFileSync(join(root, "docs/live-proof/schema/browser-open-receipt-v1.schema.json"), "utf8"), "browser-open-receipt-v1.schema.json")],
  ["NpxRealBrowserOpenSmokeV2", parseJsonWithoutDuplicateKeys(readFileSync(join(root, "docs/live-proof/schema/npx-real-browser-open-v2.schema.json"), "utf8"), "npx-real-browser-open-v2.schema.json")],
]);
const safe = (path) => typeof path === "string" && path.length > 0 && !path.startsWith("/") && !path.includes("\\") && !path.split("/").includes("..") && !path.split("/").includes("");
const within = (base, path) => { const resolved = resolve(base, path); return resolved === resolve(base) || resolved.startsWith(`${resolve(base)}${sep}`); };
const inventoryDigest = (inventory) => sha(JSON.stringify({ schema: inventory.schema, platform: inventory.platform, source_commit: inventory.source_commit, release_status: inventory.release_status, signing: inventory.signing, notarization: inventory.notarization, resource_profile_sha256: inventory.resource_profile_sha256, artifacts: inventory.artifacts, sdk_package: inventory.sdk_package, app_executable_sha256: inventory.app_executable_sha256, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, conductor_runtime_sha256: inventory.conductor_runtime_sha256, conductor_manifest_sha256: inventory.conductor_manifest_sha256, ui_build_sha256: inventory.ui_build_sha256, sizes: inventory.sizes }));
const failures = [];
const bundles = [];
const fail = (message) => { throw new Error(message); };
const repositoryProofRoot = resolve(join(root, "docs/live-proof"));
const trackedProofFiles = !explicitBundle && !selectedSet && proofRoot === repositoryProofRoot ? new Set(execFileSync("git", ["ls-files", "--", relative(root, proofRoot)], { cwd: root, encoding: "utf8" }).split(/\r?\n/).filter(Boolean)) : undefined;
const trackedBundle = (directory) => {
  if (!trackedProofFiles) return true;
  const relativeDirectory = relative(root, directory).split(sep).join("/");
  return [...trackedProofFiles].some((path) => path === relativeDirectory || path.startsWith(`${relativeDirectory}/`));
};
const parse = (path) => { try { return parseJsonWithoutDuplicateKeys(readFileSync(path, "utf8"), relative(root, path)); } catch (error) { fail(`invalid JSON ${relative(root, path)}: ${error.message}`); } };
const canonical = (value) => { if (Array.isArray(value)) return value.map(canonical).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))); if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])])); return value; };
const equal = (left, right) => JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
const contains = (value, predicate) => Array.isArray(value) ? value.some((entry) => contains(entry, predicate)) : value && typeof value === "object" ? Object.entries(value).some(([key, entry]) => predicate(key, entry) || contains(entry, predicate)) : false;
const indicatorForStatus = (status) => status === "healthy" ? "healthy" : "unavailable";
const currentTranscriptVersion = 3;
const transcriptVersion = (schema) => typeof schema === "string" ? Number(schema.match(/^C0PublicTranscriptV(\d+)$/)?.[1] ?? 0) : 0;
const currentLiveProofVersion = 10;
const liveProofVersion = (schema) => Number(schema.match(/^LiveProofV(\d+)$/)?.[1] ?? 0);
const checkIndicator = (value, status, label, required) => { if (required && value === undefined) fail(`${label} indicator is missing`); if (value !== undefined && value !== indicatorForStatus(status)) fail(`${label} indicator disagrees with daemon status`); };
const observedValue = (value) => value === undefined ? "<missing>" : value;
const presenceOf = (value) => value === undefined ? undefined : value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
const checkChecklist = (group, entries) => {
  const failed = entries.filter((entry) => !entry.pass);
  if (failed.length) fail(`${group}: ${failed.map((entry) => `${entry.label} observed=${observedValue(entry.observed)} expected=${entry.expected}`).join(", ")}`);
};
const networkFacts = (value) => ({ available: value?.available, count: value?.count, observed_count: value?.observed_count, allowed_loopback_count: value?.allowed_loopback_count, connections: value?.connections, observations: value?.observations });
const checkListenerObservation = (label, value, daemonPid, strict = true) => {
  if (!value || value.available !== true || !Array.isArray(value.connections) || !Array.isArray(value.observations)) fail(`${label}.raw_observation is incomplete`);
  const parsed = value.connections.map(parseNetworkConnection);
  if (!parsed.every((entry) => entry.pid > 0) || !equal(parsed, value.observations)) fail(`${label}.structured_observation does not reconcile with the full lsof set`);
  const unexpected = strict ? parsed.filter((entry) => !isAllowedLoopbackListener(entry, daemonPid)) : parsed.filter((entry) => !entry.loopback && !entry.listening);
  const loopback = parsed.filter((entry) => entry.loopback);
  const listeners = strict ? parsed.filter((entry) => isAllowedLoopbackListener(entry, daemonPid)) : parsed.filter((entry) => entry.loopback && entry.listening);
  const listenerOwnerPids = [...new Set(listeners.map((entry) => entry.pid))];
  const submittedUnexpectedCountMatches = value.count === unexpected.length;
  const noUnexpectedTraffic = unexpected.length === 0;
  if (!(submittedUnexpectedCountMatches && noUnexpectedTraffic)) fail(`${label} listener observations: ${label}.unexpected_traffic_count submitted=${value.count} submitted_matches_recomputed=${submittedUnexpectedCountMatches} recomputed=${unexpected.length} no_unexpected_traffic=${noUnexpectedTraffic} expected_recomputed=0 unexpected_observations=${JSON.stringify(unexpected)}`);
  checkChecklist(`${label} listener observations`, [
    { label: `${label}.observed_count`, pass: value.observed_count === parsed.length, observed: value.observed_count, expected: parsed.length },
    { label: `${label}.allowed_loopback_count`, pass: value.allowed_loopback_count === (strict ? listeners.length : loopback.length), observed: value.allowed_loopback_count, expected: strict ? listeners.length : loopback.length },
    // The daemon owns several intentional loopback services (browser, model
    // endpoint, and OAuth callbacks).  They must all resolve to one daemon
    // owner, while the raw endpoint count remains evidence and is reconciled.
    { label: `${label}.listener_owner_count`, pass: listenerOwnerPids.length === 1, observed: listenerOwnerPids.length, expected: 1 },
    { label: `${label}.listener_owner_pid`, pass: listenerOwnerPids.length === 1 && listenerOwnerPids[0] === daemonPid, observed: listenerOwnerPids[0], expected: daemonPid },
  ]);
};
const checkExecutableSet = (label, value, expectedApp, expectedDaemon) => checkChecklist(`${label} executable identities`, [
  { label: `${label}.tauri_pid`, pass: Number.isInteger(value?.tauri?.pid) && value.tauri.pid > 0, observed: value?.tauri?.pid, expected: "positive integer" },
  { label: `${label}.tauri_sha256`, pass: value?.tauri?.sha256 === expectedApp, observed: value?.tauri?.sha256, expected: expectedApp },
  { label: `${label}.daemon_pid`, pass: Number.isInteger(value?.daemon?.pid) && value.daemon.pid > 0, observed: value?.daemon?.pid, expected: "positive integer" },
  { label: `${label}.daemon_sha256`, pass: value?.daemon?.sha256 === expectedDaemon, observed: value?.daemon?.sha256, expected: expectedDaemon },
]);
const legacyRenderedAgreement = (value) => ({ daemon: value?.daemon, connections: value?.connections, catalogue: value?.catalogue, agents: value?.agents, indicator: value?.indicator });
const renderedProjectionFields = ["daemon", "connections", "catalogue", "agents", "indicator", "indicator_color", "transport"];
const requireRenderedProjection = (label, value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${label} rendered projection is missing`);
  for (const field of renderedProjectionFields) if (typeof value[field] !== "string") fail(`${label} rendered projection is missing ${field}`);
  return value;
};
const checkCrossHostAgreement = (label, browserSnapshot, tauriSnapshot, browserProjection, tauriProjection, full = false) => checkChecklist(`${label} cross-host agreement`, [
  { label: `${label}.product_snapshot`, pass: equal(browserSnapshot?.product, tauriSnapshot?.product), observed: equal(browserSnapshot?.product, tauriSnapshot?.product), expected: true },
  { label: `${label}.rendered_projection`, pass: equal(full ? browserProjection : legacyRenderedAgreement(browserProjection), full ? tauriProjection : legacyRenderedAgreement(tauriProjection)), observed: equal(full ? browserProjection : legacyRenderedAgreement(browserProjection), full ? tauriProjection : legacyRenderedAgreement(tauriProjection)), expected: true },
]);
const exactNpxCommand = "npx --yes --package <exact-tgz> -- enclavis-connect open";
const exactTranscriptCommandForms = ["npm install <exact-tgz>", "installed enclavis-connect open", exactNpxCommand, "open -na <installed-app>"];
const privateValues = [...new Set([process.env.HOME, process.env.USER, process.env.LOGNAME, userInfo().username].filter(Boolean))];
const rejectPrivateData = (value, label) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (privateValues.some((privateValue) => privateValue && text.includes(privateValue)) || /(?:^|[\s"'])\/(?:Users|private\/var|var\/folders|tmp)\//.test(text)) fail(`${label} contains private account or host path data`);
};
const validateWithSchema = (manifest, legacyArchive) => {
  if (legacyArchive) return;
  const schema = schemas.get(manifest.schema);
  if (!schema) fail(`unsupported live proof schema ${manifest.schema}`);
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  if (["LiveProofV7", "LiveProofV8", "LiveProofV9", "LiveProofV10"].includes(manifest.schema)) ajv.addSchema(schemas.get("LiveProofV6"));
  const validate = ajv.compile(schema);
  if (!validate(manifest)) fail(`manifest schema invalid: ${validate.errors?.map((entry) => `${entry.instancePath} ${entry.message}`).join("; ")}`);
};
const requiredEvidence = ["public-browser.json", "browser-security.json", "tauri-ui.json", "owner-snapshots.json", "public-transcript.json", "npx-real-browser-open.json", "resource-measurement.json", "lifecycle.json", "cleanup.json", "release.json"];
const readEvidence = (dir, evidence, name) => { const path = `evidence/${name}`; if (!evidence.has(path)) fail(`required evidence is not listed: ${path}`); return parse(join(dir, path)); };
const validateEvidenceSchema = (name, value, schema) => {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const validate = ajv.compile(schema);
  if (!validate(value)) fail(`${name} schema invalid: ${validate.errors?.map((entry) => `${entry.instancePath} ${entry.message}`).join("; ")}`);
};
const c1ProofOptions = (dir, manifest, inventory, tierB) => ({ manifest, inventory, tierB, artifactRoot, safe, within: (path) => within(dir, path), exists: (path) => existsSync(join(dir, path)), isFile: (path) => lstatSync(join(dir, path)).isFile(), digest: (path) => fileSha(join(dir, path)), parse: (path) => parse(join(dir, path)), artifactExists: (path) => Boolean(artifactRoot && within(artifactRoot, path) && existsSync(join(artifactRoot, path))), artifactIsFile: (path) => Boolean(artifactRoot && lstatSync(join(artifactRoot, path)).isFile()), artifactDigest: (path) => fileSha(join(artifactRoot, path)), rejectPrivateData, containsHostPath, planDigest: fileSha(join(root, "docs/PLAN.md")), inventoryDigest, resourceProfileDigests, ancestry: async (commit) => { try { const options = { cwd: root, stdio: ["ignore", "ignore", "ignore"], timeoutMs: 10_000, label: "live proof Git ancestry check" }; await runOwnedCommand("git", ["cat-file", "-e", `${commit}^{commit}`], options); await runOwnedCommand("git", ["merge-base", "--is-ancestor", commit, "HEAD"], options); return true; } catch { return false; } }, fail });
const sortedPids = (values) => [...new Set((values ?? []).filter((value) => Number.isInteger(value) && value > 0))].sort((left, right) => left - right);
const exactSortedPids = (values, label) => { const expected = sortedPids(values); if (JSON.stringify(values) !== JSON.stringify(expected)) fail(`${label} is not a unique PID-sorted set`); return expected; };
const endpointOwnedPids = (endpoint, appPid, daemonPid) => sortedPids([appPid, daemonPid, ...(endpoint?.tauri_descendant_pids ?? []), ...(endpoint?.owned_webkit_services ?? []).map((service) => service.pid)]);
const validateV8Diagnostic = (dir, evidence, manifest) => {
  const listed = evidence.has("evidence/resource-measurement.json");
  const hasDiagnostic = manifest.resource_measurement_diagnostic !== undefined;
  if (!hasDiagnostic && !listed) return;
  if (!hasDiagnostic) fail("V8 resource measurement diagnostic is missing from the manifest");
  if (!listed) fail("V8 resource measurement diagnostic evidence is missing");
  const diagnostic = readEvidence(dir, evidence, "resource-measurement.json");
  if (!equal(manifest.resource_measurement_diagnostic, diagnostic)) fail("V8 resource measurement diagnostic does not reconcile between manifest and evidence");
  if (diagnostic.schema !== "C0IdleResourceDiagnosticV1") fail("V8 resource measurement diagnostic schema is invalid");
  if (diagnostic.classification === "product_failure" && manifest.verdict !== "fail") fail("V8 product resource failure has a non-fail manifest verdict");
  if (diagnostic.classification === "environment_blocked" && manifest.verdict !== "blocked") fail("V8 environment resource condition has a non-blocked manifest verdict");
  const attribution = diagnostic.process_attribution;
  const appPid = diagnostic.app_pid;
  const daemonPid = diagnostic.daemon_pid;
  const endpointChecks = [];
  if ((attribution?.before || attribution?.after) && (![appPid, daemonPid].every((pid) => Number.isInteger(pid) && pid > 0))) fail("V8 resource diagnostic attribution endpoints require app and daemon PIDs");
  for (const [label, endpoint] of [["before", attribution?.before], ["after", attribution?.after]]) {
    if (!endpoint) continue;
    exactSortedPids(endpoint.global_before, `V8 ${label}.global_before`);
    exactSortedPids(endpoint.global_after, `V8 ${label}.global_after`);
    exactSortedPids(endpoint.tauri_descendant_pids, `V8 ${label}.tauri_descendant_pids`);
    exactSortedPids(endpoint.foreign_webkit_pids, `V8 ${label}.foreign_webkit_pids`);
    if (!Array.isArray(endpoint.owned_webkit_services) || endpoint.owned_webkit_services.some((service, index) => !Number.isInteger(service.pid) || service.pid <= 0 || !["WebContent", "Networking", "GPU"].includes(service.role) || (index > 0 && endpoint.owned_webkit_services[index - 1].pid >= service.pid))) fail(`V8 ${label}.owned_webkit_services is not canonical`);
    const capture = processMembershipComparison(endpoint.global_before, endpoint.global_after, "global_webkit_capture_changed");
    if (!equal(endpoint.capture_comparison, capture)) fail(`V8 ${label}.capture_comparison does not match the canonical comparator`);
    const foreign = sortedPids(endpoint.global_after.filter((pid) => !endpoint.owned_webkit_services.some((service) => service.pid === pid)));
    if (!equal(endpoint.foreign_webkit_pids, foreign)) fail(`V8 ${label}.foreign_webkit_pids is not the exact global-minus-owned derivation`);
    endpointChecks.push({ label, endpoint, owned: endpointOwnedPids(endpoint, appPid, daemonPid), foreign });
  }
  if (endpointChecks.length === 2) {
    const owned = processMembershipComparison(endpointChecks[0].owned, endpointChecks[1].owned, "process_set_changed");
    const foreign = processMembershipComparison(endpointChecks[0].foreign, endpointChecks[1].foreign, "foreign_webkit_process_set_changed");
    if (!equal(attribution.owned_comparison, owned)) fail("V8 owned attribution comparison does not match the canonical comparator");
    if (!equal(attribution.foreign_comparison, foreign)) fail("V8 foreign attribution comparison does not match the canonical comparator");
  } else if (attribution.status === "attributed" && diagnostic.stage === "measured_window") fail("V8 measured-window diagnostic does not contain both attribution endpoints");
  let window = attribution.status === "unavailable" ? { stable: false, violations: diagnostic.window_comparison?.violations ?? [] } : diagnostic.window_comparison;
  if (Array.isArray(diagnostic.before) && Array.isArray(diagnostic.after)) {
    const recomputed = processSnapshotComparison(diagnostic.before, diagnostic.after);
    if (!equal(window, recomputed)) fail("V8 measured-window comparison does not match the canonical comparator");
    window = recomputed;
  }
  const settlingViolations = (diagnostic.settling?.snapshots ?? []).flatMap((snapshot) => snapshot.violations ?? []);
  const ownedSettlingViolations = settlingViolations.filter((entry) => !["foreign_webkit_process_set_changed", "global_webkit_capture_changed", "webkit_attribution_unavailable"].includes(entry.code));
  const ownedViolations = [...(attribution.owned_comparison?.violations ?? []), ...(window?.violations ?? []), ...ownedSettlingViolations];
  const foreignViolations = attribution.foreign_comparison?.violations ?? [];
  const attributionViolations = attribution.status === "unavailable" ? [{ code: diagnostic.code, field: "process_attribution", before: true, after: false }] : [];
  const environmentCodes = ["foreign_webkit_process_set_changed", "global_webkit_capture_changed", "webkit_attribution_unavailable", "rusage_unavailable", "measurement_observation_unavailable", "quiescence_not_reached"];
  const expectedClassification = attribution.status === "unavailable" || environmentCodes.includes(diagnostic.code) || (!ownedViolations.length && (foreignViolations.length > 0 || endpointChecks.some(({ endpoint }) => endpoint.capture_comparison?.violations?.length) || settlingViolations.some((entry) => environmentCodes.includes(entry.code)))) ? "environment_blocked" : ownedViolations.length || diagnostic.code === "resource_budget_exceeded" ? "product_failure" : undefined;
  if (!expectedClassification) fail("V8 resource diagnostic has stable owned and foreign comparisons but reports a failure or block");
  if (diagnostic.classification !== expectedClassification) fail(`V8 resource diagnostic classification is ${diagnostic.classification}, expected ${expectedClassification}`);
  const expectedOutcome = expectedClassification === "product_failure" ? "product_failure" : "environment_blocked";
  if (attribution.outcome !== expectedOutcome) fail(`V8 resource diagnostic attribution outcome is ${attribution.outcome}, expected ${expectedOutcome}`);
  const derivedViolations = [...attributionViolations, ...ownedViolations, ...foreignViolations, ...endpointChecks.flatMap(({ endpoint }) => endpoint.capture_comparison.violations)];
  if (diagnostic.violations?.length && derivedViolations.length && !equal(diagnostic.violations, derivedViolations)) fail("V8 recorded resource violations do not reconcile with canonical comparisons");
  const expectedViolations = (diagnostic.violations?.length ? diagnostic.violations : derivedViolations).sort((left, right) => (left.pid ?? Number.MAX_SAFE_INTEGER) - (right.pid ?? Number.MAX_SAFE_INTEGER) || String(left.code).localeCompare(String(right.code)) || String(left.field ?? "").localeCompare(String(right.field ?? "")));
  const expectedMessage = `idle resource measurement ${expectedClassification === "product_failure" ? "failed" : "blocked"}: ${JSON.stringify({ stage: diagnostic.stage, violations: expectedViolations })}`;
  if (diagnostic.message !== expectedMessage) fail("V8 resource diagnostic message does not reconcile with canonical violations");
};
const validateV10Diagnostic = (dir, evidence, manifest) => {
  const listed = evidence.has("evidence/resource-measurement.json");
  const hasDiagnostic = manifest.resource_measurement_diagnostic !== undefined;
  if (!hasDiagnostic && !listed) return;
  if (!hasDiagnostic || !listed) fail("V10 resource measurement diagnostic and evidence must be paired");
  const diagnostic = readEvidence(dir, evidence, "resource-measurement.json");
  if (!equal(manifest.resource_measurement_diagnostic, diagnostic)) fail("V10 resource measurement diagnostic does not reconcile between manifest and evidence");
  if (diagnostic.schema !== "C0IdleResourceDiagnosticV2") fail("V10 resource measurement diagnostic schema is invalid");
  if (diagnostic.classification === "product_failure" && manifest.verdict !== "fail") fail("V10 product resource failure has a non-fail manifest verdict");
  if (diagnostic.classification === "environment_blocked" && manifest.verdict !== "blocked") fail("V10 environment resource condition has a non-blocked manifest verdict");
};
const validateV8SuccessMeasurement = (measurement) => {
  if (measurement.schema !== "C0IdleResourceMeasurementV2") fail("V8 resource measurement schema is not V2");
  const attribution = measurement.process_attribution;
  if (attribution?.status !== "attributed" || attribution.outcome !== "accepted" || !attribution.before || !attribution.after) fail("V8 successful measurement attribution is incomplete");
  const endpoints = [attribution.before, attribution.after];
  for (const [index, endpoint] of endpoints.entries()) {
    exactSortedPids(endpoint.global_before, `V8 endpoint ${index}.global_before`);
    exactSortedPids(endpoint.global_after, `V8 endpoint ${index}.global_after`);
    exactSortedPids(endpoint.tauri_descendant_pids, `V8 endpoint ${index}.tauri_descendant_pids`);
    exactSortedPids(endpoint.foreign_webkit_pids, `V8 endpoint ${index}.foreign_webkit_pids`);
    if (endpoint.capture_comparison.stable !== true || endpoint.capture_comparison.violations.length) fail(`V8 endpoint ${index} global capture is not stable`);
    const missingOwned = endpoint.owned_webkit_services.map((service) => service.pid).filter((pid) => !endpoint.global_after.includes(pid));
    if (missingOwned.length) fail(`V8 endpoint ${index} contains owned WebKit PIDs outside the global witness: ${missingOwned.join(",")}`);
    const derivedForeign = sortedPids(endpoint.global_after.filter((pid) => !endpoint.owned_webkit_services.some((service) => service.pid === pid)));
    if (JSON.stringify(endpoint.foreign_webkit_pids) !== JSON.stringify(derivedForeign)) fail(`V8 endpoint ${index} foreign derivation is not exact`);
    if (endpoint.owned_webkit_services.some((service, serviceIndex) => !["WebContent", "Networking", "GPU"].includes(service.role) || service.pid <= 0 || (serviceIndex > 0 && endpoint.owned_webkit_services[serviceIndex - 1].pid >= service.pid))) fail(`V8 endpoint ${index} WebKit services are not canonical`);
  }
  const ownedBefore = endpointOwnedPids(attribution.before, measurement.app_pid, measurement.daemon_pid);
  const ownedAfter = endpointOwnedPids(attribution.after, measurement.app_pid, measurement.daemon_pid);
  const owned = processMembershipComparison(ownedBefore, ownedAfter, "process_set_changed");
  const foreign = processMembershipComparison(attribution.before.foreign_webkit_pids, attribution.after.foreign_webkit_pids, "foreign_webkit_process_set_changed");
  if (!equal(attribution.owned_comparison, owned) || !equal(attribution.foreign_comparison, foreign) || !owned.stable || !foreign.stable) fail("V8 successful attribution comparisons are not stable canonical comparisons");
  const expectedPids = ownedAfter;
  if (JSON.stringify(measurement.pids) !== JSON.stringify(expectedPids)) fail("V8 measured PID union is not app plus daemon plus descendants plus attributed WebKit");
  if (JSON.stringify(measurement.owned_webkit_pids) !== JSON.stringify(attribution.after.owned_webkit_services.map((service) => service.pid)) || JSON.stringify(measurement.tauri_descendant_pids) !== JSON.stringify(attribution.after.tauri_descendant_pids)) fail("V8 measured membership does not match the after attribution endpoint");
  const window = processSnapshotComparison(measurement.before, measurement.after);
  if (!equal(measurement.window_comparison, window) || !window.stable) fail("V8 measured-window comparison is not stable and canonical");
};
const checkScreenshot = (dir, evidence, label, path, expectedDigest, rgbColours = []) => {
  if (!safe(path) || !evidence.has(path)) fail(`${label} screenshot is not a listed evidence file`);
  const bytes = readFileSync(join(dir, path));
  const image = decodePng(bytes, rgbColours);
  if (!image.nonUniform) fail(`${label} screenshot pixels are uniform`);
  const digest = fileSha(join(dir, path));
  if (image.width < 200 || image.height < 100 || evidence.get(path)?.sha256 !== digest || (expectedDigest !== undefined && expectedDigest !== digest)) fail(`${label} screenshot digest or dimensions are not content-bound`);
  return image;
};
const decodePng = (bytes, rgbColours = []) => {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!bytes.subarray(0, 8).equals(signature)) fail("PNG signature is invalid");
  let offset = 8; let width; let height; let bitDepth; let colourType; let interlace; let palette; let transparency; const idat = [];
  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) fail("PNG chunk is truncated");
    const length = bytes.readUInt32BE(offset); const type = bytes.subarray(offset + 4, offset + 8).toString("ascii");
    const end = offset + 12 + length; if (end > bytes.length) fail("PNG chunk data is truncated");
    const data = bytes.subarray(offset + 8, offset + 8 + length); const expected = bytes.readUInt32BE(offset + 8 + length);
    let crc = 0xffffffff; for (const byte of Buffer.concat([Buffer.from(type), data])) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0); } crc = (crc ^ 0xffffffff) >>> 0;
    if (crc !== expected) fail("PNG chunk CRC is invalid");
    if (type === "IHDR") { if (length !== 13) fail("PNG IHDR is invalid"); width = data.readUInt32BE(0); height = data.readUInt32BE(4); bitDepth = data[8]; colourType = data[9]; interlace = data[12]; }
    if (type === "PLTE") { if (length === 0 || length % 3 !== 0) fail("PNG palette is invalid"); palette = Buffer.from(data); }
    if (type === "tRNS") transparency = Buffer.from(data);
    if (type === "IDAT") idat.push(data);
    if (type === "IEND") { if (end !== bytes.length) fail("PNG contains trailing data"); break; }
    offset = end;
  }
  if (!width || !height || bitDepth !== 8 || interlace !== 0 || ![0, 2, 3, 4, 6].includes(colourType) || (colourType === 3 && !palette) || !idat.length) fail("PNG format is unsupported or incomplete");
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType]; const stride = width * channels; const decoded = inflateSync(Buffer.concat(idat));
  if (decoded.length !== height * (stride + 1)) fail("PNG scanlines are truncated");
  const coloursToCount = new Map(rgbColours.map((colour) => { const [red, green, blue] = colour.split(",").map(Number); return [(red << 16) | (green << 8) | blue, colour]; })); const rgbCounts = new Map(rgbColours.map((colour) => [colour, 0]));
  let previous = Buffer.alloc(stride); let cursor = 0; let firstPixelChannels = 0; let firstPixel0; let firstPixel1; let firstPixel2; let firstPixel3; let nonUniform = false;
  for (let row = 0; row < height; row++) { const filter = decoded[cursor++]; const current = Buffer.from(decoded.subarray(cursor, cursor + stride)); cursor += stride;
    for (let i = 0; i < stride; i++) { const left = i >= channels ? current[i - channels] : 0; const up = previous[i] ?? 0; const upperLeft = i >= channels ? previous[i - channels] : 0; if (filter === 1) current[i] = (current[i] + left) & 255; else if (filter === 2) current[i] = (current[i] + up) & 255; else if (filter === 3) current[i] = (current[i] + Math.floor((left + up) / 2)) & 255; else if (filter === 4) { const p = left + up - upperLeft; const pa = Math.abs(p - left); const pb = Math.abs(p - up); const pc = Math.abs(p - upperLeft); current[i] = (current[i] + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upperLeft)) & 255; } else if (filter !== 0) fail("PNG filter is invalid"); }
    for (let column = 0; column < width; column++) {
      const pixelOffset = column * channels;
      let red; let green; let blue; let alpha;
      if (colourType === 3) {
        const paletteIndex = current[pixelOffset]; const paletteOffset = paletteIndex * 3;
        if (paletteOffset + 3 > palette.length) fail("PNG palette index is invalid");
        red = palette[paletteOffset]; green = palette[paletteOffset + 1]; blue = palette[paletteOffset + 2];
        alpha = transparency?.[paletteIndex] ?? 255;
      } else {
        red = current[pixelOffset];
        if (colourType === 0 || colourType === 4) { green = red; blue = red; }
        else { green = current[pixelOffset + 1]; blue = current[pixelOffset + 2]; }
      }
      if (coloursToCount.size) { const rgbKey = (red << 16) | (green << 8) | blue; const rgbColour = coloursToCount.get(rgbKey); if (rgbColour !== undefined) rgbCounts.set(rgbColour, rgbCounts.get(rgbColour) + 1); }
      if (firstPixelChannels === 0) {
        firstPixelChannels = colourType === 3 ? 4 : channels;
        firstPixel0 = colourType === 3 ? red : current[pixelOffset];
        firstPixel1 = colourType === 3 ? green : current[pixelOffset + 1];
        firstPixel2 = colourType === 3 ? blue : current[pixelOffset + 2];
        firstPixel3 = colourType === 3 ? alpha : current[pixelOffset + 3];
      } else if (!nonUniform) {
        if (colourType === 3) nonUniform = red !== firstPixel0 || green !== firstPixel1 || blue !== firstPixel2 || alpha !== firstPixel3;
        else for (let channel = 0; channel < channels; channel++) { const firstValue = channel === 0 ? firstPixel0 : channel === 1 ? firstPixel1 : channel === 2 ? firstPixel2 : firstPixel3; if (current[pixelOffset + channel] !== firstValue) { nonUniform = true; break; } }
      }
    }
    previous = current;
  }
  return { width, height, nonUniform, rgbCounts };
};
const checkBundle = async (dir, tierB) => {
  const manifestPath = join(dir, "manifest.json"); const inventoryPath = join(dir, "artifact_inventory.json");
  if (!existsSync(manifestPath) || !existsSync(inventoryPath)) fail("manifest.json and artifact_inventory.json are required");
   const manifest = parse(manifestPath); const inventory = parse(inventoryPath); const legacyArchive = manifest.schema === "LiveProofV1" && manifest.commit_sha !== currentCommit;
   const resourceProfile = resourceProfileForDigest(inventory.resource_profile_sha256);
   if (tierB && (dir.split(sep).at(-1) !== inventory.artifact_set_sha256 || dir.split(sep).at(-1) !== manifest.artifact_set_sha256)) fail("artifact selector, bundle basename, manifest and inventory artifact sets disagree");
   validateWithSchema(manifest, legacyArchive);
   if (manifest.schema === "LiveProofC1V1") return checkC1Proof({ ...c1ProofOptions(dir, manifest, inventory, tierB), within: (path) => within(dir, path), walk: (listed) => { const visit = (base, prefix = "") => { for (const entry of readdirSync(base, { withFileTypes: true })) { const path = prefix ? `${prefix}/${entry.name}` : entry.name; if (entry.isDirectory()) visit(join(base, entry.name), path); else if (!listed.has(path)) fail(`unlisted proof file ${path}`); } }; visit(dir); } });
   if (manifest.schema === "LiveProofC2V1") return checkC2Proof({ ...c1ProofOptions(dir, manifest, inventory, tierB), within: (path) => within(dir, path), walk: (listed) => { const visit = (base, prefix = "") => { for (const entry of readdirSync(base, { withFileTypes: true })) { const path = prefix ? `${prefix}/${entry.name}` : entry.name; if (entry.isDirectory()) visit(join(base, entry.name), path); else if (!listed.has(path)) fail(`unlisted proof file ${path}`); } }; visit(dir); } });
     const version = liveProofVersion(manifest.schema);
   if (artifactRoot && version >= 7 && version < currentLiveProofVersion) fail("live proof schema is not current for acceptance");
   if (version >= 2) { rejectPrivateData(manifest, "manifest"); rejectPrivateData(inventory, "artifact inventory"); }
   if (!inventory.sizes || Object.values(inventory.sizes).some((value) => typeof value === "object" ? Object.values(value).some((size) => !Number.isInteger(size) || size < 0) : !Number.isInteger(value) || value < 0)) fail("inventory sizes are missing or invalid");
   if (version >= 2 && (!inventory.release_status || !inventory.signing || !inventory.notarization || !/^[0-9a-f]{64}$/.test(inventory.resource_profile_sha256 ?? ""))) fail("legacy artifact inventory digest shape is not accepted");
   if (version >= 3 && !resourceProfile) fail("inventory resource profile digest is not recognized");
  if (!Array.isArray(inventory.artifacts) || inventory.artifacts.length !== 2 || inventory.artifacts.filter((entry) => entry.relative_path.endsWith(".dmg")).length !== 1 || inventory.artifacts.filter((entry) => entry.relative_path.endsWith(".tgz")).length !== 1) fail("C0 inventory must contain exactly one DMG and one npm tarball");
  for (const artifact of inventory.artifacts) {
    if (!safe(artifact.relative_path) || !/^[0-9a-f]{64}$/.test(artifact.sha256)) fail("invalid artifact path or digest");
    if (tierB && artifactRoot && (!within(artifactRoot, artifact.relative_path) || !existsSync(join(artifactRoot, artifact.relative_path)) || fileSha(join(artifactRoot, artifact.relative_path)) !== artifact.sha256)) fail(`artifact mismatch ${artifact.relative_path}`);
  }
   if (version >= 2 && (inventoryDigest(inventory) !== inventory.artifact_set_sha256 || manifest.artifact_set_sha256 !== inventory.artifact_set_sha256)) fail("artifact-set digest is not content-bound");
  if (manifest.artifacts && (manifest.artifacts.dmg_sha256 !== inventory.artifacts.find((entry) => entry.relative_path.endsWith(".dmg"))?.sha256 || manifest.artifacts.npm_sha256 !== inventory.artifacts.find((entry) => entry.relative_path.endsWith(".tgz"))?.sha256 || manifest.artifacts.daemon_sidecar_sha256 !== inventory.daemon_sidecar_sha256 || manifest.artifacts.ui_build_sha256 !== inventory.ui_build_sha256 || manifest.artifacts.resource_profile_sha256 !== inventory.resource_profile_sha256)) fail("manifest artifact digests are not inventory-bound");
  const inventorySizesForManifest = version === 2
    ? Object.fromEntries(Object.entries(inventory.sizes).filter(([key]) => key !== "npm_bytes"))
    : inventory.sizes;
  if (manifest.artifact_sizes && !equal(manifest.artifact_sizes, inventorySizesForManifest)) fail("manifest artifact sizes are not inventory-bound");
   if (version >= 3 && tierB && artifactRoot) {
     const dmg = inventory.artifacts.find((entry) => entry.relative_path.endsWith(".dmg"));
     const npm = inventory.artifacts.find((entry) => entry.relative_path.endsWith(".tgz"));
     if (inventory.sizes.dmg_bytes !== fileSize(join(artifactRoot, dmg.relative_path)) || inventory.sizes.npm_bytes !== fileSize(join(artifactRoot, npm.relative_path))) fail("inventory artifact sizes do not match artifact files");
     if (Object.entries({ app_bytes: inventory.sizes.app_bytes, dmg_bytes: inventory.sizes.dmg_bytes, tauri_executable_bytes: inventory.sizes.tauri_executable_bytes, daemon_sidecar_bytes: inventory.sizes.daemon_sidecar_bytes, shared_ui_bytes: inventory.sizes.shared_ui_bytes }).some(([key, value]) => value > resourceProfile.budgets[key])) fail("release artifact size exceeds resource profile ceiling");
   }
  if (Date.parse(manifest.finished_at) < Date.parse(manifest.started_at)) fail("proof timestamps are invalid");
  const evidence = new Map();
  if (!Array.isArray(manifest.evidence_files) || manifest.evidence_files.length === 0) fail("evidence_files are required");
  for (const entry of manifest.evidence_files) { if (!safe(entry.path) || !/^[0-9a-f]{64}$/.test(entry.sha256) || evidence.has(entry.path)) fail("invalid evidence entry"); const path = join(dir, entry.path); if (!within(dir, entry.path) || !existsSync(path) || !lstatSync(path).isFile() || fileSha(path) !== entry.sha256) fail(`evidence mismatch ${entry.path}`); evidence.set(entry.path, entry); }
  const listed = new Set(["manifest.json", "artifact_inventory.json", ...evidence.keys()]);
  const walk = (base, prefix = "") => { for (const entry of readdirSync(base, { withFileTypes: true })) { const path = prefix ? `${prefix}/${entry.name}` : entry.name; if (entry.isDirectory()) walk(join(base, entry.name), path); else if (!listed.has(path)) fail(`unlisted proof file ${path}`); } };
   walk(dir);
    for (const entry of evidence.values()) if (entry.path.endsWith(".png")) { decodePng(readFileSync(join(dir, entry.path))); if (version >= 3) { const projectionPath = entry.path.replace(/\.png$/, ".json"); if (!evidence.has(projectionPath)) fail(`screenshot projection is not a listed evidence file: ${entry.path}`); const projection = parse(join(dir, projectionPath)); rejectPrivateData(projection, projectionPath); if (typeof projection.rendered_text !== "string" || typeof projection.indicator_color !== "string") fail(`screenshot projection is incomplete: ${entry.path}`); } }
    if (containsHostPath(manifest) || [...evidence.values()].filter((entry) => entry.path.endsWith(".json")).some((entry) => containsHostPath(parse(join(dir, entry.path))))) fail("bundle contains an unredacted host path");
    if (version >= 2) for (const entry of evidence.values()) if (!entry.path.endsWith(".png")) rejectPrivateData(parse(join(dir, entry.path)), entry.path);
    if (artifactRoot && version !== currentLiveProofVersion) fail("live proof schema is not current for acceptance");
    if (legacyArchive) return "structural";
   if (version === 2 && manifest.verdict === "pass") return "structural";
   if (tierB) {
    if (manifest.milestone !== "C0-LIVE" || manifest.commit_sha !== inventory.source_commit || manifest.plan_sha256 !== fileSha(join(root, "docs/PLAN.md"))) fail("manifest is not bound to the current plan and source");
    try {
      const options = { cwd: root, stdio: ["ignore", "ignore", "ignore"], timeoutMs: 10_000, label: "live proof Git ancestry check" };
      await runOwnedCommand("git", ["cat-file", "-e", `${manifest.commit_sha}^{commit}`], options);
      await runOwnedCommand("git", ["merge-base", "--is-ancestor", manifest.commit_sha, "HEAD"], options);
    } catch { fail("manifest source commit is missing or is not an ancestor of the evidence HEAD"); }
    if (inventory.schema !== "ReleaseArtifactInventoryV3" || inventory.platform !== "darwin-arm64" || !/^[0-9a-f]{40}$/.test(inventory.source_commit ?? "") || inventory.release_status !== "Developer Preview — not notarized" || inventory.signing !== "ad-hoc" || inventory.notarization !== "not_run" || !isKnownResourceProfileDigest(inventory.resource_profile_sha256)) fail("inventory release metadata or resource profile is not current and content-bound");
     if (manifest.expires_at && Date.parse(manifest.expires_at) <= Date.now()) fail("proof is expired");
   }
   if (version < 2) return "structural";
   if (version >= 4 && manifest.verdict === "pass") {
     const preflight = readEvidence(dir, evidence, "preflight.json");
     if (version >= 5) checkChecklist("clean-state preflight", [
       { label: "preflight.production.label_loaded", pass: preflight.production?.label_loaded === false, observed: preflight.production?.label_loaded, expected: false },
       { label: "preflight.production.plist_exists", pass: preflight.production?.plist_exists === false, observed: preflight.production?.plist_exists, expected: false },
       { label: "preflight.production.control_socket_exists", pass: preflight.production?.control_socket_exists === false, observed: preflight.production?.control_socket_exists, expected: false },
       { label: "preflight.production.data_directory_exists", pass: preflight.production?.data_directory_exists === false, observed: preflight.production?.data_directory_exists, expected: false },
       { label: "preflight.production.install_destination.exists", pass: preflight.production?.install_destination?.exists === false, observed: preflight.production?.install_destination?.exists, expected: false },
     ]); else checkChecklist("clean-state preflight", [
       { label: "preflight.production_label_loaded", pass: preflight.production_label_loaded === false, observed: preflight.production_label_loaded, expected: false },
       { label: "preflight.production_plist_exists", pass: preflight.production_plist_exists === false, observed: preflight.production_plist_exists, expected: false },
       { label: "preflight.configured_socket_exists", pass: preflight.configured_socket_exists === false, observed: preflight.configured_socket_exists, expected: false },
       { label: "preflight.configured_data_location_exists", pass: preflight.configured_data_location_exists === false, observed: preflight.configured_data_location_exists, expected: false },
     ]);
   }
  if (version === 8 && (manifest.resource_measurement_diagnostic !== undefined || (manifest.verdict !== "pass" && evidence.has("evidence/resource-measurement.json")))) validateV8Diagnostic(dir, evidence, manifest);
  if (version === 9 && (manifest.resource_measurement_diagnostic !== undefined || (manifest.verdict !== "pass" && evidence.has("evidence/resource-measurement.json")))) validateV9Diagnostic(dir, evidence, manifest, fail);
  if (version === 10 && (manifest.resource_measurement_diagnostic !== undefined || (evidence.has("evidence/resource-measurement.json") && readEvidence(dir, evidence, "resource-measurement.json").schema === "C0IdleResourceDiagnosticV2"))) validateV10Diagnostic(dir, evidence, manifest);
   if (manifest.verdict === "blocked") return "blocked";
  if (manifest.verdict !== "pass") return "fail";
  for (const name of requiredEvidence) readEvidence(dir, evidence, name);
  const browser = readEvidence(dir, evidence, "public-browser.json"); const tauri = readEvidence(dir, evidence, "tauri-ui.json"); const security = readEvidence(dir, evidence, "browser-security.json"); const owner = readEvidence(dir, evidence, "owner-snapshots.json"); const transcript = readEvidence(dir, evidence, "public-transcript.json"); const npx = readEvidence(dir, evidence, "npx-real-browser-open.json"); const measurement = readEvidence(dir, evidence, "resource-measurement.json"); const lifecycle = readEvidence(dir, evidence, "lifecycle.json"); const cleanup = readEvidence(dir, evidence, "cleanup.json"); const release = readEvidence(dir, evidence, "release.json");
  if (version === 10) {
    validateEvidenceSchema("public-browser.json", browser.public_handoff, evidenceSchemas.get("BrowserOpenReceiptV1"));
    validateEvidenceSchema("npx-real-browser-open.json", npx, evidenceSchemas.get("NpxRealBrowserOpenSmokeV2"));
    checkChecklist("V10 installed public browser handoff", [
      { label: "public_command", pass: browser.public_command === "installed enclavis-connect open", observed: browser.public_command, expected: "installed enclavis-connect open" },
      { label: "public_handoff.status", pass: browser.public_handoff.status === "pass", observed: browser.public_handoff.status, expected: "pass" },
      { label: "public_handoff.mechanism", pass: browser.public_handoff.mechanism === "macos-open-command", observed: browser.public_handoff.mechanism, expected: "macos-open-command" },
      { label: "public_handoff.open_exit_status", pass: browser.public_handoff.open_exit_status === 0, observed: browser.public_handoff.open_exit_status, expected: 0 },
      { label: "public_handoff.session_issued", pass: browser.public_handoff.session_issued === true, observed: browser.public_handoff.session_issued, expected: true },
      { label: "public_handoff.raw_capability_persisted", pass: browser.public_handoff.raw_capability_persisted === false, observed: browser.public_handoff.raw_capability_persisted, expected: false },
    ]);
    checkChecklist("V10 installed owned browser", [
      { label: "owned_render_observation.owner", pass: browser.owned_render_observation.owner === "connectd", observed: browser.owned_render_observation.owner, expected: "connectd" },
    ]);
    const receiptTimes = [browser.public_handoff, npx.public_handoff].map((receipt) => [Date.parse(receipt.issued_at), Date.parse(receipt.open_returned_at), Date.parse(receipt.redeemed_at)]);
    if (receiptTimes.some(([issued, opened, redeemed]) => ![issued, opened, redeemed].every(Number.isFinite) || issued > opened || opened > redeemed)) fail("V10 public browser handoff timestamps are invalid");
    checkChecklist("V10 npx public browser handoff", [
      { label: "npx.public_handoff.redemption.redeemed", pass: npx.public_handoff.redemption?.redeemed === true, observed: npx.public_handoff.redemption?.redeemed, expected: true },
      { label: "npx.public_handoff.redemption.session_issued", pass: npx.public_handoff.redemption?.session_issued === true, observed: npx.public_handoff.redemption?.session_issued, expected: true },
    ]);
    if (npx.public_handoff.redemption.redeemed_at !== npx.public_handoff.redeemed_at) fail("V10 npx public browser handoff redemption timestamp does not reconcile");
    if (npx.public_handoff.ticket_sha256 === npx.owned_render_observation.ticket_sha256) fail("V10 browser process separation: npx.public_handoff.ticket_sha256 differs from npx.owned_render_observation.ticket_sha256 observed=false expected=true");
    checkChecklist("V10 owned browser render observation", [
      { label: "npx.owned_render_observation.isolated_profile", pass: npx.owned_render_observation.isolated_profile === true, observed: npx.owned_render_observation.isolated_profile, expected: true },
      { label: "npx.owned_render_observation.owned_child", pass: npx.owned_render_observation.owned_child === true, observed: npx.owned_render_observation.owned_child, expected: true },
      { label: "npx.owned_render_observation.child_pid", pass: Number.isInteger(npx.owned_render_observation.child_pid) && npx.owned_render_observation.child_pid > 0, observed: npx.owned_render_observation.child_pid, expected: "positive integer" },
      { label: "npx.owned_render_observation.child_start_identity", pass: typeof npx.owned_render_observation.child_start_identity === "string" && npx.owned_render_observation.child_start_identity.length > 0, observed: npx.owned_render_observation.child_start_identity, expected: "non-empty start identity" },
    ]);
  }
  const acceptance = version >= 4 ? manifest.acceptance_observations : undefined;
  if (version >= 4) {
    const acceptanceEvidence = readEvidence(dir, evidence, "acceptance-observations.json");
    const preflightEvidence = readEvidence(dir, evidence, "preflight.json");
    if (!equal(acceptanceEvidence, acceptance) || !equal(preflightEvidence, acceptance?.preflight)) fail("acceptance observations do not reconcile with listed raw evidence");
    checkChecklist("acceptance observations", [
      { label: "lock.initial", pass: acceptance?.lock_probes?.initial === "contended", observed: acceptance?.lock_probes?.initial, expected: "contended" },
      { label: "lock.recovery", pass: acceptance?.lock_probes?.recovery === "contended", observed: acceptance?.lock_probes?.recovery, expected: "contended" },
      { label: "lock.terminal", pass: acceptance?.lock_probes?.terminal === "acquired", observed: acceptance?.lock_probes?.terminal, expected: "acquired" },
    ]);
    checkExecutableSet("initial", acceptance?.process_executable_hashes?.initial, inventory.app_executable_sha256, inventory.daemon_sidecar_sha256);
    checkExecutableSet("recovery", acceptance?.process_executable_hashes?.recovery, inventory.app_executable_sha256, inventory.daemon_sidecar_sha256);
    checkListenerObservation("initial", acceptance?.listener_observations?.initial, measurement.daemon_pid, version >= 5);
    checkListenerObservation("recovery", acceptance?.listener_observations?.recovery, lifecycle.recovered_pid, version >= 5);
    if (!equal(networkFacts(acceptance?.listener_observations?.initial), networkFacts(measurement.network))) fail("initial listener observations do not reconcile with resource measurement");
  }
    const releaseArtifactSizesMatch = equal(manifest.artifact_sizes, release.artifact_sizes);
    checkChecklist("release evidence", [
      { label: "release.status", pass: manifest.release.status === release.release_status, observed: release.release_status, expected: manifest.release.status },
      { label: "release.signing", pass: manifest.release.signing === release.signing, observed: release.signing, expected: manifest.release.signing },
      { label: "release.notarization", pass: manifest.release.notarization === release.notarization, observed: release.notarization, expected: manifest.release.notarization },
      { label: "release.c5_claim_eligible", pass: manifest.release.c5_claim_eligible === release.c5_claim_eligible, observed: release.c5_claim_eligible, expected: manifest.release.c5_claim_eligible },
      { label: "release.artifact_sizes", pass: releaseArtifactSizesMatch, observed: releaseArtifactSizesMatch, expected: true },
      { label: "release.dmg_sha256", pass: manifest.artifacts.dmg_sha256 === release.dmg_sha256, observed: release.dmg_sha256, expected: manifest.artifacts.dmg_sha256 },
      { label: "release.npm_sha256", pass: manifest.artifacts.npm_sha256 === release.npm_sha256, observed: release.npm_sha256, expected: manifest.artifacts.npm_sha256 },
      { label: "release.daemon_sidecar_sha256", pass: manifest.artifacts.daemon_sidecar_sha256 === release.daemon_sidecar_sha256, observed: release.daemon_sidecar_sha256, expected: manifest.artifacts.daemon_sidecar_sha256 },
      { label: "release.ui_build_sha256", pass: manifest.artifacts.ui_build_sha256 === release.ui_build_sha256, observed: release.ui_build_sha256, expected: manifest.artifacts.ui_build_sha256 },
      { label: "release.resource_profile_sha256", pass: manifest.artifacts.resource_profile_sha256 === release.resource_profile_sha256, observed: release.resource_profile_sha256, expected: manifest.artifacts.resource_profile_sha256 },
    ]);
  if (version === 8 && !equal(manifest.resource_measurement, measurement)) fail("resource measurement evidence does not reconcile with the manifest");
  if (version === 8) validateV8SuccessMeasurement(measurement);
  if (version === 9 || version === 10) validateV9SuccessMeasurement(measurement, fail);
  if (version < 8 && (measurement.app_pid <= 0 || measurement.daemon_pid <= 0 || !measurement.webkit_child_pids?.length || new Set(measurement.pids).size !== measurement.pids.length || ![measurement.app_pid, measurement.daemon_pid, ...measurement.webkit_child_pids].every((pid) => measurement.pids.includes(pid)))) fail("resource evidence does not cover the app, connectd, and WebKit processes");
    if (measurement.actual_window_ms < measurement.window_ms) fail("idle resource window is invalid");
     if (version >= 3 && measurement.window_ms !== resourceProfile.idle_window_ms) fail("idle resource window is not bound to the resource profile");
    if (!measurement.budgets || typeof measurement.budgets !== "object") fail("idle resource budgets are missing from the bundle");
     if (version >= 3 && !equal(measurement.budgets, resourceProfile.budgets)) fail("idle resource budgets are not bound to the resource profile");
    const measuredPids = new Set(measurement.pids);
    const beforePids = new Set(measurement.before.map((sample) => sample.pid));
    const afterPids = new Set(measurement.after.map((sample) => sample.pid));
    if (version < 8 && (measurement.before.length !== beforePids.size || measurement.after.length !== afterPids.size || beforePids.size !== afterPids.size || beforePids.size !== measuredPids.size || [...beforePids].some((pid) => !afterPids.has(pid) || !measuredPids.has(pid)))) fail("idle resource process set changed during the measured window");
    const beforeByPid = Object.fromEntries(measurement.before.map((sample) => [sample.pid, sample]));
    const afterByPid = Object.fromEntries(measurement.after.map((sample) => [sample.pid, sample]));
    for (const pid of measuredPids) if (beforeByPid[pid].process_start_identity !== afterByPid[pid].process_start_identity) fail(`idle resource process identity changed for pid ${pid}`);
    if (version >= 4) {
      const executableChecks = [];
      for (const [role, pid, expected] of [["tauri", measurement.app_pid, inventory.app_executable_sha256], ["daemon", measurement.daemon_pid, inventory.daemon_sidecar_sha256]]) {
        const beforeHash = beforeByPid[pid]?.executable_sha256;
        const afterHash = afterByPid[pid]?.executable_sha256;
        executableChecks.push({ label: `measurement.${role}.before_executable_sha256`, pass: beforeHash === expected, observed: beforeHash, expected }, { label: `measurement.${role}.after_executable_sha256`, pass: afterHash === expected, observed: afterHash, expected });
      }
      checkChecklist("PID executable identities", executableChecks);
    }
    if (!Array.isArray(measurement.per_pid_deltas) || measurement.per_pid_deltas.length !== measuredPids.size || measurement.per_pid_deltas.some((delta) => !measuredPids.has(delta.pid) || delta.process_start_identity_before === null || delta.process_start_identity_after === null || delta.process_start_identity_before !== delta.process_start_identity_after || delta.disk_read_bytes_before === null || delta.disk_write_bytes_before === null || delta.disk_read_bytes_delta !== delta.disk_read_bytes_after - delta.disk_read_bytes_before || delta.disk_write_bytes_delta !== delta.disk_write_bytes_after - delta.disk_write_bytes_before)) fail("idle resource per-process deltas do not reconcile with the measured process window");
    if (version >= 4 && measurement.per_pid_deltas.some((delta) => delta.executable_sha256_before !== delta.executable_sha256_after)) fail("idle resource executable identity deltas do not reconcile with the measured process window");
    const footprintPids = measurement.footprint.samples.map((sample) => sample.pid);
    if (footprintPids.length !== measuredPids.size || new Set(footprintPids).size !== footprintPids.length || footprintPids.some((pid) => !measuredPids.has(pid)) || measurement.footprint.total_phys_footprint_bytes !== measurement.footprint.samples.reduce((sum, sample) => sum + sample.phys_footprint_bytes, 0)) fail("idle resource footprint samples do not cover the measured process set");
       const networkCount = version >= 5
         ? measurement.network.connections.map(parseNetworkConnection).filter((entry) => !isAllowedLoopbackListener(entry, measurement.daemon_pid)).length
         : measurement.network.connections.filter((line) => !/127\.0\.0\.1|\[?::1\]?/.test(line) && !/\(LISTEN\)/.test(line)).length;
       const reconstructed = { process_count: measurement.after.length, total_rss_bytes: measurement.after.reduce((sum, sample) => sum + sample.rss_bytes, 0), cpu_percent_sum_sample: measurement.after.reduce((sum, sample) => sum + sample.cpu_percent, 0), total_phys_footprint_bytes: measurement.footprint.samples.reduce((sum, sample) => sum + sample.phys_footprint_bytes, 0), network_count: networkCount, file_activity_count: measurement.per_pid_deltas.reduce((count, delta) => count + (delta.disk_read_bytes_delta > 0 || delta.disk_write_bytes_delta > 0 ? 1 : 0), 0) };
      if (version >= 3 && (measurement.process_count !== reconstructed.process_count || measurement.total_rss_bytes !== reconstructed.total_rss_bytes || measurement.cpu_percent_sum_sample !== reconstructed.cpu_percent_sum_sample || measurement.footprint.total_phys_footprint_bytes !== reconstructed.total_phys_footprint_bytes || measurement.network.count !== reconstructed.network_count || measurement.file_activity.count !== reconstructed.file_activity_count)) fail("idle resource recorded aggregate does not reconcile with lowest-level samples");
     if (version >= 3 && reconstructed.total_phys_footprint_bytes > resourceProfile.budgets.max_total_footprint_bytes) fail("idle resource physical footprint is over budget");
      const independentlyComputedBudgetPass = reconstructed.process_count <= resourceProfile.budgets.max_process_count && reconstructed.total_rss_bytes <= resourceProfile.budgets.max_total_rss_bytes && reconstructed.cpu_percent_sum_sample <= resourceProfile.budgets.max_cpu_percent_sum && measurement.network.available === true && reconstructed.network_count <= resourceProfile.budgets.max_network_connections && measurement.file_activity.available === true && reconstructed.file_activity_count <= resourceProfile.budgets.max_file_activity_events && reconstructed.total_phys_footprint_bytes <= resourceProfile.budgets.max_total_footprint_bytes;
     if (version >= 3 && measurement.budget_pass !== independentlyComputedBudgetPass) fail("idle resource budget verdict does not reconcile with independent validation");
    if (measurement.settling.outcome !== "quiescent" || measurement.settling.quiescence_ms !== 5000 || measurement.quiescence.outcome !== "accepted" || measurement.quiescence.streak_ms < measurement.settling.quiescence_ms) fail("idle resource quiescence evidence is incomplete");
    if (measurement.network.available !== true || reconstructed.network_count !== 0 || measurement.file_activity.available !== true || reconstructed.file_activity_count !== 0 || contains(measurement, (key, value) => key === "timed_out" && value === true)) fail("idle resource evidence is unavailable, timed out, incomplete, or over budget");
    const tauriExecutableIdentityMatches = Boolean(inventory.app_executable_sha256) && /^[0-9a-f]{64}$/.test(tauri.exact_app_executable_sha256 ?? "") && tauri.exact_app_executable_sha256 === inventory.app_executable_sha256;
    const tauriSidecarIdentityMatches = /^[0-9a-f]{64}$/.test(tauri.exact_sidecar_sha256 ?? "") && tauri.exact_sidecar_sha256 === inventory.daemon_sidecar_sha256;
    const foregroundStatusSnapshotPresent = tauri.foreground_status_snapshot !== null && typeof tauri.foreground_status_snapshot === "object" && !Array.isArray(tauri.foreground_status_snapshot);
    const foregroundStatusSnapshotDigest = foregroundStatusSnapshotPresent ? sha(JSON.stringify(tauri.foreground_status_snapshot)) : null;
    const unavailableProjection = { daemon: "connectd is unavailable", connections: "Unavailable while connectd is stopped", catalogue: "Unavailable while connectd is stopped", agents: "Unavailable while connectd is stopped", indicator: "unavailable", indicator_color: "rgb(224, 122, 122)", transport: "Waiting for the one local owner" };
    const parseRenderedTextProjection = (text, label, observedIndicator, observedColor) => {
      if (typeof text !== "string") fail(`${label} raw rendered text is missing`);
      const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const find = (field, pattern) => {
        const matches = lines.filter((line) => pattern.test(line));
        if (matches.length !== 1) fail(`${label} raw rendered observation does not contain exactly one ${field} line`);
        return matches[0];
      };
      const sectionValue = (field, pattern) => {
        const sectionIndex = lines.findIndex((line) => line === field);
        const value = sectionIndex >= 0 ? lines[sectionIndex + 1] : undefined;
        if (value === undefined || !pattern.test(value)) fail(`${label} raw rendered observation does not contain a valid ${field} line`);
        return value;
      };
      const daemon = find("daemon", /^connectd is (?:healthy|unavailable)$/);
      const healthy = daemon === "connectd is healthy";
      const projection = {
        daemon,
        connections: sectionValue("Connections", /^(?:Unavailable while connectd is stopped|\d+ models · \d+ tool sources)$/),
        catalogue: sectionValue("Catalogue", /^(?:Unavailable while connectd is stopped|\d+ models · \d+ tools)$/),
        agents: sectionValue("Agents", /^(?:Unavailable while connectd is stopped|\d+ attached agents)$/),
        indicator: healthy ? "healthy" : "unavailable",
        indicator_color: healthy ? "rgb(136, 213, 167)" : "rgb(224, 122, 122)",
        transport: find("transport", /^(?:Waiting for the one local owner|.+ · database owner .+)$/),
      };
      if (observedIndicator !== undefined && observedIndicator !== projection.indicator) fail(`${label} raw rendered indicator disagrees with rendered text`);
      if (observedColor !== undefined && observedColor !== projection.indicator_color) fail(`${label} raw rendered indicator color disagrees with rendered text`);
      return projection;
    };
    const deriveRenderedProjection = (snapshot, label) => {
      if (snapshot === null) return unavailableProjection;
      if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot) || !snapshot.product || !snapshot.database || !snapshot.product.daemon || !snapshot.product.connections || !snapshot.product.catalogue || !snapshot.product.agentAccess || !Array.isArray(snapshot.product.connections.models) || !Array.isArray(snapshot.product.connections.toolSources) || !Array.isArray(snapshot.product.catalogue.models) || !Array.isArray(snapshot.product.catalogue.tools) || !Array.isArray(snapshot.product.agentAccess.agents) || typeof snapshot.product.daemon.status !== "string" || typeof snapshot.product.daemon.socketTransport !== "string" || typeof snapshot.database.owner !== "string") fail(`${label} raw status snapshot is incomplete`);
      const healthy = snapshot.product.daemon.status === "healthy";
      const attachedAgentCount = snapshot.product.agentAccess.agents.filter((agent) => agent?.attached === true).length;
      return { daemon: healthy ? "connectd is healthy" : "connectd is unavailable", connections: `${snapshot.product.connections.models.length} models · ${snapshot.product.connections.toolSources.length} tool sources`, catalogue: `${snapshot.product.catalogue.models.length} models · ${snapshot.product.catalogue.tools.length} tools`, agents: `${attachedAgentCount} attached agents`, indicator: healthy ? "healthy" : "unavailable", indicator_color: healthy ? "rgb(136, 213, 167)" : "rgb(224, 122, 122)", transport: `${snapshot.product.daemon.socketTransport} · database owner ${snapshot.database.owner}` };
    };
    const hasNoAttachedAgents = (snapshot) => Array.isArray(snapshot?.product?.agentAccess?.agents) && snapshot.product.agentAccess.agents.every((agent) => agent?.attached === false);
    const checkEmptyProduct = (label, snapshot) => checkChecklist(`${label} C0 empty product`, [
      { label: `${label}.connections.models`, pass: Array.isArray(snapshot?.product?.connections?.models) && snapshot.product.connections.models.length === 0, observed: snapshot?.product?.connections?.models?.length, expected: 0 },
      { label: `${label}.connections.toolSources`, pass: Array.isArray(snapshot?.product?.connections?.toolSources) && snapshot.product.connections.toolSources.length === 0, observed: snapshot?.product?.connections?.toolSources?.length, expected: 0 },
      { label: `${label}.catalogue.models`, pass: Array.isArray(snapshot?.product?.catalogue?.models) && snapshot.product.catalogue.models.length === 0, observed: snapshot?.product?.catalogue?.models?.length, expected: 0 },
      { label: `${label}.catalogue.tools`, pass: Array.isArray(snapshot?.product?.catalogue?.tools) && snapshot.product.catalogue.tools.length === 0, observed: snapshot?.product?.catalogue?.tools?.length, expected: 0 },
      { label: `${label}.agentAccess.agents`, pass: hasNoAttachedAgents(snapshot), observed: snapshot?.product?.agentAccess?.agents, expected: "no attached agents" },
      { label: `${label}.daemon.status`, pass: snapshot?.product?.daemon?.status === "healthy", observed: snapshot?.product?.daemon?.status, expected: "healthy" },
      { label: `${label}.daemon.socketTransport`, pass: snapshot?.product?.daemon?.socketTransport === "unix-domain", observed: snapshot?.product?.daemon?.socketTransport, expected: "unix-domain" },
      { label: `${label}.database.owner`, pass: snapshot?.database?.owner === "connectd", observed: snapshot?.database?.owner, expected: "connectd" },
    ]);
    const checkControlStatus = (label, snapshot) => checkChecklist(`${label} ControlStatusV1`, [
      { label: `${label}.schema`, pass: snapshot?.schema === "ControlStatusV1", observed: snapshot?.schema, expected: "ControlStatusV1" },
      { label: `${label}.product.schema`, pass: snapshot?.product?.schema === "ProductProjectionV1", observed: snapshot?.product?.schema, expected: "ProductProjectionV1" },
      { label: `${label}.product.daemon`, pass: snapshot?.product?.daemon?.status === "healthy" && snapshot.product.daemon.mode === "empty" && snapshot.product.daemon.socketTransport === "unix-domain", observed: snapshot?.product?.daemon, expected: { status: "healthy", mode: "empty", socketTransport: "unix-domain" } },
      { label: `${label}.product.connections`, pass: snapshot?.product?.connections?.schema === "ConnectionSnapshotV1" && snapshot.product.connections.authorityId === "local" && snapshot.product.connections.status === "empty" && snapshot.product.connections.generation === 0 && Array.isArray(snapshot.product.connections.models) && snapshot.product.connections.models.length === 0 && Array.isArray(snapshot.product.connections.toolSources) && snapshot.product.connections.toolSources.length === 0, observed: snapshot?.product?.connections, expected: "empty local connection snapshot at generation 0" },
      { label: `${label}.product.catalogue`, pass: snapshot?.product?.catalogue?.schema === "CatalogueSnapshotV1" && snapshot.product.catalogue.status === "empty" && snapshot.product.catalogue.authorityRevision === 0 && Array.isArray(snapshot.product.catalogue.models) && snapshot.product.catalogue.models.length === 0 && Array.isArray(snapshot.product.catalogue.tools) && snapshot.product.catalogue.tools.length === 0, observed: snapshot?.product?.catalogue, expected: "empty catalogue snapshot at revision 0" },
      { label: `${label}.product.agentAccess`, pass: snapshot?.product?.agentAccess?.schema === "AgentSnapshotV1" && ["empty", "ready"].includes(snapshot.product.agentAccess.status) && hasNoAttachedAgents(snapshot), observed: snapshot?.product?.agentAccess, expected: "ready or empty agent catalogue with no attached agents" },
      // A bundle records the schema version the build it proved actually served.
      // So the check is the supported range, not one frozen number; an older passing
      // bundle stays valid and a version this validator does not understand still fails.
      { label: `${label}.database`, pass: snapshot?.database?.owner === "connectd" && Number.isInteger(snapshot.database.schemaVersion) && snapshot.database.schemaVersion >= 1 && snapshot.database.schemaVersion <= LATEST_SCHEMA_VERSION, observed: snapshot?.database, expected: { owner: "connectd", schemaVersion: `1..${LATEST_SCHEMA_VERSION}` } },
      { label: `${label}.credentialStore`, pass: snapshot?.credentialStore?.mode === "os-credential-store" && snapshot.credentialStore.available === true && snapshot.credentialStore.secretMaterialRead === false, observed: snapshot?.credentialStore, expected: { mode: "os-credential-store", available: true, secretMaterialRead: false } },
      { label: `${label}.browser`, pass: /^http:\/\/127\.0\.0\.1:\d+$/.test(snapshot?.browser?.origin ?? "") && snapshot.browser.transport === "authenticated-same-origin", observed: snapshot?.browser, expected: "authenticated same-origin loopback browser" },
    ]);
    const checkDerivedProjection = (label, snapshot, projection, emptyProduct) => {
      const actual = requireRenderedProjection(label, projection);
      const expected = deriveRenderedProjection(snapshot, label);
      checkChecklist(`${label} projection derivation`, renderedProjectionFields.map((field) => ({ label: `${label}.${field}`, pass: actual[field] === expected[field], observed: actual[field], expected: expected[field] })));
      if (emptyProduct) checkEmptyProduct(label, snapshot);
    };
    const checkRenderedObservation = (label, snapshot, projection, renderedText, indicator, indicatorColor, emptyProduct) => {
      const observed = parseRenderedTextProjection(renderedText, label, indicator, indicatorColor);
      checkChecklist(`${label} raw rendered observation`, renderedProjectionFields.map((field) => ({ label: `${label}.${field}`, pass: observed[field] === projection[field], observed: observed[field], expected: projection[field] })));
      checkDerivedProjection(label, snapshot, projection, emptyProduct);
    };
    if (version === 10) {
      checkRenderedObservation("V10 installed owned browser", browser.owned_render_observation.status_snapshot, browser.owned_render_observation.rendered_projection, browser.owned_render_observation.rendered_text);
      checkRenderedObservation("V10 npx owned browser", npx.owned_render_observation.status_snapshot, npx.owned_render_observation.rendered_projection, npx.owned_render_observation.rendered_text);
    }
    const parseRgbColour = (label, value) => {
      if (typeof value !== "string") fail(`${label} indicator color is missing`);
      const match = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(value);
      if (!match || match.slice(1).some((component) => Number(component) > 255)) fail(`${label} indicator color is invalid`);
      return match.slice(1).join(",");
    };
    const checkScreenshotState = (label, image, projection, companion, unavailableProjection) => {
      if (typeof companion?.indicator_state !== "string" || typeof companion?.indicator_color !== "string") fail(`${label} screenshot companion indicator is incomplete`);
      if (companion.indicator_state !== projection.indicator || companion.indicator_color !== projection.indicator_color) fail(`${label} screenshot companion indicator disagrees with its rendered projection`);
      const phaseColour = parseRgbColour(`${label} rendered projection`, projection.indicator_color);
      const unavailableColour = parseRgbColour(`${label} unavailable rendered projection`, unavailableProjection.indicator_color);
      if ((image.rgbCounts.get(phaseColour) ?? 0) === 0) fail(`${label} screenshot pixels do not contain its rendered indicator color`);
      const unavailableColourPresent = (image.rgbCounts.get(unavailableColour) ?? 0) > 0;
      if (unavailableColourPresent !== (projection.indicator === "unavailable")) fail(`${label} screenshot pixels disagree with its rendered daemon state`);
    };
    if (version >= 5) {
      const browserProjection = requireRenderedProjection("browser", browser.rendered_projection);
      const tauriProjection = requireRenderedProjection("Tauri", tauri.rendered_projection);
      checkChecklist("manifest rendered projections", [
        { label: "manifest.host_adapters.browser.rendered_projection", pass: equal(manifest.host_adapters?.browser?.rendered_projection, browserProjection), observed: equal(manifest.host_adapters?.browser?.rendered_projection, browserProjection), expected: true },
        { label: "manifest.host_adapters.tauri.rendered_projection", pass: equal(manifest.host_adapters?.tauri?.rendered_projection, tauriProjection), observed: equal(manifest.host_adapters?.tauri?.rendered_projection, tauriProjection), expected: true },
        ...(version >= 6 ? [
          { label: "manifest.host_adapters.browser.foreground_rendered_projection", pass: equal(manifest.host_adapters?.browser?.foreground_rendered_projection, browser.foreground_rendered_projection), observed: equal(manifest.host_adapters?.browser?.foreground_rendered_projection, browser.foreground_rendered_projection), expected: true },
          { label: "manifest.host_adapters.browser.unavailable_rendered_projection", pass: equal(manifest.host_adapters?.browser?.unavailable_rendered_projection, browser.unavailable_rendered_projection), observed: equal(manifest.host_adapters?.browser?.unavailable_rendered_projection, browser.unavailable_rendered_projection), expected: true },
          { label: "manifest.host_adapters.tauri.foreground_rendered_projection", pass: equal(manifest.host_adapters?.tauri?.foreground_rendered_projection, tauri.foreground_rendered_projection), observed: equal(manifest.host_adapters?.tauri?.foreground_rendered_projection, tauri.foreground_rendered_projection), expected: true },
          { label: "manifest.host_adapters.tauri.unavailable_rendered_projection", pass: equal(manifest.host_adapters?.tauri?.unavailable_rendered_projection, tauri.unavailable_rendered_projection), observed: equal(manifest.host_adapters?.tauri?.unavailable_rendered_projection, tauri.unavailable_rendered_projection), expected: true },
        ] : []),
      ]);
    }
    checkChecklist("host observations", [
      { label: "browser.observer", pass: browser.observer === "Chrome CDP", observed: browser.observer, expected: "Chrome CDP" },
      { label: "browser.status", pass: browser.status === "pass", observed: browser.status, expected: "pass" },
      { label: "browser.browser_status_owner", pass: browser.browser_status_owner === "connectd", observed: browser.browser_status_owner, expected: "connectd" },
      { label: "browser.exact_ui_build_sha256", pass: browser.exact_ui_build_sha256 === inventory.ui_build_sha256, observed: browser.exact_ui_build_sha256, expected: inventory.ui_build_sha256 },
      { label: "manifest.host_adapters.browser.ui_build_sha256", pass: manifest.host_adapters?.browser?.ui_build_sha256 === inventory.ui_build_sha256, observed: manifest.host_adapters?.browser?.ui_build_sha256, expected: inventory.ui_build_sha256 },
      { label: "browser.initial_status_requests", pass: browser.initial_status_requests === 1, observed: browser.initial_status_requests, expected: 1 },
      { label: "browser.visible_cadence_baseline_status_requests", pass: browser.visible_cadence_baseline_status_requests === browser.initial_status_requests, observed: browser.visible_cadence_baseline_status_requests, expected: browser.initial_status_requests },
      { label: "browser.before_hidden_status_requests", pass: browser.before_hidden_status_requests > browser.visible_cadence_baseline_status_requests, observed: browser.before_hidden_status_requests, expected: `> ${browser.visible_cadence_baseline_status_requests}` },
      { label: "browser.hidden_status_requests", pass: browser.hidden_status_requests === browser.before_hidden_status_requests, observed: browser.hidden_status_requests, expected: browser.before_hidden_status_requests },
      { label: "browser.after_foreground_status_requests", pass: browser.after_foreground_status_requests === browser.hidden_status_requests + 1, observed: browser.after_foreground_status_requests, expected: browser.hidden_status_requests + 1 },
      { label: "tauri.status", pass: tauri.status === "pass", observed: tauri.status, expected: "pass" },
      { label: "tauri.launch_services", pass: tauri.launch_services === "open -na <installed-app>", observed: tauri.launch_services, expected: "open -na <installed-app>" },
      { label: "tauri.refresh_process_id", pass: Number.isInteger(tauri.refresh_process_id) && tauri.refresh_process_id > 0, observed: tauri.refresh_process_id, expected: "positive integer" },
      { label: "tauri.refresh_count_before_background", pass: tauri.refresh_count_before_background === 1, observed: tauri.refresh_count_before_background, expected: 1 },
      { label: "tauri.refresh_count_after_hidden", pass: Number.isInteger(tauri.refresh_count_after_hidden) && tauri.refresh_count_after_hidden === tauri.refresh_count_before_background, observed: tauri.refresh_count_after_hidden, expected: tauri.refresh_count_before_background },
      { label: "tauri.refresh_count_after_foreground", pass: tauri.refresh_count_after_foreground === tauri.refresh_count_after_hidden + 1, observed: tauri.refresh_count_after_foreground, expected: tauri.refresh_count_after_hidden + 1 },
      { label: "tauri.refresh_process_id_after_hidden", pass: tauri.refresh_process_id_after_hidden === tauri.refresh_process_id, observed: tauri.refresh_process_id_after_hidden, expected: tauri.refresh_process_id },
      { label: "tauri.refresh_process_id_after_foreground", pass: tauri.refresh_process_id_after_foreground === tauri.refresh_process_id, observed: tauri.refresh_process_id_after_foreground, expected: tauri.refresh_process_id },
      { label: "tauri.screenshot_generation", pass: tauri.screenshot_refresh_count === tauri.screenshot_captured_at_refresh_count, observed: tauri.screenshot_captured_at_refresh_count, expected: tauri.screenshot_refresh_count },
      { label: "tauri.foreground_screenshot_generation", pass: tauri.foreground_screenshot_captured_at_refresh_count === tauri.refresh_count_after_foreground, observed: tauri.foreground_screenshot_captured_at_refresh_count, expected: tauri.refresh_count_after_foreground },
      { label: "tauri.exact_app_executable_sha256", pass: tauriExecutableIdentityMatches, observed: tauri.exact_app_executable_sha256, expected: inventory.app_executable_sha256 },
      { label: "tauri.exact_sidecar_sha256", pass: tauriSidecarIdentityMatches, observed: tauri.exact_sidecar_sha256, expected: inventory.daemon_sidecar_sha256 },
      { label: "tauri.exact_ui_build_sha256", pass: tauri.exact_ui_build_sha256 === inventory.ui_build_sha256, observed: tauri.exact_ui_build_sha256, expected: inventory.ui_build_sha256 },
      { label: "manifest.host_adapters.tauri.ui_build_sha256", pass: manifest.host_adapters?.tauri?.ui_build_sha256 === inventory.ui_build_sha256, observed: manifest.host_adapters?.tauri?.ui_build_sha256, expected: inventory.ui_build_sha256 },
    ]);
    if (version >= 4) checkCrossHostAgreement("initial", browser.browser_status_snapshot, tauri.status_snapshot, browser.rendered_projection, tauri.rendered_projection, version >= 5);
    const ownerPresence = [
      { label: "owner.browser", pass: owner.browser !== null && typeof owner.browser === "object" && !Array.isArray(owner.browser), observed: presenceOf(owner.browser), expected: "object" },
      { label: "owner.tauri", pass: owner.tauri !== null && typeof owner.tauri === "object" && !Array.isArray(owner.tauri), observed: presenceOf(owner.tauri), expected: "object" },
      { label: "owner.recovery", pass: owner.recovery !== null && typeof owner.recovery === "object" && !Array.isArray(owner.recovery), observed: presenceOf(owner.recovery), expected: "object" },
      { label: "browser.browser_status_snapshot", pass: browser.browser_status_snapshot !== null && typeof browser.browser_status_snapshot === "object" && !Array.isArray(browser.browser_status_snapshot), observed: presenceOf(browser.browser_status_snapshot), expected: "object" },
      { label: "tauri.status_snapshot", pass: tauri.status_snapshot !== null && typeof tauri.status_snapshot === "object" && !Array.isArray(tauri.status_snapshot), observed: presenceOf(tauri.status_snapshot), expected: "object" },
      { label: "lifecycle.recovery", pass: lifecycle.recovery !== null && typeof lifecycle.recovery === "object" && !Array.isArray(lifecycle.recovery), observed: presenceOf(lifecycle.recovery), expected: "object" },
    ];
    checkChecklist("owner snapshot presence", ownerPresence);
    const transcriptVersionNumber = transcriptVersion(transcript.schema);
     checkIndicator(browser.rendered_projection?.indicator, owner.browser.daemon_status, "browser", transcriptVersionNumber >= currentTranscriptVersion);
     if (version >= 3 && transcriptVersionNumber >= currentTranscriptVersion) {
      const healthy = browser.rendered_projection;
       const unavailable = browser.unavailable_rendered_projection;
       if (healthy?.indicator !== "healthy" || !healthy.indicator_color || unavailable?.indicator !== "unavailable" || !unavailable.indicator_color || healthy.indicator_color === unavailable.indicator_color || !["connections", "catalogue", "agents"].every((key) => String(unavailable[key] ?? unavailable.text ?? "").includes("Unavailable while connectd is stopped"))) fail("browser indicator colours or unavailable projection do not distinguish complete states");
    }
     checkIndicator(tauri.indicator_state, owner.tauri.daemon_status, "Tauri", transcriptVersionNumber >= currentTranscriptVersion);
     checkIndicator(owner.browser.indicator_state, owner.browser.daemon_status, "browser snapshot", transcriptVersionNumber >= currentTranscriptVersion);
     checkIndicator(owner.tauri.indicator_state, owner.tauri.daemon_status, "Tauri snapshot", transcriptVersionNumber >= currentTranscriptVersion);
     checkChecklist("Tauri foreground health", [
       { label: "tauri.foreground_indicator_state", pass: tauri.foreground_indicator_state === "healthy", observed: tauri.foreground_indicator_state, expected: "healthy" },
       { label: "tauri.foreground_status_snapshot_present", pass: tauri.foreground_status_snapshot_present === true && foregroundStatusSnapshotPresent, observed: tauri.foreground_status_snapshot_present, expected: true },
       { label: "tauri.foreground_status_snapshot_digest", pass: /^[0-9a-f]{64}$/.test(tauri.foreground_status_snapshot_digest ?? "") && tauri.foreground_status_snapshot_digest === foregroundStatusSnapshotDigest, observed: tauri.foreground_status_snapshot_digest, expected: foregroundStatusSnapshotDigest },
       { label: "tauri.foreground_status_snapshot.product.daemon.status", pass: tauri.foreground_status_snapshot?.product?.daemon?.status === "healthy", observed: tauri.foreground_status_snapshot?.product?.daemon?.status, expected: "healthy" },
     ]);
    if (version >= 3 && version < 6 && transcriptVersionNumber >= currentTranscriptVersion && (tauri.indicator_state !== owner.tauri.indicator_state || tauri.unavailable_rendered_projection?.indicator !== "unavailable" || !tauri.unavailable_rendered_projection?.indicator_color || tauri.unavailable_rendered_projection.indicator_color === tauri.rendered_projection?.indicator_color || (version >= 5 ? !["connections", "catalogue", "agents"].every((key) => String(tauri.unavailable_rendered_projection?.[key] ?? "").includes("Unavailable while connectd is stopped")) : !String(tauri.unavailable_rendered_projection?.text).includes("Unavailable while connectd is stopped")))) fail("Tauri rendered indicator or unavailable projection is incomplete");
    const recoveryObject = lifecycle.recovery;
    if (version >= 6) {
      const statusSnapshot = (value, field, label) => { if (!Object.prototype.hasOwnProperty.call(value, field)) fail(`${label}.${field} status snapshot is missing`); return value[field]; };
      const browserForegroundSnapshot = statusSnapshot(browser, "foreground_status_snapshot", "browser foreground");
      const tauriForegroundSnapshot = statusSnapshot(tauri, "foreground_status_snapshot", "Tauri foreground");
      const browserUnavailableSnapshot = statusSnapshot(browser, "unavailable_status_snapshot", "browser unavailable");
      const tauriUnavailableSnapshot = statusSnapshot(tauri, "unavailable_status_snapshot", "Tauri unavailable");
      checkDerivedProjection("initial browser", browser.browser_status_snapshot, browser.rendered_projection, true);
      checkDerivedProjection("initial Tauri", tauri.status_snapshot, tauri.rendered_projection, true);
      checkDerivedProjection("foreground browser", browserForegroundSnapshot, browser.foreground_rendered_projection, true);
      checkDerivedProjection("foreground Tauri", tauriForegroundSnapshot, tauri.foreground_rendered_projection, true);
      checkDerivedProjection("unavailable browser", browserUnavailableSnapshot, browser.unavailable_rendered_projection, false);
      checkDerivedProjection("unavailable Tauri", tauriUnavailableSnapshot, tauri.unavailable_rendered_projection, false);
      checkCrossHostAgreement("foreground", browserForegroundSnapshot, tauriForegroundSnapshot, browser.foreground_rendered_projection, tauri.foreground_rendered_projection, true);
      checkCrossHostAgreement("unavailable", browserUnavailableSnapshot, tauriUnavailableSnapshot, browser.unavailable_rendered_projection, tauri.unavailable_rendered_projection, true);
      checkDerivedProjection("recovery browser", recoveryObject.browser_status_snapshot, recoveryObject.browser_rendered_projection, true);
      checkDerivedProjection("recovery Tauri", recoveryObject.tauri_status_snapshot, recoveryObject.tauri_rendered_projection, true);
      checkDerivedProjection("npx browser", npx.status_snapshot, npx.rendered_projection, true);
      checkRenderedObservation("initial browser", browser.browser_status_snapshot, browser.rendered_projection, browser.rendered_text);
      checkRenderedObservation("initial Tauri", tauri.status_snapshot, tauri.rendered_projection, tauri.rendered_text, tauri.indicator_state);
      checkRenderedObservation("npx browser", npx.status_snapshot, npx.rendered_projection, npx.rendered_text);
      const tauriPhases = [
        { phase: "initial", companion: "evidence/tauri-refresh-proof.json", screenshot: "evidence/tauri-refresh-proof.png", snapshot: tauri.status_snapshot, projection: tauri.rendered_projection, emptyProduct: true, expectedDigest: tauri.screenshot_sha256 },
        { phase: "recovery", companion: "evidence/tauri-recovered.json", screenshot: "evidence/tauri-recovered.png", snapshot: recoveryObject.tauri_status_snapshot, projection: recoveryObject.tauri_rendered_projection, emptyProduct: true },
        { phase: "preserve", companion: "evidence/tauri-preserve.json", screenshot: "evidence/tauri-preserve.png", snapshot: tauri.unavailable_status_snapshot, projection: tauri.unavailable_rendered_projection, emptyProduct: false },
        { phase: "remove", companion: "evidence/tauri-remove.json", screenshot: "evidence/tauri-remove.png", snapshot: tauri.unavailable_status_snapshot, projection: tauri.unavailable_rendered_projection, emptyProduct: false },
      ];
      if (tauri.screenshot_evidence !== "evidence/tauri-refresh-proof.png") fail("V6 initial Tauri screenshot is not bound to tauri-refresh-proof.png");
      const expectedTauriEvidence = new Set(tauriPhases.flatMap((phase) => [phase.companion, phase.screenshot]));
      const actualTauriScreenshots = new Set([...evidence.keys()].filter((path) => path.endsWith(".png")));
      const actualTauriCompanions = new Set([...evidence.keys()].filter((path) => path.startsWith("evidence/tauri-") && path.endsWith(".json") && path !== "evidence/tauri-ui.json"));
      if (actualTauriScreenshots.size !== 4 || actualTauriCompanions.size !== 4 || [...expectedTauriEvidence].some((path) => !(path.endsWith(".png") ? actualTauriScreenshots : actualTauriCompanions).has(path)) || [...actualTauriScreenshots].some((path) => !expectedTauriEvidence.has(path)) || [...actualTauriCompanions].some((path) => !expectedTauriEvidence.has(path))) fail("V6 Tauri phase evidence must be exactly the four bound companions and screenshots");
      for (const phase of tauriPhases) {
        const companion = readEvidence(dir, evidence, phase.companion.replace(/^evidence\//, ""));
        if (companion.screenshot_path !== phase.screenshot) fail(`${phase.phase} Tauri companion is not bound to its exact screenshot`);
        const phaseColour = parseRgbColour(`${phase.phase} Tauri rendered projection`, phase.projection.indicator_color);
        const unavailableColour = parseRgbColour(`${phase.phase} Tauri unavailable rendered projection`, tauri.unavailable_rendered_projection.indicator_color);
        const image = checkScreenshot(dir, evidence, `${phase.phase} Tauri`, phase.screenshot, phase.expectedDigest, [phaseColour, unavailableColour]);
        checkRenderedObservation(`${phase.phase} Tauri`, phase.snapshot, phase.projection, companion.rendered_text, companion.indicator_state, companion.indicator_color, phase.emptyProduct);
        checkScreenshotState(`${phase.phase} Tauri`, image, phase.projection, companion, tauri.unavailable_rendered_projection);
      }
    }
    if (version >= 7) {
      const trace = browser.browser_request_trace;
      const requests = Array.isArray(trace?.requests) ? trace.requests : [];
      const foregroundBrowserDigest = sha(JSON.stringify(browser.foreground_status_snapshot));
      const foregroundTauriDigest = sha(JSON.stringify(tauri.foreground_status_snapshot));
      checkChecklist("V7 browser generation and terminal trace", [
        { label: "browser.browser_request_trace.status", pass: Number.isInteger(trace?.status) && trace.status > 0, observed: trace?.status, expected: "positive integer" },
        { label: "browser.browser_request_trace.inFlight", pass: trace?.inFlight === 0, observed: trace?.inFlight, expected: 0 },
        { label: "browser.browser_request_trace.maxInFlight", pass: trace?.maxInFlight === 1, observed: trace?.maxInFlight, expected: 1 },
        { label: "browser.browser_request_trace.completedRequestCount", pass: trace?.completedRequestCount === trace?.status, observed: trace?.completedRequestCount, expected: trace?.status },
        { label: "browser.browser_request_trace.requests", pass: requests.length === trace?.status, observed: requests.length, expected: trace?.status },
        { label: "browser.initial_status_generation", pass: browser.initial_status_generation === 1 && browser.initial_completed_request_count === 1, observed: { generation: browser.initial_status_generation, completed_request_count: browser.initial_completed_request_count }, expected: { generation: 1, completed_request_count: 1 } },
        { label: "browser.foreground_baseline_generation", pass: Number.isInteger(browser.foreground_baseline_status_generation) && browser.foreground_baseline_status_generation > browser.initial_status_generation && browser.foreground_baseline_completed_request_count === browser.foreground_baseline_status_generation, observed: { generation: browser.foreground_baseline_status_generation, completed_request_count: browser.foreground_baseline_completed_request_count }, expected: "completed baseline after initial response" },
        { label: "browser.foreground_generation", pass: browser.foreground_status_generation === browser.foreground_baseline_status_generation + 1, observed: browser.foreground_status_generation, expected: browser.foreground_baseline_status_generation + 1 },
        { label: "browser.foreground_completed_request_count", pass: browser.foreground_completed_request_count === browser.foreground_baseline_completed_request_count + 1, observed: browser.foreground_completed_request_count, expected: browser.foreground_baseline_completed_request_count + 1 },
        { label: "browser.completed_generation", pass: trace?.completedGeneration === browser.foreground_status_generation, observed: trace?.completedGeneration, expected: browser.foreground_status_generation },
        { label: "browser.foreground_status_snapshot_digest", pass: browser.foreground_status_snapshot_digest === foregroundBrowserDigest, observed: browser.foreground_status_snapshot_digest, expected: foregroundBrowserDigest },
        { label: "Tauri.foreground_status_snapshot_digest", pass: tauri.foreground_status_snapshot_digest === foregroundTauriDigest, observed: tauri.foreground_status_snapshot_digest, expected: foregroundTauriDigest },
      ]);
      checkChecklist("V7 browser request terminal states", requests.map((request, index) => ({
        label: `browser.browser_request_trace.requests[${index}]`,
        pass: request?.generation === index + 1 && request?.outcome === "finished" && request?.http_status === 200 && request?.body !== undefined && request?.probe_error === undefined,
        observed: { generation: request?.generation, outcome: request?.outcome, http_status: request?.http_status, has_body: request?.body !== undefined, probe_error: request?.probe_error },
        expected: { generation: index + 1, outcome: "finished", http_status: 200, parsed_body: true, probe_error: undefined },
      })));
      checkChecklist("V7 npx facts", [
        { label: "npx.public_command", pass: npx.public_command === exactNpxCommand, observed: npx.public_command, expected: exactNpxCommand },
        ...(version <= 9 ? [
          { label: "npx.default_browser_open_suppressed", pass: npx.default_browser_open_suppressed === true, observed: npx.default_browser_open_suppressed, expected: true },
          { label: "npx.loopback_url_returned", pass: npx.loopback_url_returned === true, observed: npx.loopback_url_returned, expected: true },
          { label: "npx.browser_observer", pass: ["Chrome", "Brave"].includes(npx.browser_observer), observed: npx.browser_observer, expected: "Chrome or Brave" },
        ] : []),
      ]);
      checkChecklist("V7 cleanup raw probes", [
        { label: "cleanup.probe_errors", pass: !contains(cleanup, (key, value) => key === "status" && value === "probe_error"), observed: contains(cleanup, (key, value) => key === "status" && value === "probe_error"), expected: false },
      ]);
      for (const [label, snapshot] of [["initial browser", browser.browser_status_snapshot], ["foreground browser", browser.foreground_status_snapshot], ["initial Tauri", tauri.status_snapshot], ["foreground Tauri", tauri.foreground_status_snapshot], ["recovery browser", recoveryObject.browser_status_snapshot], ["recovery Tauri", recoveryObject.tauri_status_snapshot], ["npx browser", npx.status_snapshot]]) checkControlStatus(label, snapshot);
      const initialHashes = acceptance?.process_executable_hashes?.initial;
      const recoveryHashes = acceptance?.process_executable_hashes?.recovery;
      checkChecklist("V7 process executable PID joins", [
        { label: "initial.tauri_pid_measured", pass: initialHashes?.tauri?.pid === measurement.app_pid, observed: initialHashes?.tauri?.pid, expected: measurement.app_pid },
        { label: "initial.daemon_pid_measured", pass: initialHashes?.daemon?.pid === measurement.daemon_pid, observed: initialHashes?.daemon?.pid, expected: measurement.daemon_pid },
        { label: "initial.daemon_pid_listener", pass: initialHashes?.daemon?.pid === acceptance.listener_observations.initial.daemon_pid, observed: initialHashes?.daemon?.pid, expected: acceptance.listener_observations.initial.daemon_pid },
        { label: "initial.daemon_pid_lifecycle", pass: initialHashes?.daemon?.pid === lifecycle.owner_before_pid && lifecycle.owner_before_pid === lifecycle.owner_after_browser_quit_pid, observed: { executable: initialHashes?.daemon?.pid, lifecycle: [lifecycle.owner_before_pid, lifecycle.owner_after_browser_quit_pid] }, expected: "one initial daemon PID" },
        { label: "recovery.daemon_pid_listener", pass: recoveryHashes?.daemon?.pid === acceptance.listener_observations.recovery.daemon_pid, observed: recoveryHashes?.daemon?.pid, expected: acceptance.listener_observations.recovery.daemon_pid },
        { label: "recovery.daemon_pid_lifecycle", pass: recoveryHashes?.daemon?.pid === lifecycle.recovered_pid && lifecycle.recovered_pid === lifecycle.owner_after_tauri_quit_pid, observed: { executable: recoveryHashes?.daemon?.pid, lifecycle: [lifecycle.recovered_pid, lifecycle.owner_after_tauri_quit_pid] }, expected: "one recovery daemon PID" },
      ]);
      checkChecklist("V7 transcript command forms", [
        { label: "transcript.command_forms", pass: JSON.stringify(transcript.command_forms) === JSON.stringify(exactTranscriptCommandForms), observed: transcript.command_forms, expected: exactTranscriptCommandForms },
      ]);
    }
   if (version < 6) checkScreenshot(dir, evidence, "Tauri", tauri.screenshot_evidence, tauri.screenshot_sha256);
  // The current public probe asserts 404 for a GET-only route.  Older immutable
  // proof bundles recorded 405 while that same route rejected the request at the
  // method gate.  Both values prove that unauthenticated status reads are denied;
  // retain the historical evidence without weakening any other security fact.
  const acceptedGetRejection = security?.get_status_rejected === 404 || security?.get_status_rejected === 405;
  const normalizedSecurity = acceptedGetRejection ? { ...security, get_status_rejected: 404 } : security;
  if (version >= 4 && !equal(normalizedSecurity, { missing_capability: 401, wrong_host: 400, wrong_origin: 403, get_status_rejected: 404, replayed_ticket: 401, expired_ticket: 401, never_issued_capability: 401, all_rejected: true })) fail("security-negative evidence is incomplete");
    const browserSnapshotDigest = sha(JSON.stringify(browser.browser_status_snapshot));
    const tauriSnapshotDigest = sha(JSON.stringify(tauri.status_snapshot));
    const recoveryDigest = sha(JSON.stringify(recoveryObject));
    if (version >= 5) {
      requireRenderedProjection("recovery browser", recoveryObject.browser_rendered_projection);
      requireRenderedProjection("recovery Tauri", recoveryObject.tauri_rendered_projection);
      checkCrossHostAgreement("recovery", recoveryObject.browser_status_snapshot, recoveryObject.tauri_status_snapshot, recoveryObject.browser_rendered_projection, recoveryObject.tauri_rendered_projection, true);
    } else if (version >= 4) checkCrossHostAgreement("recovery", recoveryObject.browser_status_snapshot, recoveryObject.tauri_status_snapshot, recoveryObject.browser_rendered_projection, recoveryObject.tauri_rendered_projection);
    checkChecklist("owner snapshots", [
      { label: "owner.browser.digest", pass: owner.browser.digest === browserSnapshotDigest, observed: owner.browser.digest, expected: browserSnapshotDigest },
      { label: "browser.browser_status_snapshot_digest", pass: owner.browser.digest === browser.browser_status_snapshot_digest, observed: browser.browser_status_snapshot_digest, expected: owner.browser.digest },
      { label: "owner.tauri.digest", pass: owner.tauri.digest === tauriSnapshotDigest, observed: owner.tauri.digest, expected: tauriSnapshotDigest },
      { label: "tauri.tauri_status_snapshot_digest", pass: owner.tauri.digest === tauri.tauri_status_snapshot_digest, observed: tauri.tauri_status_snapshot_digest, expected: owner.tauri.digest },
      { label: "owner.recovery.digest", pass: owner.recovery.digest === recoveryDigest, observed: owner.recovery.digest, expected: recoveryDigest },
      { label: "recovery.browser_status_snapshot.database.owner", pass: recoveryObject.browser_status_snapshot?.database?.owner === "connectd", observed: recoveryObject.browser_status_snapshot?.database?.owner, expected: "connectd" },
      { label: "recovery.browser_status_snapshot.product.daemon.status", pass: recoveryObject.browser_status_snapshot?.product?.daemon?.status === "healthy", observed: recoveryObject.browser_status_snapshot?.product?.daemon?.status, expected: "healthy" },
      { label: "recovery.browser_rendered_projection.indicator", pass: recoveryObject.browser_rendered_projection?.indicator === "healthy", observed: recoveryObject.browser_rendered_projection?.indicator, expected: "healthy" },
      { label: "recovery.tauri_status_snapshot.database.owner", pass: recoveryObject.tauri_status_snapshot?.database?.owner === "connectd", observed: recoveryObject.tauri_status_snapshot?.database?.owner, expected: "connectd" },
      { label: "recovery.tauri_status_snapshot.product.daemon.status", pass: recoveryObject.tauri_status_snapshot?.product?.daemon?.status === "healthy", observed: recoveryObject.tauri_status_snapshot?.product?.daemon?.status, expected: "healthy" },
      { label: "recovery.tauri_rendered_projection.indicator", pass: recoveryObject.tauri_rendered_projection?.indicator === "healthy", observed: recoveryObject.tauri_rendered_projection?.indicator, expected: "healthy" },
    ]);
    if (![lifecycle.owner_before_pid, lifecycle.owner_after_browser_quit_pid, lifecycle.recovered_pid, lifecycle.owner_after_tauri_quit_pid].every((pid) => Number.isInteger(pid) && pid > 0) || lifecycle.owner_after_browser_quit_pid !== lifecycle.owner_before_pid || lifecycle.recovered_pid === lifecycle.owner_before_pid || lifecycle.owner_after_tauri_quit_pid !== lifecycle.recovered_pid) fail("lifecycle PID relations are invalid");
         checkChecklist("transcript and npx evidence", [
           { label: "transcript.schema", pass: ["C0PublicTranscriptV1", "C0PublicTranscriptV2", "C0PublicTranscriptV3"].includes(transcript.schema), observed: transcript.schema, expected: "C0PublicTranscriptV1, C0PublicTranscriptV2, or C0PublicTranscriptV3" },
           { label: "transcript.current_version", pass: !artifactRoot || transcriptVersionNumber === currentTranscriptVersion, observed: transcriptVersionNumber, expected: currentTranscriptVersion },
           { label: "transcript.all_paths_redacted", pass: transcript.all_paths_redacted === true, observed: transcript.all_paths_redacted, expected: true },
           { label: "transcript.events", pass: Array.isArray(transcript.events) && transcript.events.length >= 4, observed: Array.isArray(transcript.events) ? transcript.events.length : undefined, expected: ">= 4" },
           { label: "npx.status", pass: npx.status === "pass", observed: npx.status, expected: "pass" },
           { label: "npx.owner", pass: npx.owner === "connectd", observed: npx.owner, expected: "connectd" },
           { label: "npx.rendered_projection.daemon", pass: npx.rendered_projection?.daemon === "connectd is healthy", observed: npx.rendered_projection?.daemon, expected: "connectd is healthy" },
         ]);
       checkIndicator(npx.rendered_projection?.indicator, owner.browser.daemon_status, "npx browser", transcriptVersionNumber >= currentTranscriptVersion);
      if (transcriptVersionNumber >= 2) {
     const cadence = transcript.events.find((entry) => entry.surface === "browser" && entry.action === "hidden for one bounded cadence then foregrounded")?.outcome;
     if (!cadence || cadence.before.status_requests !== browser.before_hidden_status_requests || cadence.during.status_requests !== browser.hidden_status_requests || cadence.after.status_requests !== browser.after_foreground_status_requests) fail("public transcript status request counts do not reconcile with browser evidence");
   }
    const cleanupFactsComplete = (facts, preserved) => facts && facts.launch_agent_loaded === false && facts.launch_agent_plist_exists === false && facts.configured_socket_exists === false && (preserved ? facts.data_directory_exists === true && facts.connect_database_exists === true && facts.connect_database_valid === true : facts.data_directory_exists === false);
    const browserPreserveFactsComplete = cleanupFactsComplete(cleanup.browser_preserve_facts, true);
    const browserRemoveFactsComplete = cleanupFactsComplete(cleanup.browser_remove_facts, false);
    const tauriPreserveFactsComplete = cleanupFactsComplete(cleanup.tauri_preserve_facts, true);
    const tauriRemoveFactsComplete = cleanupFactsComplete(cleanup.tauri_remove_facts, false);
    const terminalFactsComplete = cleanupFactsComplete(cleanup.terminal_facts, false);
    checkChecklist("lifecycle and cleanup evidence", [
      { label: "lifecycle.database_owner", pass: lifecycle.database_owner === "connectd", observed: lifecycle.database_owner, expected: "connectd" },
      { label: "lifecycle.daemon_kill_recovery", pass: lifecycle.daemon_kill_recovery === true, observed: lifecycle.daemon_kill_recovery, expected: true },
      { label: "lifecycle.browser_quit_survives", pass: lifecycle.browser_quit_survives === true, observed: lifecycle.browser_quit_survives, expected: true },
      { label: "lifecycle.tauri_quit_survives", pass: lifecycle.tauri_quit_survives === true, observed: lifecycle.tauri_quit_survives, expected: true },
      { label: "lifecycle.preserved_projection", pass: lifecycle.preserved_projection === true, observed: lifecycle.preserved_projection, expected: true },
      { label: "cleanup.state_preserved_then_removed", pass: cleanup.state_preserved_then_removed === true, observed: cleanup.state_preserved_then_removed, expected: true },
      { label: "cleanup.public_ui_actions_completed", pass: cleanup.public_ui_actions_completed === true, observed: cleanup.public_ui_actions_completed, expected: true },
      { label: "cleanup.browser_preserve_facts", pass: browserPreserveFactsComplete === true, observed: browserPreserveFactsComplete, expected: true },
      { label: "cleanup.browser_remove_facts", pass: browserRemoveFactsComplete === true, observed: browserRemoveFactsComplete, expected: true },
      { label: "cleanup.tauri_preserve_facts", pass: tauriPreserveFactsComplete === true, observed: tauriPreserveFactsComplete, expected: true },
      { label: "cleanup.tauri_remove_facts", pass: tauriRemoveFactsComplete === true, observed: tauriRemoveFactsComplete, expected: true },
      { label: "cleanup.terminal_facts", pass: terminalFactsComplete === true, observed: terminalFactsComplete, expected: true },
    ]);
   if (!tierB) return "structural";
  return artifactRoot ? "pass" : "structural";
};
const milestones = new Map([["C0-LIVE", "C0"], ["C1-LIVE", "C1"], ["C2-LIVE", "C2"]]);
const requestedMilestone = valueAfter("--milestone") ?? "C0-LIVE";
const milestoneRoot = join(proofRoot, milestones.get(requestedMilestone) ?? "");
if (!milestones.has(requestedMilestone)) failures.push("--milestone must be C0-LIVE, C1-LIVE or C2-LIVE");
if (selectedSet && !/^[0-9a-f]{64}$/.test(selectedSet)) failures.push("--artifact-set must be a 64 character artifact digest");
if (selectedSet && explicitBundle) failures.push("--artifact-set and --bundle-root are conflicting selectors");
if (artifactRoot && !selectedSet && !explicitBundle) failures.push("--artifact-root requires an explicit bundle selector");
let selectedDir = explicitBundle ? resolve(explicitBundle) : selectedSet ? join(milestoneRoot, selectedSet) : undefined;
if (explicitBundle && !/^[0-9a-f]{64}$/.test(selectedDir.split(sep).at(-1) ?? "")) failures.push("--bundle-root must name its artifact set directory");
if (!selectedDir && requirePass) failures.push("--artifact-set or --bundle-root is required for pass acceptance");
const roots = selectedDir ? [] : [milestoneRoot];
const candidates = selectedDir ? [selectedDir] : roots.flatMap((proofDirectory) => existsSync(proofDirectory) ? readdirSync(proofDirectory, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "attempts").map((entry) => join(proofDirectory, entry.name)).filter(trackedBundle) : []).sort();
if (!candidates.length && !failures.length) failures.push(`${proofRoot}: evidence root does not exist`);
for (const dir of candidates) {
  try {
    const verdict = await checkBundle(dir, Boolean(selectedDir && dir === selectedDir)); const milestone = parse(join(dir, "manifest.json")).milestone; const location = relative(proofRoot, dir).split(sep)[0]; if (((milestone === "C1-LIVE" && location !== "C1") || (milestone === "C2-LIVE" && location !== "C2")) || (!location.startsWith("..") && milestones.get(milestone) !== location)) fail("bundle location and manifest milestone disagree"); bundles.push({ dir, milestone, verdict });
  } catch (error) {
    failures.push(`${dir}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
if (requirePass && bundles.filter((bundle) => bundle.milestone === requestedMilestone && bundle.verdict === "pass").length !== 1) failures.push(`required ${requestedMilestone} pass was not found for the explicitly selected artifact set and artifact root`);
const counts = { pass: bundles.filter((bundle) => bundle.verdict === "pass").length, blocked: bundles.filter((bundle) => bundle.verdict === "blocked").length, structural: bundles.filter((bundle) => bundle.verdict === "structural").length, fail: bundles.filter((bundle) => !["pass", "blocked", "structural"].includes(bundle.verdict)).length + failures.length };
console.log(`LiveProof validation: pass=${counts.pass} blocked=${counts.blocked} structural=${counts.structural} fail=${counts.fail} total=${bundles.length + failures.length}`);
if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
