import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkDesktopShippingRules } from "../../scripts/desktop-shipping-rules.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

describe("architecture and source guards", () => {
  it("passes the architecture guard on the integrated C0 tree", () => {
    execFileSync(process.execPath, ["scripts/architecture-guard.mjs"], { stdio: "pipe" });
  });

  it("passes the lightweight guard on the integrated C0 tree", () => {
    execFileSync(process.execPath, ["scripts/lightweight-guard.mjs"], { stdio: "pipe" });
  }, 120_000);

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

describe("desktop shipping rules (slice 2c-1t part B)", () => {
  // The clean control: the new module returns no failures on a clean tree.  The
  // existing "passes the lightweight guard on the integrated C0 tree" test above
  // is the process level clean control; this one pins the module directly.
  const makeShippingTree = (prefix = "enclavis-shipping-") => {
    const tree = mkdtempSync(join(tmpdir(), prefix));
    mkdirSync(join(tree, "scripts"), { recursive: true });
    mkdirSync(join(tree, "apps", "desktop", "src-tauri"), { recursive: true });
    cpSync(join(repoRoot, "scripts", "build-desktop.mjs"), join(tree, "scripts", "build-desktop.mjs"));
    cpSync(join(repoRoot, "scripts", "desktop-build-command.mjs"), join(tree, "scripts", "desktop-build-command.mjs"));
    cpSync(join(repoRoot, "scripts", "ui-build-digest.mjs"), join(tree, "scripts", "ui-build-digest.mjs"));
    cpSync(join(repoRoot, "apps", "desktop", "src-tauri", "tauri.conf.json"), join(tree, "apps", "desktop", "src-tauri", "tauri.conf.json"));
    cpSync(join(repoRoot, "apps", "desktop", "src-tauri", "tauri.wdio.conf.json"), join(tree, "apps", "desktop", "src-tauri", "tauri.wdio.conf.json"));
    cpSync(join(repoRoot, "apps", "desktop", "src-tauri", "build.rs"), join(tree, "apps", "desktop", "src-tauri", "build.rs"));
    return tree;
  };
  const readFrom = (tree: string) => (p: string) => readFileSync(join(tree, p), "utf8");
  const fakeRootPackage = (tree: string, buildRs: string) => ({
    targets: [{ name: "build-script-build", kind: ["custom-build"], src_path: buildRs }],
  });

  // runGuardStderr runs scripts/lightweight-guard.mjs as a process against the
  // given tree and returns its stderr (or "" when it exits cleanly).  This
  // proves the wiring from `pnpm run guard` down to the new module: the guard
  // imports scripts/desktop-shipping-rules.mjs and emits the rule's message.
  const runGuardStderr = (cwd: string) => {
    try {
      execFileSync(process.execPath, ["scripts/lightweight-guard.mjs"], { stdio: "pipe", cwd, env: process.env, encoding: "utf8" });
      return "";
    } catch (error) {
      const e = error as { stderr?: string | Buffer; message: string };
      return typeof e.stderr === "string" ? e.stderr : (e.stderr != null ? e.stderr.toString("utf8") : e.message);
    }
  };

  it("passes the desktop shipping rules on a clean tree", () => {
    const tree = makeShippingTree();
    try {
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures).toEqual([]);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // The same clean control with "-A" in the root path.  The shipping build's
  // CARGO_ENCODED_RUSTFLAGS value embeds the cargo home path, so scanning the
  // whole value for "-A" judged a directory name as a rustc flag.  Measured: a
  // macOS temporary directory such as enclavis-shipping-AH2r7s failed the gate
  // at random.  The remap unit's argument is a path the build did not choose.
  it("passes the desktop shipping rules when the root path contains -A", () => {
    const tree = makeShippingTree("enclavis-shipping-Applied-");
    try {
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures).toEqual([]);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Step 3, process based: ship args with "--features","shipping" removed.
  it("Step 3: refuses a shipping build argument array without --features shipping", () => {
    const path = join(repoRoot, "scripts", "desktop-build-command.mjs");
    const original = readFileSync(path, "utf8");
    try {
      writeFileSync(path, original.replace('  "--features", "shipping",\n', ""));
      const stderr = runGuardStderr(repoRoot);
      expect(stderr).toMatch(/must contain "--features" immediately followed by "shipping"/);
      expect(stderr.trim().split("\n").length).toBe(1);
    } finally { writeFileSync(path, original); }
  }, 120_000);

  // Step 3, process based: ship args with "wdio" added.
  it("Step 3: refuses a shipping build argument array that mentions wdio", () => {
    const path = join(repoRoot, "scripts", "desktop-build-command.mjs");
    const original = readFileSync(path, "utf8");
    try {
      writeFileSync(path, original.replace('  "--config",', '  "wdio",\n  "--config",'));
      const stderr = runGuardStderr(repoRoot);
      expect(stderr).toMatch(/must not contain any element mentioning "wdio"/);
      expect(stderr.trim().split("\n").length).toBe(1);
    } finally { writeFileSync(path, original); }
  }, 120_000);

  // Step 3, process based: env allowlist widened.
  it("Step 3: refuses a widened shipping build environment allowlist", () => {
    const path = join(repoRoot, "scripts", "desktop-build-command.mjs");
    const original = readFileSync(path, "utf8");
    try {
      writeFileSync(path, original.replace('const ENV_ALLOWLIST = Object.freeze(["CARGO_ENCODED_RUSTFLAGS"]);', 'const ENV_ALLOWLIST = Object.freeze(["CARGO_ENCODED_RUSTFLAGS", "RUSTFLAGS"]);'));
      const stderr = runGuardStderr(repoRoot);
      expect(stderr).toMatch(/environment allowlist must be exactly \["CARGO_ENCODED_RUSTFLAGS"\]/);
      expect(stderr.trim().split("\n").length).toBe(1);
    } finally { writeFileSync(path, original); }
  }, 120_000);

  // Step 3, process based: a second rustflags unit in the env value.
  it("Step 3: refuses a second rustflags unit in the shipping build env value", () => {
    const path = join(repoRoot, "scripts", "desktop-build-command.mjs");
    const original = readFileSync(path, "utf8");
    try {
      writeFileSync(path, original.replace("CARGO_ENCODED_RUSTFLAGS: `--remap-path-prefix=${cargoHome}/registry=/cargo/registry`,", "CARGO_ENCODED_RUSTFLAGS: `--remap-path-prefix=${cargoHome}/registry=/cargo/registry\\x1f-C debug-assertions=on`,"));
      const stderr = runGuardStderr(repoRoot);
      expect(stderr).toMatch(/must not contain a U\+001F unit separator/);
      expect(stderr.trim().split("\n").length).toBe(1);
    } finally { writeFileSync(path, original); }
  }, 120_000);

  // Step 3, process based: a smuggled "-A" unit in the env value.  This is the
  // positive control for the rule above: the mutation adds a second unit, so the
  // U+001F rule fires as well, and two lines is the honest count.  The line under
  // test is the one naming the flag.
  it("Step 3: refuses a smuggled -A unit in the shipping build env value", () => {
    const path = join(repoRoot, "scripts", "desktop-build-command.mjs");
    const original = readFileSync(path, "utf8");
    try {
      writeFileSync(path, original.replace("CARGO_ENCODED_RUSTFLAGS: `--remap-path-prefix=${cargoHome}/registry=/cargo/registry`,", "CARGO_ENCODED_RUSTFLAGS: `--remap-path-prefix=${cargoHome}/registry=/cargo/registry\\x1f-Awarnings`,"));
      const stderr = runGuardStderr(repoRoot);
      expect(stderr).toMatch(/must not contain "-A" or "--cap-lints" \(found "-Awarnings"\)/);
      expect(stderr.trim().split("\n").length).toBe(2);
    } finally { writeFileSync(path, original); }
  }, 120_000);

  // Step 4, process based (the required process control against a mutated tree):
  // a new apps/desktop/src-tauri/tauri.macos.conf.json.
  it("Step 4: refuses a new tauri.macos.conf.json as a process against the mutated tree", () => {
    const path = join(repoRoot, "apps", "desktop", "src-tauri", "tauri.macos.conf.json");
    try {
      writeFileSync(path, '{\n  "build": { "removeUnusedCommands": true }\n}\n');
      const stderr = runGuardStderr(repoRoot);
      expect(stderr).toMatch(/tauri\.macos\.conf\.json: only tauri\.conf\.json and tauri\.wdio\.conf\.json are permitted/);
      expect(stderr.trim().split("\n").length).toBe(1);
    } finally { rmSync(path, { force: true }); }
  }, 120_000);

  // Step 4, unit: "features" added under build in tauri.conf.json.
  it("Step 4: refuses a features key under build in tauri.conf.json", () => {
    const tree = makeShippingTree();
    try {
      const confPath = join(tree, "apps", "desktop", "src-tauri", "tauri.conf.json");
      const conf = JSON.parse(readFileSync(confPath, "utf8"));
      conf.build.features = ["wdio"];
      writeFileSync(confPath, JSON.stringify(conf));
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(1);
      expect(failures[0]).toMatch(/build key 'features' is not permitted under build/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Step 4, unit: "beforeBuildCommand" added under build.
  it("Step 4: refuses a beforeBuildCommand key under build in tauri.conf.json", () => {
    const tree = makeShippingTree();
    try {
      const confPath = join(tree, "apps", "desktop", "src-tauri", "tauri.conf.json");
      const conf = JSON.parse(readFileSync(confPath, "utf8"));
      conf.build.beforeBuildCommand = "echo hello";
      writeFileSync(confPath, JSON.stringify(conf));
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(1);
      expect(failures[0]).toMatch(/build key 'beforeBuildCommand' is not permitted under build/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Step 5, unit: package.build pointed at another file.
  it("Step 5: refuses a custom-build target whose src_path is not build.rs", () => {
    const tree = makeShippingTree();
    try {
      writeFileSync(join(tree, "apps", "desktop", "src-tauri", "build2.rs"), "fn main() {}\n");
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build2.rs")));
      expect(failures.length).toBe(1);
      expect(failures[0]).toMatch(/custom-build target src_path must resolve to apps\/desktop\/src-tauri\/build\.rs/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Control 1: an environment read in the data module trips three rules.
  it("Control 1: refuses an environment read in the desktop build command data module", () => {
    const tree = makeShippingTree();
    try {
      const p = join(tree, "scripts", "desktop-build-command.mjs");
      writeFileSync(p, readFileSync(p, "utf8").replace(
        '"--features", "shipping",',
        '"--features", process.env.SHIP_REAL === "1" ? "shipping,wdio" : "shipping",',
      ));
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(3);
      expect(failures.join(" ")).toMatch(/the identifier "process" is not permitted in the data module/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Control 2 needs both halves: a lone zero assertion also passes when the
  // rule is deleted, so the comment case proves comments are stripped and the
  // code case, in a fresh tree, proves the same words are still refused.
  it("Control 2: strips comments before scanning, and still refuses the same words in code", () => {
    const tree = makeShippingTree();
    try {
      const p = join(tree, "scripts", "desktop-build-command.mjs");
      writeFileSync(p, "// process, Math, require, eval, globalThis, Date and a ?? token all appear here\n" + readFileSync(p, "utf8"));
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(0);
    } finally { rmSync(tree, { recursive: true, force: true }); }
    const codeTree = makeShippingTree();
    try {
      const p = join(codeTree, "scripts", "desktop-build-command.mjs");
      writeFileSync(p, readFileSync(p, "utf8").replace(
        '"--features", "shipping",',
        '"--features", process.env.SHIP_REAL === "1" ? "shipping,wdio" : "shipping",',
      ));
      const failures = checkDesktopShippingRules(codeTree, readFrom(codeTree), fakeRootPackage(codeTree, join(codeTree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBeGreaterThan(0);
    } finally { rmSync(codeTree, { recursive: true, force: true }); }
  });

  // Control 3: a conditional operator inside the argument array.
  it("Control 3: refuses a conditional operator in the desktop build command argument array", () => {
    const tree = makeShippingTree();
    try {
      const p = join(tree, "scripts", "desktop-build-command.mjs");
      writeFileSync(p, readFileSync(p, "utf8").replace(
        '"--config"',
        'true ? "--config" : "--config"',
      ));
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(2);
      expect(failures.join(" ")).toMatch(/the control-flow token "\?" is not permitted in the data module/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Control 4: an added import breaks the exact import list rule.
  it("Control 4: refuses an added import in the desktop build command data module", () => {
    const tree = makeShippingTree();
    try {
      const p = join(tree, "scripts", "desktop-build-command.mjs");
      writeFileSync(p, 'import { createHash } from "node:crypto";\n' + readFileSync(p, "utf8"));
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(1);
      expect(failures.join(" ")).toMatch(/the import list must be exactly one entry \(found 2\)/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Control 5: a non literal element in the argument array.
  it("Control 5: refuses a non literal element in the argument array", () => {
    const tree = makeShippingTree();
    try {
      const p = join(tree, "scripts", "desktop-build-command.mjs");
      writeFileSync(p, readFileSync(p, "utf8").replace(
        '"build",',
        "buildWord,",
      ));
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(1);
      expect(failures.join(" ")).toMatch(/a buildArgs array element is not a plain double quoted string/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Control 6: the child_process import naming a second binding.
  it("Control 6: refuses a child_process import that names a second binding", () => {
    const tree = makeShippingTree();
    try {
      const p = join(tree, "scripts", "build-desktop.mjs");
      writeFileSync(p, readFileSync(p, "utf8").replace(
        'import { execFileSync } from "node:child_process";',
        'import { execFileSync, spawnSync } from "node:child_process";',
      ));
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(1);
      expect(failures.join(" ")).toMatch(/the node:child_process import must name only "execFileSync"/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Control 7: an execSync call added.
  it("Control 7: refuses an added execSync call", () => {
    const tree = makeShippingTree();
    try {
      const p = join(tree, "scripts", "build-desktop.mjs");
      writeFileSync(p, readFileSync(p, "utf8") + 'execSync("pnpm --filter @enclavis/desktop exec tauri build --features shipping,wdio", { cwd: root });\n');
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(1);
      expect(failures.join(" ")).toMatch(/the identifier "execSync" is not permitted in build-desktop\.mjs/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Control 8: a third execFileSync call site.
  it("Control 8: refuses a third execFileSync call site", () => {
    const tree = makeShippingTree();
    try {
      const p = join(tree, "scripts", "build-desktop.mjs");
      writeFileSync(p, readFileSync(p, "utf8") + 'execFileSync("pnpm", ["--filter", "@enclavis/desktop", "exec", "tauri", "build"], { cwd: root });\n');
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(1);
      expect(failures.join(" ")).toMatch(/exactly two execFileSync call sites \(found 3\)/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Control 9: the real build spawn removed, so the count falls to one.
  it("Control 9: refuses when the real build spawn is removed", () => {
    const tree = makeShippingTree();
    try {
      const p = join(tree, "scripts", "build-desktop.mjs");
      writeFileSync(p, readFileSync(p, "utf8").replace(/execFileSync\(desktopBuildCommand\.executable[\s\S]*?\);\n/, ""));
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(1);
      expect(failures.join(" ")).toMatch(/exactly two execFileSync call sites \(found 1\)/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Control 10: an added import in the build script.
  it("Control 10: refuses an added import in the build script", () => {
    const tree = makeShippingTree();
    try {
      const p = join(tree, "scripts", "build-desktop.mjs");
      writeFileSync(p, "import { createRequire } from \"node:module\";\n" + readFileSync(p, "utf8"));
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(1);
      expect(failures.join(" ")).toMatch(/the import specifier list must be exactly/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Control 11: a spawn identifier in the other data module.
  it("Control 11: refuses a spawn identifier in the other data module", () => {
    const tree = makeShippingTree();
    try {
      const p = join(tree, "scripts", "ui-build-digest.mjs");
      writeFileSync(p, readFileSync(p, "utf8").replace(
        "import { createHash } from \"node:crypto\";",
        "import { createHash } from \"node:crypto\";\nconst runner = execFileSync;",
      ));
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(1);
      expect(failures.join(" ")).toMatch(/a spawn identifier "execFileSync" is not permitted in scripts\/ui-build-digest\.mjs/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });
});
