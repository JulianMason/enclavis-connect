import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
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
      const files = execFileSync("git", ["ls-files", "-z", "--", "packages", "apps", "scripts"], { encoding: "utf8" }).split("\0").filter(Boolean);
      for (const file of files) {
        const destination = join(tree, file);
        mkdirSync(dirname(destination), { recursive: true });
        cpSync(file, destination);
      }
      return tree;
    };
    const clean = makeTree();
    try { expect(() => execFileSync(process.execPath, ["scripts/architecture-guard.mjs", clean], { stdio: "pipe" })).not.toThrow(); }
    finally { rmSync(clean, { recursive: true, force: true }); }
    const deleted = makeTree();
    try {
      rmSync(join(deleted, "packages/connect/src/internal/composition/compose.ts"));
      expect(() => execFileSync(process.execPath, ["scripts/architecture-guard.mjs", deleted], { stdio: "pipe" })).toThrow(/expected exactly one composition definition at packages\/connect\/src\/internal\/composition\/compose\.ts; found none/);
    } finally { rmSync(deleted, { recursive: true, force: true }); }
    const duplicated = makeTree();
    try {
      mkdirSync(join(duplicated, "packages/connect/src/internal/composition-copy"), { recursive: true });
      writeFileSync(join(duplicated, "packages/connect/src/internal/composition-copy/compose.ts"), "export const composeProductionHost = async () => { throw new Error('duplicate'); };\n");
      expect(() => execFileSync(process.execPath, ["scripts/architecture-guard.mjs", duplicated], { stdio: "pipe" })).toThrow(/expected exactly one composition definition at packages\/connect\/src\/internal\/composition\/compose\.ts; found packages\/connect\/src\/internal\/composition\/compose\.ts, packages\/connect\/src\/internal\/composition-copy\/compose\.ts/);
    } finally { rmSync(duplicated, { recursive: true, force: true }); }
    const evasion = makeTree();
    writeFileSync(join(evasion, "scripts", "guard-evasion.js"), 'const registrations = join(home, "Library", ["Launch", "Agents"].join(""));\n');
    try { expect(() => execFileSync(process.execPath, ["scripts/architecture-guard.mjs", evasion], { stdio: "pipe" })).toThrow(/scripts\/guard-evasion\.js: host lifecycle ownership must remain in the packaged daemon lifecycle module/); }
    finally { rmSync(evasion, { recursive: true, force: true }); }
    const foreignLifecycle = makeTree();
    writeFileSync(join(foreignLifecycle, "scripts", "foreign-lifecycle.js"), 'const lifecycleCommand = "launchctl";\n');
    try { expect(() => execFileSync(process.execPath, ["scripts/architecture-guard.mjs", foreignLifecycle], { stdio: "pipe" })).toThrow(/scripts\/foreign-lifecycle\.js: host lifecycle ownership must remain in the packaged daemon lifecycle module/); }
    finally { rmSync(foreignLifecycle, { recursive: true, force: true }); }
    const browserSuppression = makeTree();
    const suppressionName = ["ENCLAVIS_CONNECT_", "NO_BROWSER"].join("");
    writeFileSync(join(browserSuppression, "scripts", "fixture.js"), `const disabled = ${JSON.stringify(suppressionName)};\n`);
    try { expect(() => execFileSync(process.execPath, ["scripts/architecture-guard.mjs", browserSuppression], { stdio: "pipe" })).toThrow(new RegExp(`browser-open suppression is forbidden: ${suppressionName}`)); }
    finally { rmSync(browserSuppression, { recursive: true, force: true }); }
    const hostPath = "/" + "Users/someone/x";
    const pathTree = makeSourceTree("path", "fixture.js", `const path = ${JSON.stringify(hostPath)};\n`);
    try { expect(() => execFileSync(process.execPath, ["scripts/source-scan.mjs", pathTree], { stdio: "pipe" })).toThrow(); }
    finally { rmSync(pathTree, { recursive: true, force: true }); }
    const mjsTree = makeSourceTree("mjs", "fixture.mjs", `const path = ${JSON.stringify(hostPath)};\n`);
    try { expect(() => execFileSync(process.execPath, ["scripts/source-scan.mjs", mjsTree], { stdio: "pipe" })).toThrow(/fixture\.mjs/); }
    finally { rmSync(mjsTree, { recursive: true, force: true }); }
  }, 15_000);
});
