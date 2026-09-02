import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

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
const digestName = /(?:sha256|digest)$/i;
const enumNames = new Set(["action", "agent", "ambient_network", "ambient_storage", "authorization", "browser", "command_kind", "credential", "daemon_restarted", "disconnected", "invocation", "lifecycle_state", "live_stage", "method", "plan_status", "protocol", "provider", "provider_profile", "refresh", "schema", "source_kind", "status", "system_browser", "terminal", "tool", "token_exchange", "restart", "disconnect"]);
const countNames = /(?:count|calls|operations|version|size|generation|revision|exit_code|expected_operation_count|operation_count|tombstone_version)$/i;
const booleanNames = /^(?:authorized|connected|created|updated|replayed_same_bytes|tombstoned|refreshed|disconnected|daemon_restarted|daemon_binding_verified|model_canary|tool_canary|model_exchange|tool_invocation|tool_called|status_completed|plan_observed|real_owner_drift|exact_rollback|owner_approved_repair|agents_reauthorized|network_interrupted|source_unavailable|stale_cursor_rejected|stale_invocation_rejected|last_complete_revision_retained|truncated|complete|observed|valid|accepted|interaction)$/;
const forbiddenNames = /(?:reason|message|error|stderr|stdout|transcript|source$|url|endpoint|path|command$|label|prompt|config|request|response|text|diagnostic|cause|stack)/i;
const enumPatterns = {
  action: /^(?:create|update|show|delete)$/,
  agent: /^(?:Pi|OpenCode|Codex|Claude Code|Hermes|OpenClaw|Grok Build|Kimi Code|Kilo Code|Droid|Cursor CLI)$/,
  ambient_network: /^(?:allowed|blocked)$/,
  ambient_storage: /^(?:allowed|blocked)$/,
  browser: /^(?:Chrome|Brave|Chrome CDP)$/,
  command_kind: /^[a-z][a-z0-9_-]{0,63}$/,
  credential: /^(?:none|api_key|oauth)$/,
  invocation: /^(?:observed|succeeded|completed)$/,
  lifecycle_state: /^(?:available|tombstoned)$/,
  live_stage: /^[a-z][a-z0-9_]{0,63}$/,
  plan_status: /^(?:ready|rejected|pending|approved)$/,
  protocol: /^(?:mcp|openapi|openapi31|graphql|discovery|website|custom)$/,
  provider: /^(?:Google|Microsoft Graph|Smoke provider)$/,
  provider_profile: /^(?:google-oauth-v2|microsoft-graph-v1)$/,
  refresh: /^(?:observed|not_due_within_window)$/,
  schema: /^[A-Z][A-Za-z0-9]{0,95}$/,
  status: /^(?:pass|fail|passed|failed|blocked|completed|ready|connected|disconnected)$/,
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
  if (forbiddenNames.test(name) || name === "producer" || name === "run_id") return undefined;
  if (digestName.test(name)) return isString(value) && /^[0-9a-f]{64}$/.test(value) ? value : undefined;
  if (booleanNames.test(name)) return typeof value === "boolean" ? value : undefined;
  if (countNames.test(name)) return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  if (enumNames.has(name)) return enumValue(name, value);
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
export const openC2RawEvidence = ({ root, producer = "c2-protocol-integration-smoke", runId: requestedRunId, segment }) => {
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
    assert(text.length <= MAX_FILE_BYTES, "C2 evidence file exceeds its bounded size");
    assert(entries.length < MAX_ENTRIES && totalBytes + text.length <= MAX_TOTAL_BYTES, "C2 evidence record budget exceeded");
    const absolute = join(runRoot, path);
    assert(relative(runRoot, absolute) !== "" && !relative(runRoot, absolute).startsWith(".."), "C2 evidence file escapes its run");
    writeFileSync(absolute, text, { mode: 0o600, flag: "wx" });
    totalBytes += text.length;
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
    const transcript = { schema: "C2RawTranscriptV1", producer: "c2-proof", run_id: runId, recorded_at: timestamp(), command: `record-${leg}`, exit_code: Number.isSafeInteger(exitCode) ? exitCode : 1, stdout: serializedStdout, stderr: "" };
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
      producer,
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
    assert(manifestText.length <= MAX_FILE_BYTES && totalBytes + manifestText.length <= MAX_TOTAL_BYTES, "C2 evidence manifest exceeds its bounded size");
    writeFileSync(join(runRoot, manifestPath), manifestText, { mode: 0o600, flag: "wx" });
    return { run_id: runId, path: runRoot, manifest_path: manifestPath, manifest_sha256: sha256(readFileSync(join(runRoot, manifestPath))) };
  };

  return { runId, record, finish };
};
