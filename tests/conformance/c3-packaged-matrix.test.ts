import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { applyCanaryResult, matrixVerdict, requiredC3Agents } from "../../scripts/c3-packaged-matrix-smoke.mjs";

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
});
