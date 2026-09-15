import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

export const c1RunnerSchema = "C1LiveRunStateV1";
export const c1RunnerLegs = ["preflight", "install", "model_connection", "tool_source", "agent_attachment", "native_exchange", "second_source", "restart", "mid_attach_recovery", "detach"];
const runIdPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const digest = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const timestamp = () => new Date().toISOString();

const assert = (condition, message) => { if (!condition) throw new Error(message); };
const canonicalLegs = () => Object.fromEntries(c1RunnerLegs.map((name) => [name, { status: "pending" }]));
const inventoryDigest = (inventory) => createHash("sha256").update(JSON.stringify({ schema: inventory.schema, platform: inventory.platform, source_commit: inventory.source_commit, release_status: inventory.release_status, signing: inventory.signing, notarization: inventory.notarization, resource_profile_sha256: inventory.resource_profile_sha256, artifacts: inventory.artifacts, sdk_package: inventory.sdk_package, app_executable_sha256: inventory.app_executable_sha256, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, conductor_runtime_sha256: inventory.conductor_runtime_sha256, conductor_manifest_sha256: inventory.conductor_manifest_sha256, ui_build_sha256: inventory.ui_build_sha256, sizes: inventory.sizes })).digest("hex");
const physicalMacosStateRoot = (path) => path === "/var" || path.startsWith("/var/") ? `/private${path}` : path === "/tmp" || path.startsWith("/tmp/") ? `/private${path}` : path;

export const readInventory = (path) => {
  const inventory = JSON.parse(readFileSync(path, "utf8"));
  assert(inventory?.schema === "ReleaseArtifactInventoryV3", "C1 runner requires ReleaseArtifactInventoryV3");
  assert(typeof inventory.source_commit === "string" && /^[0-9a-f]{40}$/.test(inventory.source_commit), "C1 runner inventory has no source commit");
  assert(typeof inventory.artifact_set_sha256 === "string" && /^[0-9a-f]{64}$/.test(inventory.artifact_set_sha256), "C1 runner inventory has no artifact-set digest");
  assert(Array.isArray(inventory.artifacts) && inventory.artifacts.length === 2, "C1 runner inventory must name the npm and DMG artifacts");
  assert(inventory.platform === "darwin-arm64" && inventory.release_status === "Developer Preview — not notarized" && inventory.signing === "ad-hoc" && inventory.notarization === "not_run", "C1 runner inventory release metadata is invalid");
  assert(inventory.artifact_set_sha256 === inventoryDigest(inventory), "C1 runner inventory artifact-set digest is not content-bound");
  for (const entry of inventory.artifacts) {
    const path = entry?.relative_path; const withinArtifacts = typeof path === "string" && path.startsWith("artifacts/") && !path.includes("\\") && !path.split("/").includes("..") && relative("artifacts", path) !== "..";
    assert(withinArtifacts && /^[0-9a-f]{64}$/.test(entry.sha256 ?? ""), "C1 runner inventory artifact path is unsafe");
  }
  assert(inventory.artifacts.filter((entry) => entry.relative_path.endsWith(".tgz")).length === 1 && inventory.artifacts.filter((entry) => entry.relative_path.endsWith(".dmg")).length === 1, "C1 runner inventory must have one npm tarball and one DMG");
  return inventory;
};

export const runDirectory = (stateRoot, runId) => {
  assert(typeof stateRoot === "string" && stateRoot.startsWith("/"), "C1 runner state root must be an absolute path");
  assert(runIdPattern.test(runId), "C1 runner run id must use lowercase letters, digits, and hyphens");
  return join(physicalMacosStateRoot(stateRoot), runId);
};

export const statePath = (stateRoot, runId) => join(runDirectory(stateRoot, runId), "state.json");

export const runPaths = (directory) => {
  const data = join(directory, "home", "Library", "Application Support", "Enclavis Connect");
  // Darwin's Unix-domain socket limit is much shorter than the durable data
  // path below. Keep the private socket at the owned run root, while all
  // product data still remains under the disposable application-support home.
  return { run_root: directory, home: join(directory, "home"), data, socket: join(directory, "c.sock"), pi_agent_dir: join(data, "agent-homes", "pi"), opencode_config: join(data, "agent-homes", "opencode", "opencode.json"), npm_install: join(directory, "npm-install"), applications: join(directory, "Applications"), evidence: join(directory, "evidence") };
};

