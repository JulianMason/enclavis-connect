import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { c2Legs } from "./validate-live-proof-c2.mjs";

export const c2RunnerSchema = "C2LiveRunStateV1";
const runIdPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const digest = (value) => createHash("sha256").update(value).digest("hex");
const timestamp = () => new Date().toISOString();
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const tag = (value) => Object.prototype.toString.call(value);
const isString = (value) => tag(value) === "[object String]";
const isRecord = (value) => tag(value) === "[object Object]";
const proofKey = /^(?:clean_state|c1_live_accepted|predecessor_artifact_set_sha256|artifact_set_sha256|commit_sha|from_c1_artifact|to_c2_artifact|surface|seeded_development_data|sources|protocol|identity|source_sha256|operation_count|expected_operation_count|source_operation_count|reconciled_operation_count|unclassified_operation_count|silently_dropped_operation_count|protocols|search|describe|invoke|agent|witness|real_source_revision_changed|stale_cursor_rejected|stale_invocation_rejected|network_interrupted|source_unavailable|last_complete_revision_retained|agents|name|version|executable_sha256|model_exchange|tool_invocation|codex_config_rewritten|claude_config_rewritten|provider_profile|provider|authorization_origin|token_origin|system_browser|authorized|daemon_restarted_before_refresh|refreshed|disconnected|agents_reauthorized|first_sha256|second_sha256|created|updated|daemon_restarted_before_replay|replayed_same_bytes|tombstoned|action|artifact_id|prior_artifact_id|version|lifecycle_state|tombstone_version|schema|status|reason)$/;
const secretKey = /(?:error|message|stderr|stdout|transcript|source_url|configured_source|endpoint|path|command|prompt|request|response|config|stack|cause|diagnostic)/i;
const digestKey = /(?:sha256|digest)$/i;
const stringPatterns = {
  action: /^(?:create|update|show|delete)$/,
  agent: /^(?:Pi|OpenCode|Codex|Claude Code|Hermes|OpenClaw|Grok Build|Kimi Code|Kilo Code|Droid|Cursor CLI)$/,
  identity: /^(?:pinned-source|[A-Za-z0-9._-]{1,96})$/,
  lifecycle_state: /^(?:available|tombstoned)$/,
  name: /^(?:pi|opencode|codex|claude-code|hermes|openclaw|grok-build|kimi-code|kilo-code|droid|cursor-cli)$/i,
  protocol: /^(?:mcp|openapi|openapi31|graphql|discovery|website|custom)$/,
  version: /^[A-Za-z0-9._+ -]{1,128}$/,
  provider: /^(?:Google|Microsoft Graph|Smoke provider)$/,
  provider_profile: /^(?:google-oauth-v2|microsoft-graph-v1)$/,
  commit_sha: /^[0-9a-f]{40}$/,
  schema: /^[A-Z][A-Za-z0-9]{0,95}$/,
  surface: /^desktop$/,
  status: /^(?:pass|fail|passed|failed|blocked|completed|ready|connected|disconnected)$/,
  witness: /^witness-present$/,
};
const oauthOrigins = {
  "google-oauth-v2": { authorization_origin: "https://accounts.google.com", token_origin: "https://oauth2.googleapis.com" },
  "microsoft-graph-v1": { authorization_origin: "https://login.microsoftonline.com", token_origin: "https://login.microsoftonline.com" },
};
const projectFact = (value, key = "") => {
  if ((key === "codex_config_rewritten" || key === "claude_config_rewritten") && typeof value === "boolean") return value;
  if (secretKey.test(key)) return undefined;
  if (key === "reason") return isString(value) ? "PROOF_REASON" : undefined;
  if (digestKey.test(key)) return isString(value) && /^[0-9a-f]{64}$/.test(value) ? value : undefined;
  if (Array.isArray(value)) return value.slice(0, 32).map((entry) => projectFact(entry, key)).filter((entry) => entry !== undefined);
  if (isRecord(value)) {
    const profile = stringPatterns.provider_profile.test(value.provider_profile ?? "") ? value.provider_profile : undefined;
    return Object.fromEntries(Object.entries(value).slice(0, 64).flatMap(([name, entry]) => {
    if (!proofKey.test(name)) return [];
    const projected = name === "authorization_origin" || name === "token_origin"
      ? (oauthOrigins[profile]?.[name] === entry ? entry : undefined)
      : projectFact(entry, name);
    return projected === undefined ? [] : [[name, projected]];
    }));
  }
  if (typeof value === "boolean") return value;
  if (Number.isSafeInteger(value) && value >= 0) return value;
  if (isString(value) && proofKey.test(key) && value.length <= 128 && !/[\r\n]/.test(value)) {
    if (key === "identity" && /^(?:https?|file):\/\//i.test(value)) return "pinned-source";
    if (key === "witness") return "witness-present";
    return stringPatterns[key]?.test(value) ? value : undefined;
  }
  return undefined;
};
const projectProofFact = (value) => projectFact(value) ?? {};

const pathsFor = (directory) => ({ run_root: directory, evidence: join(directory, "evidence") });
const statePath = (stateRoot, runId) => join(stateRoot, runId, "state.json");
const physicalMacosPath = (path) => path === "/var" || path.startsWith("/var/") ? `/private${path}` : path === "/tmp" || path.startsWith("/tmp/") ? `/private${path}` : path;
const canonicalStateRoot = (stateRoot) => physicalMacosPath(stateRoot);
const isDigest = (value) => isString(value) && /^[0-9a-f]{64}$/.test(value);
const evidenceOnlyRetries = Object.freeze({ reconciliation: "failed", agent_protocols: "blocked", pi_opencode: "blocked" });
export const isC2EvidenceOnlyRetry = (name, status, recoveryClass) => evidenceOnlyRetries[name] === status || (name === "artifact_lifecycle" && status === "failed" && ["EVIDENCE_SEGMENT_COLLISION_PRE_DISPATCH", "SEALED_ARTIFACT_LIFECYCLE_RECOVERY"].includes(recoveryClass));
const isLegEvidencePath = (path, evidenceRoot, name) => isString(path) && dirname(path) === evidenceRoot && (basename(path) === `${name}.json` || new RegExp(`^${name}\\.retry-[1-9][0-9]*\\.json$`).test(basename(path)));

const assertNoSymlinkAncestor = (path, label) => {
  assert(isAbsolute(path), `${label} must be absolute`);
  let current = sep;
  for (const part of path.split(sep).filter(Boolean)) {
    current = join(current, part);
    if (!existsSync(current)) break;
    assert(!lstatSync(current).isSymbolicLink(), `${label} contains a symlink`);
  }
};

const assertPreflightArtifact = (artifact, label) => {
  assert(isRecord(artifact), `C2 runner ${label} artifact binding is invalid`);
  for (const key of ["artifact_set_sha256", "npm_sha256", "dmg_sha256", "daemon_sidecar_sha256", "ui_build_sha256"]) assert(isDigest(artifact[key]), `C2 runner ${label} ${key} is invalid`);
};

const assertPreflight = (preflight) => {
  assert(preflight?.schema === "C2UpgradePreflightV1", "C2 runner preflight is invalid");
  assertPreflightArtifact(preflight.c1, "C1");
  assertPreflightArtifact(preflight.c2, "C2");
  assert(preflight.c1.artifact_set_sha256 !== preflight.c2.artifact_set_sha256, "C2 runner predecessor and candidate artifact sets are identical");
};

const canonicalLegs = () => Object.fromEntries(c2Legs.map((name) => [name, { status: "pending" }]));

const assertState = (state, expected = {}) => {
  assert(state?.schema === c2RunnerSchema, "C2 runner state schema is invalid");
  assert(runIdPattern.test(state.run_id), "C2 runner state run id is invalid");
  assert(isDigest(state.predecessor_artifact_set_sha256) && isDigest(state.artifact_set_sha256), "C2 runner state artifact bindings are invalid");
  assert(isDigest(state.daemon_sidecar_sha256), "C2 runner state daemon binding is invalid");
  assert(state.predecessor_artifact_set_sha256 !== state.artifact_set_sha256, "C2 runner state artifact bindings are identical");
  assert(isString(state.commit_sha) && /^[0-9a-f]{40}$/.test(state.commit_sha), "C2 runner state commit is invalid");
  const root = canonicalStateRoot(expected.stateRoot ?? dirname(state.paths?.run_root ?? ""));
  const expectedRoot = join(root, expected.runId ?? state.run_id);
  assert(isRecord(state.paths) && JSON.stringify(state.paths) === JSON.stringify(pathsFor(expectedRoot)), "C2 runner state paths are invalid");
  assert(isRecord(state.legs), "C2 runner state legs are invalid");
  for (const name of c2Legs) {
    const leg = state.legs[name];
    assert(["pending", "recorded", "passed", "blocked", "failed"].includes(leg?.status), `C2 runner state leg is invalid: ${name}`);
    if (leg.attempts !== undefined) {
      assert(Array.isArray(leg.attempts) && leg.attempts.length > 0 && leg.attempts.length <= 32, `C2 runner state retry history is invalid: ${name}`);
      for (const attempt of leg.attempts) {
        assert(isRecord(attempt) && ["blocked", "failed"].includes(attempt.status) && isString(attempt.evidence_path) && isDigest(attempt.evidence_sha256) && isRecord(attempt.fact), `C2 runner state retry attempt is invalid: ${name}`);
        assert(isLegEvidencePath(attempt.evidence_path, state.paths.evidence, name), `C2 runner retry evidence escapes its leg: ${name}`);
        assert(existsSync(attempt.evidence_path) && lstatSync(attempt.evidence_path).isFile() && digest(readFileSync(attempt.evidence_path)) === attempt.evidence_sha256, `C2 runner retry evidence is missing or changed: ${name}`);
      }
    }
    if (leg.status !== "pending") {
      assert(isLegEvidencePath(leg.evidence_path, state.paths.evidence, name) && isDigest(leg.evidence_sha256) && isRecord(leg.fact), `C2 runner state evidence is invalid: ${name}`);
      assert(existsSync(leg.evidence_path) && lstatSync(leg.evidence_path).isFile() && digest(readFileSync(leg.evidence_path)) === leg.evidence_sha256, `C2 runner evidence is missing or changed: ${name}`);
    }
  }
  const terminal = c2Legs.findIndex((name) => state.legs[name].status !== "passed");
  if (terminal >= 0) assert(c2Legs.slice(terminal + 1).every((name) => state.legs[name].status === "pending"), "C2 runner state has a non-contiguous phase history");
  return state;
};

const writeState = (path, state) => {
  assertState(state);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ ...state, updated_at: timestamp() }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(temporary, path);
  return JSON.parse(readFileSync(path, "utf8"));
};

