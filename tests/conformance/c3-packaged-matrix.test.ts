import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyCanaryResult, c3AcceptanceAgents, c3AcceptanceVerdict, c3CanaryFlagsFor, c3CliExitCode, c3ReplayConfig, classifyC3CliFailure, matrixVerdict, packagedDesktopExecutable, requiredC3Agents } from "../../scripts/c3-packaged-matrix-smoke.mjs";

describe("C3 packaged starter-agent matrix admission", () => {
  it("requires every planned starter agent", () => {
    expect(requiredC3Agents).toEqual([
      "pi",
      "hermes",
      "claude-code",
      "codex",
      "opencode",
      "grok-build",
      "kimi-code",
      "kilo-code",
      "cursor-cli",
      "droid",
      "deepseek-harness",
    ]);
  });

  it("never promotes a matrix with a blocked or failed agent", () => {
    expect(matrixVerdict(requiredC3Agents.map((agentId) => ({ agentId, status: "pass" })))).toBe("pass");
    expect(matrixVerdict([{ agentId: "pi", status: "pass" }, { agentId: "deepseek-harness", status: "blocked" }])).toBe("blocked");
    expect(matrixVerdict([{ agentId: "pi", status: "pass" }, { agentId: "codex", status: "failed" }])).toBe("failed");
  });

  it("preserves a packaged canary's explicit blocked result", () => {
    const agents = [{ agentId: "codex", displayName: "Codex", status: "available" }, { agentId: "cursor-cli", displayName: "Cursor CLI", status: "available" }];
    expect(applyCanaryResult(agents, { status: "blocked", reason: "model credentials are unavailable" })).toEqual([
      { agentId: "codex", displayName: "Codex", status: "blocked", reason: "model credentials are unavailable" },
      { agentId: "cursor-cli", displayName: "Cursor CLI", status: "blocked", reason: "model credentials are unavailable" },
    ]);
  });

  it("blocks before any package work when an accepted C2 proof is absent", () => {
    const output = execFileSync(process.execPath, ["scripts/c3-packaged-matrix-smoke.mjs"], { encoding: "utf8" });
    expect(JSON.parse(output)).toMatchObject({ status: "blocked", c3_live_claim: false });
    expect(JSON.parse(output).reason).toContain("C3 requires --c2-proof-root");
  });

  it("fails a mismatched public C2 inventory argument before package work", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-c3-inventory-binding-"));
    const proof = join(root, "proof"); const artifacts = join(root, "artifacts"); const staging = join(root, "staging");
    mkdirSync(proof); mkdirSync(artifacts);
    try {
      let failure: { status?: number; stdout?: string } | undefined;
      try { execFileSync(process.execPath, ["scripts/c3-packaged-matrix-smoke.mjs", "--c2-proof-root", proof, "--c2-artifact-root", artifacts, "--c2-inventory", join(root, "different-inventory.json"), "--staging", staging], { encoding: "utf8" }); }
      catch (error) {
        // SAFETY: execFileSync errors expose status/stdout on the child-process error contract.
        failure = error as { status?: number; stdout?: string };
      }
      expect(failure?.status).toBe(1);
      expect(JSON.parse(failure?.stdout ?? "")).toMatchObject({ status: "failed", c3_live_claim: false });
      expect(existsSync(staging)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("fails a tampered proof inventory before package work", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-c3-tampered-inventory-"));
    const proof = join(root, "proof"); const artifacts = join(root, "artifacts"); const staging = join(root, "staging");
    mkdirSync(proof); mkdirSync(artifacts); writeFileSync(join(proof, "artifact_inventory.json"), "{}\n");
    try {
      let failure: { status?: number; stdout?: string } | undefined;
      try { execFileSync(process.execPath, ["scripts/c3-packaged-matrix-smoke.mjs", "--c2-proof-root", proof, "--c2-artifact-root", artifacts, "--staging", staging], { encoding: "utf8" }); }
      catch (error) {
        // SAFETY: execFileSync errors expose status/stdout on the child-process error contract.
        failure = error as { status?: number; stdout?: string };
      }
      expect(failure?.status).toBe(1);
      expect(JSON.parse(failure?.stdout ?? "")).toMatchObject({ status: "failed", c3_live_claim: false });
      expect(existsSync(staging)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("classifies a post-admission CLI fault as failed with exit code 1", () => {
    const error = Object.assign(new Error("packaged C3 canary failed"), { code: "ERR_C3_EXECUTION" });
    expect(classifyC3CliFailure(error)).toMatchObject({ status: "failed", c3_live_claim: false, exitCode: 1, reason: "packaged C3 canary failed" });
  });

  it("limits acceptance canary flags to isolated agents and never enables Codex or Claude Code", () => {
    expect(c3AcceptanceAgents).toEqual(["kilo-code", "opencode", "pi"]);
    expect(c3CanaryFlagsFor([{ agentId: "codex" }, { agentId: "claude-code" }, { agentId: "kilo-code" }, { agentId: "opencode" }, { agentId: "pi" }])).toEqual({ C3_LIVE_KILO: "1", C2_LIVE_OPENCODE: "1", C2_LIVE_PI: "1" });
  });

  it("retains historical agents as not-claimed without blocking the selected acceptance verdict", () => {
    const agents = [
      { agentId: "kilo-code", status: "pass" },
      { agentId: "opencode", status: "pass" },
      { agentId: "pi", status: "pass" },
      { agentId: "codex", status: "not_claimed" },
      { agentId: "claude-code", status: "not_claimed" },
      { agentId: "hermes", status: "not_claimed" },
    ];
    expect(c3AcceptanceVerdict(agents)).toBe("pass");
    expect(matrixVerdict(agents)).toBe("blocked");
  });

  it("fails the selected C3 set when Kilo is blocked but OpenCode and Pi executed and failed", () => {
    const agents = [
      { agentId: "kilo-code", status: "blocked", executed: false },
      { agentId: "opencode", status: "failed", executed: true },
      { agentId: "pi", status: "failed", executed: true },
    ];
    expect(c3AcceptanceVerdict(agents)).toBe("failed");
    expect(c3CliExitCode({ status: c3AcceptanceVerdict(agents) })).toBe(1);
  });

  it("keeps pure no-execution selected-agent unavailability blocked with exit zero", () => {
    const agents = c3AcceptanceAgents.map((agentId) => ({ agentId, status: "blocked", executed: false }));
    expect(c3AcceptanceVerdict(agents)).toBe("blocked");
    expect(c3CliExitCode({ status: c3AcceptanceVerdict(agents) })).toBe(0);
  });

  it("requires explicit, network-addressable C2 replay inputs", () => {
    expect(() => c3ReplayConfig({})).toThrow("C3 C2-state replay requires");
    expect(() => c3ReplayConfig({ C2_LIVE_MODEL_ENDPOINT: "https://example.test", C2_LIVE_MODEL_PROVIDER: "opencode", C2_LIVE_MODEL_NAME: "model", C2_LIVE_TOOL_SOURCE: "httpx://example.test/mcp" })).toThrow("HTTP(S)");
    expect(c3ReplayConfig({ C2_LIVE_MODEL_ENDPOINT: "https://example.test", C2_LIVE_MODEL_PROVIDER: "opencode", C2_LIVE_MODEL_NAME: "model", C2_LIVE_TOOL_SOURCE: "https://example.test/mcp" })).toMatchObject({ model: { provider: "opencode", name: "model" }, tool: { source: "https://example.test/mcp" } });
  });

  it("binds Desktop observation to the exact packaged executable", () => {
    expect(packagedDesktopExecutable("/tmp/c3-app/Enclavis Connect.app")).toBe("/tmp/c3-app/Enclavis Connect.app/Contents/MacOS/enclavis-connect-desktop");
  });
});
