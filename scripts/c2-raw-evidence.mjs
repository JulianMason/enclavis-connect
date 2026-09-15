import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const timestamp = () => new Date().toISOString();
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const isString = (value) => Object.prototype.toString.call(value) === "[object String]";
const sharedRunId = (value) => isString(value) && /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(value);
const segmentName = (value) => isString(value) && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
const MAX_ENTRIES = 256;
const MAX_WITNESSES = 128;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;
export const c2EvidenceProducer = "c2-proof";
export const c2EvidenceLimits = Object.freeze({ maxEntries: MAX_ENTRIES, maxWitnesses: MAX_WITNESSES, maxFileBytes: MAX_FILE_BYTES, maxTotalBytes: MAX_TOTAL_BYTES });
const safeRelative = (value) => isString(value) && value.length > 0 && !value.startsWith("/") && !value.includes("\\") && value.split("/").every((part) => part.length > 0 && part !== "." && part !== "..");
const inside = (base, target) => target === base || target.startsWith(`${base}${sep}`);
const assertNoSymlinkDescendant = (base, target) => {
  let current = base;
  for (const part of relative(base, target).split(sep).filter(Boolean)) {
    current = join(current, part);
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("C2 evidence path contains a symlink");
  }
};
const digestName = /(?:sha256|digest)$/i;
const enumNames = new Set(["action", "agent", "ambient_network", "ambient_storage", "authorization", "browser", "canary_failure", "canary_stage", "child_signal", "command_kind", "credential", "daemon_error_class", "daemon_model_stream_class", "daemon_model_stream_last_event_class", "daemon_restarted", "disconnected", "graph_connection_state", "graph_invocation_failure_code", "graph_invocation_lifecycle_state", "graph_refresh_failure_code", "graph_refresh_lifecycle_state", "invocation", "invocation_outcome", "lifecycle_state", "live_stage", "mcp_tool", "method", "model_attempt_state", "model_canary_state", "model_connection_state", "model_delivery_state", "model_effect_code", "model_failure_code", "model_invocation_lifecycle_state", "model_refresh_failure_code", "model_refresh_lifecycle_state", "model_terminal_class", "pi_error_class", "pi_event_class", "plan_status", "probe_phase", "protocol", "provider", "provider_profile", "refresh", "schema", "source_kind", "status", "surface", "system_browser", "terminal", "tool", "tool_canary_state", "tool_outcome", "token_exchange", "restart", "disconnect", "version"]);
const countNames = /(?:attempt|count|calls|operations|version|size|generation|revision|exit_code|delta|provider_status|expected_operation_count|operation_count|tombstone_version)$/i;
const booleanNames = /^(?:answered|authenticated|advertised_invoke|authorized|completed_invocation|connected|created|updated|replayed_same_bytes|tombstoned|refreshed|disconnected|daemon_restarted|daemon_binding_verified|clean_state|c1_live_accepted|from_c1_artifact|to_c2_artifact|seeded_development_data|model_canary|tool_canary|model_exchange|tool_invocation|tool_called|model_delivery_observed|model_attempt_output_started|provider_request_id_observed|daemon_model_stream_output_started|daemon_model_stream_response_head_observed|daemon_model_stream_response_completed_observed|daemon_model_stream_response_done_observed|daemon_model_stream_done_marker_observed|daemon_model_stream_downstream_closed|daemon_model_stream_last_event_contract_valid|status_completed|plan_observed|real_owner_drift|exact_rollback|owner_approved_repair|agents_reauthorized|network_interrupted|source_unavailable|stale_cursor_rejected|stale_invocation_rejected|last_complete_revision_retained|truncated|complete|observed|valid|accepted|interaction)$/;
const forbiddenNames = /(?:reason|message|error|stderr|stdout|transcript|source$|url|endpoint|path|command$|label|prompt|config|request|response|text|diagnostic|cause|stack)/i;
const enumPatterns = {
  action: /^(?:create|update|show|delete)$/,
  agent: /^(?:Pi|OpenCode|Codex|Claude Code|Hermes|OpenClaw|Grok Build|Kimi Code|Kilo Code|Droid|Cursor CLI)$/,
  ambient_network: /^(?:allowed|blocked)$/,
  ambient_storage: /^(?:allowed|blocked)$/,
  browser: /^(?:Chrome|Brave|Chrome CDP)$/,
  canary_stage: /^(?:authentication|initialize|tools_list|tools_call|other)$/,
  child_signal: /^(?:none|SIGINT|SIGTERM|SIGKILL|other)$/,
  canary_failure: /^(?:none|timeout|agent_exit|agent_start|proxy_refusal|missing_api_key|provider_configuration|extension_load|missing_tool_witness|mcp_incomplete|mcp_refused|invalid_grant|unknown)$/,
  mcp_tool: /^invoke$/,
  invocation_outcome: /^(?:completed|continuation_approval|continuation_authorization|failed_invalid_request|failed_stale_address|failed_dispatch_failed|failed_permission_denied|failed_policy_changed|failed_cancelled|failed_unsupported_in_c0|effect_unknown_provider_timeout|effect_unknown_connection_lost|effect_unknown_process_crash)$/,
  model_canary_state: /^(?:pending|pass|fail|skipped|unknown)$/,
  model_delivery_state: /^(?:not_observed|accepted|dispatching|completed|failed|effect_unknown|unknown)$/,
  model_terminal_class: /^(?:not_observed|pending|success|provider_refusal|provider_failure|local_failure|partial_stream|effect_unknown|unknown)$/,
  model_attempt_state: /^(?:admitted|settled|none)$/,
  model_effect_code: /^(?:provider_timeout|connection_lost|process_crash|none)$/,
  model_failure_code: /^(?:invalid_request|stale_address|dispatch_failed|permission_denied|policy_changed|unsupported_in_c0|none)$/,
  pi_event_class: /^(?:none|model|tool|error|other)$/,
  pi_error_class: /^(?:none|runner_output_limit|invalid_sse_json|missing_terminal_event|response_created_shape|output_item_shape|event_shape_error|provider_reported_error|request_aborted|connection_closed|transport_error|other)$/,
  tool_outcome: /^(?:not_observed|started|completed|failed)$/,
  probe_phase: /^(?:pi_command|ledger_assertion)$/,
  daemon_error_class: /^(?:none|model_oauth|tool_oauth|model_upstream|tool_invocation|unknown)$/,
  daemon_model_stream_class: /^(?:none|response_completed|response_incomplete|response_failed|response_error|error|malformed_frame|upstream_eof_incomplete|transport_error|downstream_closed|guard_refusal|authority_expired|unexpected)$/,
  daemon_model_stream_last_event_class: /^(?:none|response_created|output_item_added|reasoning_delta|output_text_delta|refusal_delta|function_arguments_delta|function_arguments_done|output_item_done|response_completed|response_done|response_incomplete|response_failed|response_error|error|other)$/,
  model_connection_state: /^(?:staging|connected|disabled|verification_required|disconnected|missing)$/,
  graph_connection_state: /^(?:staging|connected|disabled|verification_required|disconnected|missing)$/,
  model_invocation_lifecycle_state: /^(?:accepted|approval_pending|dispatching|succeeded|failed|effect_unknown|none)$/,
  graph_invocation_lifecycle_state: /^(?:accepted|approval_pending|dispatching|succeeded|failed|effect_unknown|none)$/,
  model_refresh_lifecycle_state: /^(?:staging|pending_callback|dispatching|succeeded|failed|effect_unknown|expired|none)$/,
  graph_refresh_lifecycle_state: /^(?:staging|pending_callback|dispatching|succeeded|failed|effect_unknown|expired|none)$/,
  model_refresh_failure_code: /^(?:provider_denied|exchange_failed|effect_unknown|expired|none)$/,
  graph_refresh_failure_code: /^(?:provider_denied|exchange_failed|effect_unknown|expired|none)$/,
  graph_invocation_failure_code: /^(?:invalid_request|stale_address|dispatch_failed|permission_denied|policy_changed|unsupported_in_c0|none)$/,
  tool_canary_state: /^(?:pending|pass|fail|skipped|unknown)$/,
  command_kind: /^[a-z][a-z0-9_-]{0,63}$/,
  credential: /^(?:none|api_key|oauth)$/,
  invocation: /^(?:observed|succeeded|completed)$/,
  lifecycle_state: /^(?:available|tombstoned)$/,
  live_stage: /^[a-z][a-z0-9_]{0,63}$/,
  plan_status: /^(?:ready|rejected|pending|approved)$/,
  protocol: /^(?:mcp|openapi|openapi31|graphql|discovery|website|custom)$/,
  provider: /^(?:Google|Microsoft Graph|Smoke provider)$/,
  provider_profile: /^(?:google-oauth-v2|microsoft-graph-v1)$/,
  refresh: /^(?:observed|not_due|not_due_within_window|awaiting_post_restart_increment)$/,
  schema: /^[A-Z][A-Za-z0-9]{0,95}$/,
  status: /^(?:pass|fail|passed|failed|blocked|completed|ready|connected|disconnected)$/,
  surface: /^desktop$/,
  version: /^[A-Za-z0-9._+ -]{1,128}$/,
  system_browser: /^(?:true|false)$/,
  terminal: /^ready$/,
  tool: /^enclavis_connect_[a-z0-9_]{1,80}$/,
  token_exchange: /^passed$/,
  restart: /^(?:before-refresh|source-remained-connected)$/,
  disconnect: /^visible-desktop-lifecycle$/,
};
const enumValue = (name, value) => isString(value) && value.length > 0 && value.length <= 96 && !/[\r\n]/.test(value) && enumPatterns[name]?.test(value) ? value : undefined;
const projectedValue = (name, value) => {
  if (name === "reason") return isString(value) && /^[A-Z0-9_]+$/.test(value) ? value : undefined;
  if (name === "commit_sha") return isString(value) && /^[0-9a-f]{40}$/.test(value) ? value : undefined;
  if (name === "version" && Number.isSafeInteger(value) && value >= 0) return value;
  if (booleanNames.test(name)) return typeof value === "boolean" ? value : undefined;
  if (enumNames.has(name)) return enumValue(name, value);
  if (forbiddenNames.test(name) || name === "producer" || name === "run_id") return undefined;
  if (digestName.test(name)) return isString(value) && /^[0-9a-f]{64}$/.test(value) ? value : undefined;
  if (countNames.test(name)) return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  if (Array.isArray(value)) return value.slice(0, 32).map((entry) => projectedValue(name, entry)).filter((entry) => entry !== undefined);
  if (Object.prototype.toString.call(value) === "[object Object]") return projectProof(value);
  return undefined;
};
const projectProof = (value) => {
  if (Object.prototype.toString.call(value) !== "[object Object]") return {};
  return Object.fromEntries(Object.entries(value).slice(0, 64).flatMap(([name, entry]) => {
    const projected = projectedValue(name, entry);
    return projected === undefined ? [] : [[name, projected]];
  }));
};

