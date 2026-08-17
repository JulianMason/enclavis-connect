import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("architecture and source guards", () => {
  it("passes the architecture guard on the integrated C0 tree", () => {
    execFileSync(process.execPath, ["scripts/architecture-guard.mjs"], { stdio: "pipe" });
  });

  it("passes the lightweight guard on the integrated C0 tree", () => {
    execFileSync(process.execPath, ["scripts/lightweight-guard.mjs"], { stdio: "pipe" });
  });

  it("passes the source scan on the integrated C0 tree", () => {
    execFileSync(process.execPath, ["scripts/source-scan.mjs"], { stdio: "pipe" });
  });

  const makeSourceTree = (name: string, file: string, content: string) => {
    const tree = mkdtempSync(join(tmpdir(), `enclavis-connect-source-${name}-`));
    mkdirSync(join(tree, "scripts"), { recursive: true });
    writeFileSync(join(tree, "scripts", file), content);
    execFileSync("git", ["init", "-q", tree]);
    execFileSync("git", ["-C", tree, "add", "."]);
    return tree;
  };

  it("fails closed when the sole composition path is deleted or duplicated", () => {
    const makeTree = () => {
      const tree = mkdtempSync(join(tmpdir(), "enclavis-connect-guard-"));
      const generated = new Set(["node_modules", "dist", "target", "artifacts", ".cache", "gen"]);
      for (const directory of ["packages", "apps", "scripts"]) cpSync(directory, join(tree, directory), { recursive: true, filter: (path) => !generated.has(basename(path)) });
      return tree;
    };
    const deleted = makeTree();
    rmSync(join(deleted, "packages/connect/src/internal/composition/compose.ts"));
    expect(() => execFileSync(process.execPath, ["scripts/architecture-guard.mjs", deleted], { stdio: "pipe" })).toThrow();
    rmSync(deleted, { recursive: true, force: true });
    const duplicated = makeTree();
    mkdirSync(join(duplicated, "packages/connect/src/internal/composition-copy"), { recursive: true });
    writeFileSync(join(duplicated, "packages/connect/src/internal/composition-copy/compose.ts"), "export const composeProductionHost = async () => { throw new Error('duplicate'); };\n");
    expect(() => execFileSync(process.execPath, ["scripts/architecture-guard.mjs", duplicated], { stdio: "pipe" })).toThrow();
    rmSync(duplicated, { recursive: true, force: true });
    const evasion = makeTree();
    writeFileSync(join(evasion, "scripts", "guard-evasion.js"), 'const registrations = join(home, "Library", ["Launch", "Agents"].join(""));\n');
    try { expect(() => execFileSync(process.execPath, ["scripts/architecture-guard.mjs", evasion], { stdio: "pipe" })).toThrow(); }
    finally { rmSync(evasion, { recursive: true, force: true }); }
    const foreignLifecycle = makeTree();
    writeFileSync(join(foreignLifecycle, "scripts", "foreign-lifecycle.js"), 'const lifecycleCommand = "launchctl";\n');
    try { expect(() => execFileSync(process.execPath, ["scripts/architecture-guard.mjs", foreignLifecycle], { stdio: "pipe" })).toThrow(/foreign-lifecycle\.js/); }
    finally { rmSync(foreignLifecycle, { recursive: true, force: true }); }
    const hostPath = "/" + "Users/someone/x";
    const pathTree = makeSourceTree("path", "fixture.js", `const path = ${JSON.stringify(hostPath)};\n`);
    try { expect(() => execFileSync(process.execPath, ["scripts/source-scan.mjs", pathTree], { stdio: "pipe" })).toThrow(); }
    finally { rmSync(pathTree, { recursive: true, force: true }); }
    const mjsTree = makeSourceTree("mjs", "fixture.mjs", `const path = ${JSON.stringify(hostPath)};\n`);
    try { expect(() => execFileSync(process.execPath, ["scripts/source-scan.mjs", mjsTree], { stdio: "pipe" })).toThrow(/fixture\.mjs/); }
    finally { rmSync(mjsTree, { recursive: true, force: true }); }
  }, 15_000);
});
