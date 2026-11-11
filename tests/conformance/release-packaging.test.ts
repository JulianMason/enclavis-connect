import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertCleanTrackedTree } from "../../scripts/release-source.mjs";

const temporaryRepositories: string[] = [];

afterEach(() => {
  for (const directory of temporaryRepositories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("preview release source binding", () => {
  it("keeps every release version copy on the root package.json version", () => {
    const root = process.cwd();
    const json = (path: string) => JSON.parse(readFileSync(join(root, path), "utf8")) as { version?: string; release_line?: string };
    const version = json("package.json").version;

    expect(version).toMatch(/^\d+\.\d+\.\d+-c\d+\.\d+$/);
    for (const path of ["packages/connect/package.json", "packages/connect-sdk/package.json", "apps/daemon/package.json", "apps/desktop/package.json", "apps/web/package.json", "apps/desktop/src-tauri/tauri.conf.json"]) {
      expect(json(path).version, path).toBe(version);
    }
    expect(json("docs/release/compatibility-matrix.json").release_line).toBe(version);
    expect(readFileSync(join(root, "packages/connect-sdk/src/client/index.ts"), "utf8")).toContain(`releaseId: "${version}"`);
  });

  it("fails closed on tracked edits and untracked release inputs while allowing build output", () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-release-source-"));
    temporaryRepositories.push(directory);
    execFileSync("git", ["init", "-q"], { cwd: directory });
    execFileSync("git", ["config", "user.name", "test"], { cwd: directory });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: directory });
    writeFileSync(join(directory, "source.txt"), "clean\n");
    execFileSync("git", ["add", "source.txt"], { cwd: directory });
    execFileSync("git", ["commit", "-qm", "initial"], { cwd: directory });

    expect(() => assertCleanTrackedTree(directory, "before generation")).not.toThrow();
    mkdirSync(join(directory, "artifacts"), { recursive: true });
    writeFileSync(join(directory, "artifacts/release-inventory.json"), "allowed\n");
    expect(() => assertCleanTrackedTree(directory, "before generation")).not.toThrow();
    writeFileSync(join(directory, "untracked-source.txt"), "must be rejected\n");
    expect(() => assertCleanTrackedTree(directory, "before generation")).toThrow(/untracked non-ignored files:[\s\S]*untracked-source\.txt/);
    writeFileSync(join(directory, "source.txt"), "tampered\n");
    expect(() => assertCleanTrackedTree(directory, "before generation")).toThrow(/clean tracked worktree/);
  });
});
