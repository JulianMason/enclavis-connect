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
  it("keeps the C2 package, Desktop bundle, preview artifact names, and installed runtime on one newer release identity", () => {
    const root = process.cwd();
    const json = (path: string) => JSON.parse(readFileSync(join(root, path), "utf8")) as { version: string };
    const version = json("packages/connect/package.json").version;

    expect(version).toBe("0.1.0-c3.0");
    for (const path of ["package.json", "apps/daemon/package.json", "apps/desktop/package.json", "apps/desktop/src-tauri/tauri.conf.json"]) {
      expect(json(path).version).toBe(version);
    }
    expect(readFileSync(join(root, "scripts/release-preview-macos.mjs"), "utf8")).toContain(`const version = "${version}"`);
    expect(readFileSync(join(root, "apps/daemon/src/lifecycle.ts"), "utf8")).toContain(`?? "${version}"`);
  });

  it("fails closed on tracked edits and untracked release inputs while allowing proof evidence", () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-release-source-"));
    temporaryRepositories.push(directory);
    execFileSync("git", ["init", "-q"], { cwd: directory });
    execFileSync("git", ["config", "user.name", "test"], { cwd: directory });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: directory });
    writeFileSync(join(directory, "source.txt"), "clean\n");
    execFileSync("git", ["add", "source.txt"], { cwd: directory });
    execFileSync("git", ["commit", "-qm", "initial"], { cwd: directory });

    expect(() => assertCleanTrackedTree(directory, "before generation")).not.toThrow();
    mkdirSync(join(directory, "docs/live-proof/C0/new-proof"), { recursive: true });
    writeFileSync(join(directory, "docs/live-proof/C0/new-proof/manifest.json"), "allowed\n");
    expect(() => assertCleanTrackedTree(directory, "before generation")).not.toThrow();
    writeFileSync(join(directory, "untracked-source.txt"), "must be rejected\n");
    expect(() => assertCleanTrackedTree(directory, "before generation")).toThrow(/untracked non-ignored files:[\s\S]*untracked-source\.txt/);
    writeFileSync(join(directory, "source.txt"), "tampered\n");
    expect(() => assertCleanTrackedTree(directory, "before generation")).toThrow(/clean tracked worktree/);
  });
});