export const createC2State = ({ stateRoot, runId, commitSha, preflight }) => {
  assert(isString(stateRoot) && isAbsolute(stateRoot), "C2 runner state root must be absolute");
  assert(runIdPattern.test(runId), "C2 runner run id must use lowercase letters, digits, and hyphens");
  assert(isString(commitSha) && /^[0-9a-f]{40}$/.test(commitSha), "C2 runner requires an exact source commit");
  assertPreflight(preflight);
  const root = canonicalStateRoot(stateRoot); const directory = join(root, runId);
  assert(!existsSync(directory), `C2 runner run already exists: ${runId}`);
  assertNoSymlinkAncestor(dirname(directory), "C2 runner state root");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const paths = pathsFor(directory);
  return writeState(statePath(root, runId), { schema: c2RunnerSchema, run_id: runId, commit_sha: commitSha, predecessor_artifact_set_sha256: preflight.c1.artifact_set_sha256, artifact_set_sha256: preflight.c2.artifact_set_sha256, daemon_sidecar_sha256: preflight.c2.daemon_sidecar_sha256, created_at: timestamp(), updated_at: timestamp(), paths, legs: canonicalLegs() });
};

export const loadC2State = (stateRoot, runId) => {
  assert(isString(stateRoot) && isAbsolute(stateRoot), "C2 runner state root must be absolute");
  assert(runIdPattern.test(runId), "C2 runner run id must use lowercase letters, digits, and hyphens");
  const root = canonicalStateRoot(stateRoot); const path = statePath(root, runId);
  assert(existsSync(path) && lstatSync(path).isFile() && !lstatSync(path).isSymbolicLink(), `C2 runner state is absent for run ${runId}`);
  return assertState(JSON.parse(readFileSync(path, "utf8")), { stateRoot: root, runId });
};

