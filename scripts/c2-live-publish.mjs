import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, relative, resolve, sep } from "node:path";
import { c2Legs } from "./validate-live-proof-c2.mjs";
import { loadC2State } from "./c2-live-state.mjs";
import { readInventory } from "./c1-live-state.mjs";
import { c2EvidenceLimits, c2EvidenceProducer } from "./c2-raw-evidence.mjs";

const root = new URL("..", import.meta.url).pathname;
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const assert = (condition, message) => { if (!condition) throw new Error(`C2-LIVE publication ${message}`); };
const argument = (name) => { const index = process.argv.indexOf(name); return index < 0 ? undefined : process.argv[index + 1]; };
const isString = (value) => Object.prototype.toString.call(value) === "[object String]";
const safeRelative = (path) => isString(path) && path.length > 0 && !path.startsWith("/") && !path.includes("\\") && !path.split("/").includes("..") && !path.split("/").includes("");
const isDigest = (value) => isString(value) && /^[0-9a-f]{64}$/.test(value);
const { maxEntries, maxWitnesses, maxFileBytes, maxTotalBytes } = c2EvidenceLimits;
const isInside = (base, target) => target === base || target.startsWith(`${base}${sep}`);

const validate = ({ root: repositoryRoot, proofRoot, artifactRoot }) => execFileSync(process.execPath, [join(repositoryRoot, "scripts", "validate-live-proof.mjs"), join(proofRoot, "..", "..", ".."), "--milestone", "C2-LIVE", "--require-pass", "--bundle-root", proofRoot, "--artifact-root", artifactRoot], { cwd: repositoryRoot, stdio: "pipe" });

const assertRegularFile = (path, label) => assert(existsSync(path) && lstatSync(path).isFile() && !lstatSync(path).isSymbolicLink(), `${label} is not a regular file`);
const assertNoSymlinkDescendant = (base, target, label) => {
  let current = base;
  for (const part of relative(base, target).split(sep).filter(Boolean)) {
    current = join(current, part);
    if (existsSync(current)) assert(!lstatSync(current).isSymbolicLink(), `${label} contains a symlink`);
  }
};

const partialManifests = (rawRoot, runId) => {
  const runRoot = resolve(rawRoot, runId);
  assert(isInside(resolve(rawRoot), runRoot) && existsSync(runRoot) && lstatSync(runRoot).isDirectory() && !lstatSync(runRoot).isSymbolicLink(), "raw evidence run is unavailable");
  const partialRoot = join(runRoot, "partial");
  assert(existsSync(partialRoot) && lstatSync(partialRoot).isDirectory() && !lstatSync(partialRoot).isSymbolicLink(), "raw evidence has no completed journey segments");
  const manifests = readdirSync(partialRoot).sort().map((name) => {
    assert(name.endsWith(".manifest.json"), "raw evidence has an invalid segment manifest name");
    const path = join(partialRoot, name); assertRegularFile(path, "raw evidence segment manifest");
    assert(lstatSync(path).size <= maxFileBytes, "raw evidence segment manifest exceeds its bounded size");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    assert(manifest?.schema === "C2PartialRawEvidenceV1" && manifest.producer === c2EvidenceProducer && manifest.run_id === runId && manifest.runner_status === "pass", "raw evidence segment is not a successful run-bound partial journey");
    assert(Array.isArray(manifest.evidence_files) && Array.isArray(manifest.witness_paths) && manifest.evidence_files.length <= maxEntries && manifest.witness_paths.length <= maxWitnesses && new Set(manifest.witness_paths).size === manifest.witness_paths.length && new Set(manifest.evidence_files.map((entry) => entry?.path)).size === manifest.evidence_files.length && manifest.witness_paths.every((path) => manifest.evidence_files.some((entry) => entry?.path === path)), "raw evidence segment is incomplete or exceeds its bounds");
    return { path, manifest };
  });
  assert(manifests.length > 0, "raw evidence has no completed journey segments");
  return { runRoot, manifests };
};

