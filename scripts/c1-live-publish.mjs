import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { c1RunnerLegs, loadState, readInventory } from "./c1-live-state.mjs";

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const assert = (condition, message) => { if (!condition) throw new Error(`C1-LIVE publication ${message}`); };
const nonEmptyText = (value, message) => {
  const parsed = Object.prototype.toString.call(value) === "[object String]" ? String(value) : "";
  assert(parsed.length > 0, message);
  return parsed;
};
const argument = (name) => { const index = process.argv.indexOf(name); return index < 0 ? undefined : process.argv[index + 1]; };
const root = new URL("..", import.meta.url).pathname;

const manifestLegs = (state) => Object.fromEntries(c1RunnerLegs.map((name) => {
  const leg = state.legs[name];
  assert(leg.status === "passed", `cannot publish because ${name} is ${leg.status}`);
  return [name, { status: "passed", evidence_path: `evidence/${name}.json` }];
}));

const publishedAgents = (state) => {
  const agents = state.legs.agent_attachment.fact.agents;
  assert(Array.isArray(agents) && agents.length === 2, "agent attachment evidence has no two-agent identity");
  return agents.map(({ name, version, executable_sha256 }) => ({ name, version, executable_sha256 }));
};

const publishedUpstreams = (state) => {
  const model = state.legs.model_connection.fact.upstream;
  const first = state.legs.tool_source.fact.upstream;
  const second = state.legs.second_source.fact.upstream;
  [model, first, second].forEach((value) => nonEmptyText(value, "connection evidence has no upstream identities"));
  assert(first !== second, "the two MCP evidence sources are not distinct");
  return [{ kind: "model", identity: model }, { kind: "mcp", identity: first }, { kind: "mcp", identity: second }];
};

const validate = ({ root, proofRoot, artifactRoot }) => execFileSync(process.execPath, [join(root, "scripts/validate-live-proof.mjs"), join(proofRoot, "..", "..", ".."), "--milestone", "C1-LIVE", "--require-pass", "--bundle-root", proofRoot, "--artifact-root", artifactRoot], { cwd: root, stdio: "pipe" });

export const publishC1Proof = async ({ root: repositoryRoot = root, stateRoot, runId, inventoryPath = join(repositoryRoot, "artifacts", "release-inventory.json"), artifactRoot = repositoryRoot, proofContainer = join(repositoryRoot, "docs", "live-proof", "C1"), operator = process.env.C1_LIVE_OPERATOR ?? "implementation-worker", now = () => new Date().toISOString(), validateProof = validate }) => {
  nonEmptyText(operator, "operator is required");
  const inventory = readInventory(inventoryPath);
  const state = loadState(stateRoot, runId);
  assert(state.commit_sha === inventory.source_commit, "run and artifact source commits differ");
  assert(state.artifact_set_sha256 === inventory.artifact_set_sha256, "run and artifact sets differ");
  const legs = manifestLegs(state);
  const target = join(proofContainer, inventory.artifact_set_sha256);
  assert(!existsSync(target), `immutable C1-LIVE proof already exists for artifact set ${inventory.artifact_set_sha256}`);
  const staging = join(proofContainer, ".staging", inventory.artifact_set_sha256);
  assert(!existsSync(staging), `staging C1-LIVE proof already exists for artifact set ${inventory.artifact_set_sha256}`);
  const evidence = join(staging, "evidence");
  mkdirSync(evidence, { recursive: true, mode: 0o700 });
  try {
    const evidenceFiles = c1RunnerLegs.map((name) => {
      const leg = state.legs[name]; const source = leg.evidence_path; const destination = join(evidence, `${name}.json`);
      assert(lstatSync(source).isFile() && sha256(source) === leg.evidence_sha256, `run evidence changed: ${name}`);
      copyFileSync(source, destination, 0);
      return { path: `evidence/${name}.json`, sha256: sha256(destination) };
    });
    copyFileSync(inventoryPath, join(staging, "artifact_inventory.json"), 0);
    const startedAt = state.created_at;
    const finishedAt = state.updated_at;
    const issuedAt = Date.parse(now());
    assert(Number.isFinite(issuedAt), "publication clock is invalid");
    const npm = inventory.artifacts.find((entry) => entry.relative_path.endsWith(".tgz"));
    const dmg = inventory.artifacts.find((entry) => entry.relative_path.endsWith(".dmg"));
    const manifest = {
      schema: "LiveProofC1V1", milestone: "C1-LIVE", commit_sha: state.commit_sha,
      plan_sha256: sha256(join(repositoryRoot, "docs", "PLAN.md")), artifact_set_sha256: inventory.artifact_set_sha256,
      expires_at: new Date(issuedAt + 30 * 86400000).toISOString(), operator, started_at: startedAt, finished_at: finishedAt,
      verdict: "pass", legs, agents: publishedAgents(state), upstreams: publishedUpstreams(state),
      artifacts: { dmg_sha256: dmg.sha256, npm_sha256: npm.sha256, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256, resource_profile_sha256: inventory.resource_profile_sha256 }, evidence_files: evidenceFiles,
    };
    writeFileSync(join(staging, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await validateProof({ root: repositoryRoot, proofRoot: staging, artifactRoot });
    renameSync(staging, target);
    return { path: target, artifact_set_sha256: inventory.artifact_set_sha256, verdict: "pass" };
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
};

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const stateRoot = argument("--state-root") ?? process.env.C1_LIVE_STATE_ROOT;
  const runId = argument("--run-id");
  if (!stateRoot || !runId) throw new Error("C1-LIVE publication requires --state-root <absolute-path> and --run-id <id>");
  const result = await publishC1Proof({ stateRoot, runId, inventoryPath: argument("--inventory") ?? undefined });
  console.log(JSON.stringify(result));
}
