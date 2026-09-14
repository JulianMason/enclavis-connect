import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { adaptRawEvidenceRecords, openC2RawEvidence } from "./c2-raw-evidence.mjs";

const assert = (condition, message) => { if (!condition) throw new Error(message); };
const digest = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const boundedVersion = (executable) => execFileSync(executable, ["--version"], { encoding: "utf8", timeout: 10_000 }).trim().split("\n")[0]?.trim().slice(0, 128);

export const recordC2AgentIdentityEvidence = ({ rawEvidenceRoot, runId, resolveExecutable = (name) => execFileSync("/usr/bin/which", [name], { encoding: "utf8", timeout: 5_000 }).trim() }) => {
  assert(typeof rawEvidenceRoot === "string" && rawEvidenceRoot.startsWith("/"), "agent identity evidence requires an absolute evidence root");
  assert(typeof runId === "string" && runId.length > 0, "agent identity evidence requires a run id");
  const manifest = join(rawEvidenceRoot, runId, "partial", "agent-identity-recovery.manifest.json");
  if (existsSync(manifest)) return { status: "pass", evidence_segment: "agent-identity-recovery" };
  const prior = adaptRawEvidenceRecords({ rawEvidenceRoot, runId, leg: "pi_opencode" });
  const evidence = openC2RawEvidence({ root: rawEvidenceRoot, runId, segment: "agent-identity-recovery" });
  const identities = [{ name: "pi", agent: "Pi" }, { name: "opencode", agent: "OpenCode" }].map(({ name, agent }) => {
    const sealed = prior.filter(({ value }) => value?.agent === agent && typeof value.executable_sha256 === "string").map(({ value }) => value.executable_sha256);
    assert(sealed.length >= 2 && new Set(sealed).size === 1, `${agent} canary evidence has no unique executable digest`);
    const executable = resolveExecutable(name);
    assert(typeof executable === "string" && executable.length > 0 && existsSync(executable), `${agent} executable is unavailable`);
    const executableSha256 = digest(executable);
    assert(executableSha256 === sealed[0], `${agent} executable changed after its sealed canaries`);
    const version = boundedVersion(executable);
    assert(typeof version === "string" && version.length > 0, `${agent} version is unavailable`);
    evidence.record({ leg: "pi_opencode", source: "agent", command: `${agent} exact executable identity re-observed`, stdout: { agent, command_kind: "agent_identity", observed: true, version, executable_sha256: executableSha256 } });
    return { agent, version, executable_sha256: executableSha256 };
  });
  evidence.finish({ runnerStatus: "pass", summary: { status: "pass", agents: identities } });
  return { status: "pass", evidence_segment: "agent-identity-recovery" };
};

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    process.stdout.write(`${JSON.stringify(recordC2AgentIdentityEvidence({ rawEvidenceRoot: process.env.C2_LIVE_EVIDENCE_DIR, runId: process.env.C2_LIVE_RUN_ID }))}\n`);
  } catch {
    process.stdout.write(`${JSON.stringify({ status: "failed", reason: "AGENT_IDENTITY_EVIDENCE_FAILED" })}\n`);
    process.exitCode = 1;
  }
}