const copyRawEvidence = ({ rawRoot, runId, staging }) => {
  const { runRoot, manifests } = partialManifests(rawRoot, runId);
  const copied = new Set(); const evidenceFiles = []; const witnessesByLeg = Object.fromEntries(c2Legs.map((name) => [name, []])); let totalBytes = 0;
  const copy = (relativePath, expectedDigest) => {
    assert(safeRelative(relativePath) && isDigest(expectedDigest), "raw evidence file binding is invalid");
    const source = resolve(runRoot, relativePath); assert(isInside(runRoot, source), "raw evidence file escapes its run"); assertNoSymlinkDescendant(runRoot, source, "raw evidence file"); assertRegularFile(source, "raw evidence file"); assert(sha256(source) === expectedDigest, `raw evidence file changed: ${relativePath}`);
    if (copied.has(relativePath)) return;
    const size = lstatSync(source).size; assert(size <= maxFileBytes && totalBytes + size <= maxTotalBytes, "raw evidence exceeds its bounded size");
    const destination = join(staging, relativePath); mkdirSync(join(destination, ".."), { recursive: true, mode: 0o700 }); copyFileSync(source, destination, 0);
    assert(evidenceFiles.length < maxEntries, "raw evidence has too many sealed files"); copied.add(relativePath); totalBytes += size; evidenceFiles.push({ path: relativePath, sha256: sha256(destination) });
  };
  for (const { path: manifestPath, manifest } of manifests) {
    for (const entry of manifest.evidence_files) copy(entry?.path, entry?.sha256);
    const relativeManifest = relative(runRoot, manifestPath).split(sep).join("/"); copy(relativeManifest, sha256(manifestPath));
    for (const witnessPath of manifest.witness_paths) {
      assert(safeRelative(witnessPath), "raw witness path is invalid");
      const witness = JSON.parse(readFileSync(join(runRoot, witnessPath), "utf8"));
      assert(witness?.schema === "C2RawWitnessV1" && witness.run_id === runId && c2Legs.includes(witness.leg) && ["desktop", "agent", "upstream", "system"].includes(witness.source) && safeRelative(witness.transcript_path) && isDigest(witness.transcript_sha256), "raw witness is not bound to this C2 run");
      const transcriptPath = join(runRoot, witness.transcript_path); assertNoSymlinkDescendant(runRoot, transcriptPath, "raw transcript"); assertRegularFile(transcriptPath, "raw transcript"); const transcript = JSON.parse(readFileSync(transcriptPath, "utf8"));
      assert(transcript?.schema === "C2RawTranscriptV1" && transcript.producer === c2EvidenceProducer && transcript.run_id === runId && transcript.command === `record-${witness.leg}` && isString(transcript.stdout) && transcript.stderr === "" && sha256(transcriptPath) === witness.transcript_sha256, "raw transcript is not sealed to its witness");
      witnessesByLeg[witness.leg].push(witnessPath);
    }
  }
  return { evidenceFiles, witnessesByLeg, totalBytes };
};

const manifestLegs = (state, witnessesByLeg) => Object.fromEntries(c2Legs.map((name) => {
  const leg = state.legs[name]; assert(leg.status === "passed", `cannot publish because ${name} is ${leg.status}`);
  assert(witnessesByLeg[name].length > 0, `cannot publish because ${name} has no raw witnesses`);
  return [name, { status: "passed", evidence_path: `evidence/${name}.json`, witness_paths: witnessesByLeg[name] }];
}));

const publishedAgents = (state) => {
  const agents = state.legs.pi_opencode.fact.agents;
  assert(Array.isArray(agents) && agents.length === 2 && new Set(agents.map(({ name }) => name)).size === 2 && ["pi", "opencode"].every((name) => agents.some((agent) => agent?.name === name && isString(agent.version) && isDigest(agent.executable_sha256))), "Pi/OpenCode evidence has no sealed executable identities");
  return agents.map(({ name, version, executable_sha256 }) => ({ name, version, executable_sha256 }));
};

const publishedUpstreams = (state) => {
  const sources = state.legs.protocol_inventory.fact.sources;
  assert(Array.isArray(sources), "protocol inventory evidence has no source identities");
  return sources.map(({ protocol, identity }) => ({ protocol, identity }));
};

