import { describe, expect, it } from "vitest";
import { defaultExecute, runC2Live } from "../../scripts/c2-live-runner.mjs";

const state = { run_id: "runner-test", commit_sha: "a".repeat(40), predecessor_artifact_set_sha256: "a".repeat(64), artifact_set_sha256: "b".repeat(64) };

describe("C2-LIVE journey orchestrator", () => {
  it("records real preflight and blocks clearly when external OAuth is not configured", async () => {
    const legs: Array<{ name: string; status: string; fact: { [key: string]: string | boolean } }> = [];
    const result = await runC2Live({
      stateRoot: "/tmp/c2-state",
      runId: "runner-test",
      c1ProofRoot: "/tmp/c1-proof",
      c1ArtifactRoot: "/tmp/c1-artifacts",
      c2InventoryPath: "/tmp/c2-inventory.json",
      c2ArtifactRoot: "/tmp/c2-artifacts",
      rawEvidenceRoot: "/tmp/c2-raw",
      commands: { upgrade: ["upgrade"], protocol_inventory: ["protocol"], oauth_lifecycle: undefined },
      admit: () => state,
      record: (entry) => { legs.push(entry); return state; },
      execute: async ({ leg }) => ({ status: "pass", fact: { leg, observed: true } }),
    });
    expect(result).toMatchObject({ status: "blocked", blocked_leg: "oauth_lifecycle" });
    expect(legs.map(({ name, status }) => `${name}:${status}`)).toEqual(["preflight:passed", "upgrade:passed", "protocol_inventory:passed", "oauth_lifecycle:blocked"]);
    expect(legs.at(-1)?.fact.reason).toContain("external Google/Microsoft system-browser OAuth");
  });

  it("passes exact artifact/evidence bindings to each real runner command", async () => {
    const calls: Array<{ leg: string; env: Record<string, string | undefined> }> = [];
    const commands = Object.fromEntries(["upgrade", "protocol_inventory", "oauth_lifecycle", "reconciliation", "agent_protocols", "revision_outage", "pi_opencode", "artifact_lifecycle"].map((leg) => [leg, [leg]]));
    const result = await runC2Live({
      stateRoot: "/tmp/c2-state", runId: "runner-test", c1ProofRoot: "/tmp/c1-proof", c1ArtifactRoot: "/tmp/c1-artifacts", c2InventoryPath: "/tmp/c2-inventory.json", c2ArtifactRoot: "/tmp/c2-artifacts", rawEvidenceRoot: "/tmp/c2-raw", commands,
      admit: () => state,
      record: () => state,
      execute: async ({ command, env, leg }) => { calls.push({ leg, env }); expect(command).toEqual([leg]); return { status: "pass", fact: { leg, observed: true } }; },
    });
    expect(result).toEqual({ status: "pass", runId: "runner-test" });
    expect(calls).toHaveLength(8);
    expect(calls[0]?.env).toMatchObject({ C2_LIVE_RUN_ID: "runner-test", C2_LIVE_C1_PROOF_ROOT: "/tmp/c1-proof", C2_LIVE_C2_ARTIFACT_ROOT: "/tmp/c2-artifacts", C2_LIVE_EVIDENCE_DIR: "/tmp/c2-raw" });
  });

  it("records a real wrapped raw runner observation through the default CLI executor", async () => {
    const legs: string[] = [];
    const raw = JSON.stringify({ status: "pass", c2_live_claim: true, journey: { from_c1_artifact: true, to_c2_artifact: true, surface: "desktop", seeded_development_data: false, source_commit: state.commit_sha, c1_artifact_set_sha256: state.predecessor_artifact_set_sha256, c2_artifact_set_sha256: state.artifact_set_sha256 } });
    const wrapper = [process.execPath, "scripts/c2-live-leg.mjs", "upgrade", "--", process.execPath, "-e", `console.log(${JSON.stringify(raw)})`];
    const result = await runC2Live({
      stateRoot: "/tmp/c2-state", runId: "runner-test", c1ProofRoot: "/tmp/c1-proof", c1ArtifactRoot: "/tmp/c1-artifacts", c2InventoryPath: "/tmp/c2-inventory.json", c2ArtifactRoot: "/tmp/c2-artifacts", rawEvidenceRoot: "/tmp/c2-raw",
      commands: { upgrade: wrapper }, admit: () => state, record: (entry) => { legs.push(`${entry.name}:${entry.status}`); return state; }, execute: defaultExecute,
    });
    expect(result).toMatchObject({ status: "blocked", blocked_leg: "protocol_inventory" });
    expect(legs).toEqual(["preflight:passed", "upgrade:passed", "protocol_inventory:blocked"]);
  });

  it("preserves the exact output-contract reason when a runner passes without a fact", async () => {
    await expect(defaultExecute({
      command: [process.execPath, "-e", "console.log(JSON.stringify({status:'pass'}))"],
      env: { C2_LIVE_REPOSITORY_ROOT: process.cwd() },
      leg: "upgrade",
      timeoutMs: 5_000,
    })).rejects.toThrow("upgrade runner passed without an observed fact");
  });

  it("settles execution failures with a stable reason and never rethrows the source error", async () => {
    const legs: Array<{ name: string; status: string; fact: { [key: string]: string | boolean } }> = [];
    const result = await runC2Live({
      stateRoot: "/tmp/c2-state", runId: "runner-test", c1ProofRoot: "/tmp/c1-proof", c1ArtifactRoot: "/tmp/c1-artifacts", c2InventoryPath: "/tmp/c2-inventory.json", c2ArtifactRoot: "/tmp/c2-artifacts", rawEvidenceRoot: "/tmp/c2-raw",
      commands: { upgrade: ["upgrade"] }, admit: () => state, record: (entry) => { legs.push(entry); return state; }, execute: async () => { throw new Error("secret https://private.invalid"); },
    });
    expect(result).toEqual({ status: "failed", runId: "runner-test", settled_leg: "upgrade", reason: "RUNNER_EXECUTION_FAILED" });
    expect(legs.at(-1)?.fact).toEqual({ reason: "RUNNER_EXECUTION_FAILED" });
  });
});