export const recordC2Leg = ({ stateRoot, runId, name, status, fact, retry = false, recoveryClass }) => {
  assert(c2Legs.includes(name), `C2 runner does not know leg ${name}`);
  assert(["passed", "blocked", "failed"].includes(status), "C2 runner leg status is invalid");
  const root = canonicalStateRoot(stateRoot); const state = loadC2State(root, runId); const index = c2Legs.indexOf(name);
  const previous = state.legs[name];
  if (retry) {
    assert(isC2EvidenceOnlyRetry(name, previous.status, recoveryClass), `C2 runner leg is not an evidence-only retry: ${name}`);
    if (name === "artifact_lifecycle" && recoveryClass === "EVIDENCE_SEGMENT_COLLISION_PRE_DISPATCH") assert(previous.attempts === undefined, "C2 runner artifact pre-dispatch recovery is already consumed");
    if (name === "artifact_lifecycle" && recoveryClass === "SEALED_ARTIFACT_LIFECYCLE_RECOVERY") assert(previous.attempts?.length === 1, "C2 runner artifact evidence recovery does not match the settled attempt history");
  }
  else assert(previous.status === "pending", `C2 runner leg is already settled: ${name}`);
  assert(c2Legs.slice(0, index).every((leg) => state.legs[leg].status === "passed"), `C2 runner cannot settle ${name} before its predecessors`);
  const projectedFact = projectProofFact(fact); const evidence = `${JSON.stringify(projectedFact, null, 2)}\n`; const baseEvidencePath = join(state.paths.evidence, `${name}.json`);
  mkdirSync(state.paths.evidence, { recursive: true, mode: 0o700 });
  const attempts = previous.attempts === undefined ? [] : [...previous.attempts];
  let evidencePath = baseEvidencePath;
  let createdEvidence = false;
  if (retry) {
    attempts.push({ status: previous.status, evidence_path: previous.evidence_path, evidence_sha256: previous.evidence_sha256, fact: previous.fact, settled_at: previous.settled_at });
    for (let retryNumber = attempts.length; ; retryNumber += 1) {
      evidencePath = join(state.paths.evidence, `${name}.retry-${retryNumber}.json`);
      try {
        writeFileSync(evidencePath, evidence, { mode: 0o600, flag: "wx" });
        createdEvidence = true;
        break;
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
      }
    }
  }
  try {
    if (!retry) writeFileSync(evidencePath, evidence, { mode: 0o600, flag: "wx" });
    state.legs[name] = { status, evidence_path: evidencePath, evidence_sha256: digest(evidence), fact: projectedFact, settled_at: timestamp(), ...(attempts.length === 0 ? {} : { attempts }) };
    return writeState(statePath(root, runId), state);
  } catch (error) {
    if (createdEvidence && existsSync(evidencePath)) unlinkSync(evidencePath);
    throw error;
  }
};