/** Publishes only a completed C2 state and its same-run, sealed raw observations. */
export const publishC2Proof = async ({ root: repositoryRoot = root, stateRoot, runId, rawEvidenceRoot, inventoryPath = join(repositoryRoot, "artifacts", "release-inventory.json"), artifactRoot = repositoryRoot, proofContainer = join(repositoryRoot, "docs", "live-proof", "C2"), operator = process.env.C2_LIVE_OPERATOR ?? "implementation-worker", now = () => new Date().toISOString(), validateProof = validate }) => {
  assert(isString(operator) && operator.length > 0, "operator is required");
  assert(isString(rawEvidenceRoot) && rawEvidenceRoot.startsWith("/"), "requires an absolute raw evidence root");
  const inventory = readInventory(inventoryPath); const state = loadC2State(stateRoot, runId);
  assert(state.commit_sha === inventory.source_commit, "run and artifact source commits differ");
  assert(state.artifact_set_sha256 === inventory.artifact_set_sha256, "run and artifact sets differ");
  const target = join(proofContainer, inventory.artifact_set_sha256);
  const staging = join(proofContainer, ".staging", inventory.artifact_set_sha256);
  assert(!existsSync(target), `immutable C2-LIVE proof already exists for artifact set ${inventory.artifact_set_sha256}`);
  assert(!existsSync(staging), `staging C2-LIVE proof already exists for artifact set ${inventory.artifact_set_sha256}`);
  mkdirSync(join(staging, "evidence"), { recursive: true, mode: 0o700 });
  try {
    const { evidenceFiles, witnessesByLeg, totalBytes: copiedRawEvidenceBytes } = copyRawEvidence({ rawRoot: rawEvidenceRoot, runId, staging });
    let totalBytes = copiedRawEvidenceBytes;
    for (const name of c2Legs) {
      const source = state.legs[name].evidence_path;
      assertRegularFile(source, `run evidence ${name}`); assert(sha256(source) === state.legs[name].evidence_sha256, `run evidence changed: ${name}`);
      const destination = join(staging, "evidence", `${name}.json`);
      const observation = { schema: "C2LegObservationV1", leg: name, run_id: runId, ...state.legs[name].fact }; const observationText = `${JSON.stringify(observation, null, 2)}\n`; const observationBytes = Buffer.byteLength(observationText);
      assert(observationBytes <= maxFileBytes && evidenceFiles.length < maxEntries && totalBytes + observationBytes <= maxTotalBytes, "published C2 evidence exceeds its bounded size");
      writeFileSync(destination, observationText, { mode: 0o600, flag: "wx" }); totalBytes += observationBytes; evidenceFiles.push({ path: `evidence/${name}.json`, sha256: sha256(destination) });
    }
    copyFileSync(inventoryPath, join(staging, "artifact_inventory.json"), 0);
    const issuedAt = Date.parse(now()); assert(Number.isFinite(issuedAt), "publication clock is invalid");
    const npm = inventory.artifacts.find((entry) => entry.relative_path.endsWith(".tgz")); const dmg = inventory.artifacts.find((entry) => entry.relative_path.endsWith(".dmg"));
    const manifest = {
      schema: "LiveProofC2V1", milestone: "C2-LIVE", run_id: runId, commit_sha: state.commit_sha, plan_sha256: sha256(join(repositoryRoot, "docs", "PLAN.md")), artifact_set_sha256: inventory.artifact_set_sha256, predecessor_artifact_set_sha256: state.predecessor_artifact_set_sha256,
      expires_at: new Date(issuedAt + 30 * 86400000).toISOString(), operator, started_at: state.created_at, finished_at: state.updated_at, verdict: "pass", legs: manifestLegs(state, witnessesByLeg), agents: publishedAgents(state), upstreams: publishedUpstreams(state),
      artifacts: { dmg_sha256: dmg.sha256, npm_sha256: npm.sha256, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256, resource_profile_sha256: inventory.resource_profile_sha256 }, evidence_files: evidenceFiles,
    };
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`; assert(Buffer.byteLength(manifestText) <= maxFileBytes && totalBytes + Buffer.byteLength(manifestText) <= maxTotalBytes, "published C2 manifest exceeds its bounded size");
    writeFileSync(join(staging, "manifest.json"), manifestText, { mode: 0o600, flag: "wx" });
    await validateProof({ root: repositoryRoot, proofRoot: staging, artifactRoot });
    renameSync(staging, target);
    return { path: target, artifact_set_sha256: inventory.artifact_set_sha256, verdict: "pass" };
  } catch (error) { rmSync(staging, { recursive: true, force: true }); throw error; }
};

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const stateRoot = argument("--state-root") ?? process.env.C2_LIVE_STATE_ROOT;
  const runId = argument("--run-id") ?? process.env.C2_LIVE_RUN_ID;
  const rawEvidenceRoot = argument("--raw-evidence-root") ?? process.env.C2_LIVE_EVIDENCE_DIR;
  if (!stateRoot || !runId || !rawEvidenceRoot) throw new Error("C2-LIVE publication requires --state-root <absolute-path>, --run-id <id>, and --raw-evidence-root <absolute-path>");
  console.log(JSON.stringify(await publishC2Proof({ stateRoot, runId, rawEvidenceRoot, inventoryPath: argument("--inventory") ?? undefined })));
}
