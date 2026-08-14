import { execFileSync } from "node:child_process";
import { describe, it } from "vitest";

describe("architecture and source guards", () => {
  it("pass on the integrated C0 tree", () => {
    execFileSync(process.execPath, ["scripts/architecture-guard.mjs"], { stdio: "pipe" });
    execFileSync(process.execPath, ["scripts/source-scan.mjs"], { stdio: "pipe" });
  });
});