export const assertNoSymlinkWithin = (base, path, label) => {
  const fromBase = relative(base, path);
  assert(fromBase !== ".." && !fromBase.startsWith(`..${sep}`) && !isAbsolute(fromBase), `${label} escapes its root`);
  assert(existsSync(base) && lstatSync(base).isDirectory() && !lstatSync(base).isSymbolicLink(), `${label} root is not a real directory`);
  let current = base;
  for (const part of fromBase.split(sep).filter(Boolean)) {
    current = join(current, part);
    if (!existsSync(current)) break;
    assert(!lstatSync(current).isSymbolicLink(), `${label} contains a symlink`);
  }
};

const assertNoSymlinkAncestor = (path, label) => {
  assert(isAbsolute(path), `${label} must be absolute`);
  let current = sep;
  for (const part of path.split(sep).filter(Boolean)) {
    current = join(current, part);
    if (!existsSync(current)) break;
    assert(!lstatSync(current).isSymbolicLink(), `${label} contains a symlink`);
  }
};

const assertStateFilesystem = (state) => {
  for (const [name, path] of Object.entries(state.paths)) assertNoSymlinkWithin(state.paths.run_root, path, `C1 runner state path ${name}`);
};

const assertState = (state, expected = {}) => {
  assert(state?.schema === c1RunnerSchema, "C1 runner state schema is invalid");
  assert(runIdPattern.test(state.run_id), "C1 runner state run id is invalid");
  assert(typeof state.commit_sha === "string" && /^[0-9a-f]{40}$/.test(state.commit_sha), "C1 runner state commit is invalid");
  assert(typeof state.artifact_set_sha256 === "string" && /^[0-9a-f]{64}$/.test(state.artifact_set_sha256), "C1 runner state artifact-set digest is invalid");
  const expectedRoot = expected.stateRoot === undefined ? state.paths?.run_root : runDirectory(expected.stateRoot, expected.runId);
  assert(state.run_id === (expected.runId ?? state.run_id), "C1 runner state run id does not match the selected run");
  assert(state.paths && JSON.stringify(state.paths) === JSON.stringify(runPaths(expectedRoot)), "C1 runner state paths do not match the selected run");
  assert(state.launch_label === `com.enclavis.connect.test.${state.run_id}`, "C1 runner state launch label is invalid");
  assert(state.legs && typeof state.legs === "object", "C1 runner state legs are invalid");
  for (const name of c1RunnerLegs) {
    const leg = state.legs[name]; assert(["pending", "recorded", "passed", "blocked", "failed"].includes(leg?.status), `C1 runner state leg is invalid: ${name}`);
    if (leg.status !== "pending") assert(leg.evidence_path === join(state.paths.evidence, `${name}.json`) && /^[0-9a-f]{64}$/.test(leg.evidence_sha256 ?? "") && leg.fact && typeof leg.fact === "object", `C1 runner state evidence is invalid: ${name}`);
    if (leg.status === "passed") {
      assert(existsSync(leg.evidence_path) && lstatSync(leg.evidence_path).isFile() && digest(leg.evidence_path) === leg.evidence_sha256, `C1 runner evidence is missing or changed: ${name}`);
    }
  }
  const terminal = c1RunnerLegs.findIndex((name) => state.legs[name].status !== "passed");
  if (terminal >= 0) assert(c1RunnerLegs.slice(terminal + 1).every((name) => state.legs[name].status === "pending"), "C1 runner state has a non-contiguous phase history");
  return state;
};

export const writeState = (path, state) => {
  assertState(state);
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ ...state, updated_at: timestamp() }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(temporary, path);
  return JSON.parse(readFileSync(path, "utf8"));
};

export const loadState = (stateRoot, runId) => {
  const path = statePath(stateRoot, runId);
  assert(existsSync(path) && lstatSync(path).isFile(), `C1 runner state is absent for run ${runId}`);
  const state = assertState(JSON.parse(readFileSync(path, "utf8")), { stateRoot, runId });
  assertStateFilesystem(state);
  return state;
};