/**
 * Records sealed, run-bound observations for one C2 smoke journey.  It is
 * intentionally a partial-evidence format: producing it never asserts that
 * the complete C2-LIVE acceptance journey has passed.
 */
export const openC2RawEvidence = ({ root, producer, runId: requestedRunId, segment }) => {
  assert(producer === undefined || producer === c2EvidenceProducer, "C2 evidence producer is fixed");
  assert(isString(root) && isAbsolute(root), "C2 evidence root must be an absolute path");
  assert(requestedRunId === undefined || sharedRunId(requestedRunId), "C2 shared evidence run id is invalid");
  assert(segment === undefined || segmentName(segment), "C2 shared evidence segment is invalid");
  assert((requestedRunId === undefined) === (segment === undefined), "C2 shared evidence requires both run id and segment");
  const evidenceRoot = resolve(root);
  mkdirSync(evidenceRoot, { recursive: true, mode: 0o700 });
  assert(lstatSync(evidenceRoot).isDirectory() && !lstatSync(evidenceRoot).isSymbolicLink(), "C2 evidence root must be a real directory");
  const runId = requestedRunId ?? `c2-protocol-${randomUUID()}`;
  const runRoot = join(evidenceRoot, runId);
  assert(relative(evidenceRoot, runRoot) !== "" && !relative(evidenceRoot, runRoot).startsWith(".."), "C2 evidence run escapes its root");
  if (lstatSync(evidenceRoot).isSymbolicLink()) throw new Error("C2 evidence root must not be a symlink");
  if (lstatSync(runRoot, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("C2 evidence run must not be a symlink");
  const rawRoot = segment === undefined ? join(runRoot, "raw") : join(runRoot, "raw", segment);
  const observationRoot = segment === undefined ? join(runRoot, "evidence") : join(runRoot, "evidence", segment);
  if (segment === undefined) {
    mkdirSync(rawRoot, { recursive: true, mode: 0o700 });
    mkdirSync(observationRoot, { recursive: true, mode: 0o700 });
  } else {
    mkdirSync(join(runRoot, "raw"), { recursive: true, mode: 0o700 });
    mkdirSync(join(runRoot, "evidence"), { recursive: true, mode: 0o700 });
    mkdirSync(rawRoot, { mode: 0o700 });
    mkdirSync(observationRoot, { mode: 0o700 });
    mkdirSync(join(runRoot, "partial"), { recursive: true, mode: 0o700 });
  }

  const startedAt = timestamp();
  const entries = [];
  const witnesses = [];
  let sequence = 0;
  let completed = false;
  let totalBytes = 0;
  const write = (path, value) => {
    const text = `${JSON.stringify(value, null, 2)}\n`;
    const bytes = Buffer.byteLength(text);
    assert(bytes <= MAX_FILE_BYTES, "C2 evidence file exceeds its bounded size");
    assert(entries.length < MAX_ENTRIES && totalBytes + bytes <= MAX_TOTAL_BYTES, "C2 evidence record budget exceeded");
    const absolute = join(runRoot, path);
    assert(safeRelative(path) && inside(runRoot, resolve(runRoot, path)), "C2 evidence file path is unsafe");
    assertNoSymlinkDescendant(runRoot, absolute);
    writeFileSync(absolute, text, { mode: 0o600, flag: "wx" });
    totalBytes += bytes;
    entries.push({ path, sha256: sha256(text) });
    return { path, text };
  };

  const record = ({ leg, source, command, stdout, stderr = "", exitCode = 0 }) => {
    assert(!completed, "C2 evidence is already finalized");
    assert(isString(leg) && leg.length > 0, "C2 evidence needs a leg");
    assert(["desktop", "agent", "upstream", "system"].includes(source), "C2 evidence has an invalid source");
    assert(isString(command) && command.length > 0, "C2 evidence needs a command");
    assert(Number.isInteger(exitCode), "C2 evidence exit code is invalid");
    assert(witnesses.length < MAX_WITNESSES && entries.length + 2 <= MAX_ENTRIES, "C2 evidence witness budget exceeded");
    const ordinal = String(sequence).padStart(3, "0"); sequence += 1;
    const serializedStdout = JSON.stringify(projectProof(stdout));
    assert(isString(serializedStdout) && serializedStdout.length > 0, "C2 evidence transcript needs serializable stdout");
    const transcript = { schema: "C2RawTranscriptV1", producer: c2EvidenceProducer, run_id: runId, recorded_at: timestamp(), command: `record-${leg}`, exit_code: Number.isSafeInteger(exitCode) ? exitCode : 1, stdout: serializedStdout, stderr: "" };
    const raw = write(`${segment === undefined ? "raw" : `raw/${segment}`}/${ordinal}-${leg}.json`, transcript);
    const witness = { schema: "C2RawWitnessV1", leg, run_id: runId, source, observed_at: timestamp(), transcript_path: raw.path, transcript_sha256: sha256(raw.text) };
    const witnessFile = write(`${segment === undefined ? "evidence" : `evidence/${segment}`}/${ordinal}-${leg}-witness.json`, witness);
    witnesses.push(witnessFile.path);
    return witnessFile.path;
  };

  const finish = ({ runnerStatus, summary }) => {
    assert(!completed, "C2 evidence is already finalized");
    assert(["pass", "fail"].includes(runnerStatus), "C2 evidence runner status is invalid");
    completed = true;
    const summaryFile = write(`${segment === undefined ? "evidence" : `evidence/${segment}`}/summary.json`, { schema: "C2PartialJourneySummaryV1", run_id: runId, runner_status: runnerStatus, started_at: startedAt, finished_at: timestamp(), summary: projectProof(summary) });
    const manifest = {
      schema: "C2PartialRawEvidenceV1",
      run_id: runId,
      producer: c2EvidenceProducer,
      started_at: startedAt,
      finished_at: timestamp(),
      runner_status: runnerStatus,
      claim: "Partial C2 journey evidence only; it does not establish C2-LIVE acceptance.",
      witness_paths: witnesses,
      summary_path: summaryFile.path,
      evidence_files: entries,
    };
    const manifestPath = segment === undefined ? "manifest.json" : `partial/${segment}.manifest.json`;
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
    assert(Buffer.byteLength(manifestText) <= MAX_FILE_BYTES && totalBytes + Buffer.byteLength(manifestText) <= MAX_TOTAL_BYTES, "C2 evidence manifest exceeds its bounded size");
    writeFileSync(join(runRoot, manifestPath), manifestText, { mode: 0o600, flag: "wx" });
    return { run_id: runId, path: runRoot, manifest_path: manifestPath, manifest_sha256: sha256(readFileSync(join(runRoot, manifestPath))) };
  };

  return { runId, record, finish };
};

const sealedFile = (runRoot, path, expectedBytes) => {
  if (!safeRelative(path)) return undefined;
  const absolute = resolve(runRoot, path);
  if (!inside(runRoot, absolute)) return undefined;
  let current = runRoot;
  for (const part of relative(runRoot, absolute).split(sep)) {
    current = join(current, part);
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (info === undefined || info.isSymbolicLink()) return undefined;
  }
  const info = lstatSync(absolute);
  if (!info.isFile() || info.size > MAX_FILE_BYTES || (expectedBytes !== undefined && info.size !== expectedBytes)) return undefined;
  const text = readFileSync(absolute);
  return { absolute, text, value: JSON.parse(text) };
};

/** Read only canonical, run-bound, sealed evidence emitted by this producer. */
export const adaptRawEvidenceRecords = ({ rawEvidenceRoot, runId, leg, producer = c2EvidenceProducer }) => {
  if (!isString(rawEvidenceRoot) || !isString(runId) || !safeRelative(leg) || producer !== c2EvidenceProducer) return [];
  try {
    const evidenceRoot = resolve(rawEvidenceRoot); const runRoot = resolve(evidenceRoot, runId); const partialRoot = join(runRoot, "partial");
    const rootInfo = lstatSync(runRoot); const partialInfo = lstatSync(partialRoot);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || !partialInfo.isDirectory() || partialInfo.isSymbolicLink()) return [];
    const manifestEntries = readdirSync(partialRoot, { withFileTypes: true });
    if (manifestEntries.some((entry) => !entry.isFile() || entry.isSymbolicLink() || !/^[a-z0-9-]{1,64}\.manifest\.json$/.test(entry.name)) || manifestEntries.length > 32) return [];
    const manifests = manifestEntries;
    const records = []; const paths = new Set(); let totalBytes = 0;
    for (const manifestEntry of manifests) {
      const manifestPath = `partial/${manifestEntry.name}`; const sealedManifest = sealedFile(runRoot, manifestPath);
      if (sealedManifest === undefined || Buffer.byteLength(sealedManifest.text) > MAX_FILE_BYTES) return [];
      totalBytes += Buffer.byteLength(sealedManifest.text);
      const manifest = sealedManifest.value;
      if (manifest?.schema !== "C2PartialRawEvidenceV1" || manifest.run_id !== runId || manifest.producer !== c2EvidenceProducer || !Array.isArray(manifest.evidence_files) || !Array.isArray(manifest.witness_paths) || manifest.evidence_files.length > MAX_ENTRIES || manifest.witness_paths.length > MAX_WITNESSES || new Set(manifest.witness_paths).size !== manifest.witness_paths.length) return [];
      const entries = new Map();
      for (const entry of manifest.evidence_files) {
        if (!safeRelative(entry?.path) || !/^[0-9a-f]{64}$/.test(entry?.sha256 ?? "") || entries.has(entry.path) || paths.has(entry.path)) return [];
        const sealed = sealedFile(runRoot, entry.path); if (sealed === undefined || sha256(sealed.text) !== entry.sha256) return [];
        totalBytes += Buffer.byteLength(sealed.text); if (totalBytes > MAX_TOTAL_BYTES) return [];
        entries.set(entry.path, sealed); paths.add(entry.path);
      }
      for (const witnessPath of manifest.witness_paths) {
        if (!entries.has(witnessPath)) return [];
        const witnessEntry = entries.get(witnessPath); const witness = witnessEntry.value; const transcriptPath = witness?.transcript_path; const transcriptEntry = entries.get(transcriptPath); const transcript = transcriptEntry?.value;
        if (witness?.schema !== "C2RawWitnessV1" || witness.run_id !== runId || !safeRelative(witness.leg) || !["desktop", "agent", "upstream", "system"].includes(witness.source) || !Number.isFinite(Date.parse(witness.observed_at)) || !safeRelative(transcriptPath) || !/^[0-9a-f]{64}$/.test(witness.transcript_sha256 ?? "") || transcriptEntry === undefined || sha256(transcriptEntry.text) !== witness.transcript_sha256) return [];
        if (transcript?.schema !== "C2RawTranscriptV1" || transcript.producer !== c2EvidenceProducer || transcript.run_id !== runId || !Number.isFinite(Date.parse(transcript.recorded_at)) || transcript.command !== `record-${witness.leg}` || !Number.isInteger(transcript.exit_code) || typeof transcript.stdout !== "string" || transcript.stderr !== "") return [];
        if (witness.leg === leg) records.push({ witness, transcript, value: JSON.parse(transcript.stdout), segment: manifestEntry.name.replace(/\.manifest\.json$/, ""), runner_status: manifest.runner_status });
      }
    }
    return records;
  } catch {
    return [];
  }
};