export const createState = ({ stateRoot, runId, commitSha, inventory }) => {
  assert(typeof commitSha === "string" && /^[0-9a-f]{40}$/.test(commitSha), "C1 runner requires an exact source commit");
  const directory = runDirectory(stateRoot, runId);
  const path = statePath(stateRoot, runId);
  assert(!existsSync(directory), `C1 runner run already exists: ${runId}`);
  assert(inventory.source_commit === commitSha, "C1 runner artifacts were not built from this exact commit");
  assertNoSymlinkAncestor(dirname(directory), "C1 runner state root");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  assert(existsSync(stateRoot) && lstatSync(stateRoot).isDirectory() && !lstatSync(stateRoot).isSymbolicLink(), "C1 runner state root is not a real directory");
  const paths = runPaths(directory);
  return writeState(path, { schema: c1RunnerSchema, run_id: runId, commit_sha: commitSha, artifact_set_sha256: inventory.artifact_set_sha256, created_at: timestamp(), updated_at: timestamp(), paths, launch_label: `com.enclavis.connect.test.${runId}`, legs: canonicalLegs() });
};

export const loadOrCreateState = ({ stateRoot, runId, commitSha, inventory }) => {
  const path = statePath(stateRoot, runId);
  const state = existsSync(path) ? loadState(stateRoot, runId) : createState({ stateRoot, runId, commitSha, inventory });
  assert(state.commit_sha === commitSha, "C1 runner refuses to resume a run from another commit");
  assert(state.artifact_set_sha256 === inventory.artifact_set_sha256, "C1 runner refuses to resume a run against different artifacts");
  return state;
};

export const recordLeg = ({ stateRoot, runId, name, status, fact }) => {
  assert(c1RunnerLegs.includes(name), `C1 runner does not know leg ${name}`);
  assert(["passed", "blocked", "failed"].includes(status), "C1 runner leg status is invalid");
  const state = loadState(stateRoot, runId);
  const index = c1RunnerLegs.indexOf(name);
  assert(state.legs[name].status === "pending", `C1 runner leg is already settled: ${name}`);
  assert(c1RunnerLegs.slice(0, index).every((leg) => state.legs[leg].status === "passed"), `C1 runner cannot settle ${name} before its predecessors`);
  const evidencePath = join(state.paths.evidence, `${name}.json`);
  const evidence = `${JSON.stringify(fact, null, 2)}\n`;
  state.legs[name] = { status: "recorded", terminal_status: status, evidence_path: evidencePath, evidence_sha256: createHash("sha256").update(evidence).digest("hex"), fact, recorded_at: timestamp() };
  writeState(statePath(stateRoot, runId), state);
  return materializeRecordedLeg({ stateRoot, runId, name });
};

export const materializeRecordedLeg = ({ stateRoot, runId, name }) => {
  const state = loadState(stateRoot, runId); const leg = state.legs[name];
  if (leg.status === "passed" || leg.status === "blocked" || leg.status === "failed") return state;
  assert(leg.status === "recorded", `C1 runner leg is not recorded: ${name}`);
  const evidence = `${JSON.stringify(leg.fact, null, 2)}\n`;
  assert(createHash("sha256").update(evidence).digest("hex") === leg.evidence_sha256, `C1 runner recorded evidence changed: ${name}`);
  mkdirSync(state.paths.evidence, { recursive: true, mode: 0o700 });
  if (existsSync(leg.evidence_path)) assert(lstatSync(leg.evidence_path).isFile() && digest(leg.evidence_path) === leg.evidence_sha256, `C1 runner evidence already differs: ${name}`);
  else writeFileSync(leg.evidence_path, evidence, { mode: 0o600, flag: "wx" });
  state.legs[name] = { ...leg, status: leg.terminal_status, settled_at: timestamp() };
  return writeState(statePath(stateRoot, runId), state);
};

export const recoverRecordedLegs = ({ stateRoot, runId }) => {
  let state = loadState(stateRoot, runId);
  for (const name of c1RunnerLegs) if (state.legs[name].status === "recorded") state = materializeRecordedLeg({ stateRoot, runId, name });
  return state;
};

export const inventoryArtifactPath = ({ root, inventory, suffix }) => {
  const entry = inventory.artifacts.find((value) => value.relative_path?.endsWith(suffix));
  assert(entry, `C1 runner inventory has no ${suffix} artifact`);
  const artifactRoot = join(root, "artifacts"); const path = join(root, entry.relative_path);
  assertNoSymlinkWithin(artifactRoot, path, `C1 runner ${suffix} artifact`);
  assert(existsSync(path) && lstatSync(path).isFile(), `C1 runner ${suffix} artifact is not a regular file`);
  assert(digest(path) === entry.sha256, `C1 runner ${suffix} artifact digest differs from inventory`);
  return { entry, path };
};

export { digest, inventoryDigest };
